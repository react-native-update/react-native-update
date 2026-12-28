// Updates that take several launches, each killed mid-download: the real
// round engine, slow-transfer rule and resume decisions around a modelled
// downloader (the IO the platforms do) and modelled mirrors.
//
//  - Handwritten cases: at most one mirror is given up per archive over all
//    launches, the bytes thrown away are bounded, the update gets installed.
//  - Random scenarios (fixed seed) with switching off: every request, its
//    headers and every sidecar are exactly those of the rules released before
//    there was switching. cross-launch-released.txt holds their fingerprints,
//    written by this file compiled against those sources:
//      git archive 09a380e5 cpp | tar x -C "$OLD"
//      cp cpp/update_flow_core/tests/cross_launch_test.cpp \
//        "$OLD/cpp/update_flow_core/tests/"
//      (cd "$OLD/cpp" && c++ -std=c++17 -DRELEASED_RULES \
//        update_flow_core/*.cpp patch_core/resume_plan.cpp \
//        update_flow_core/tests/cross_launch_test.cpp -o released)
//      "$OLD/cpp/released" cpp/update_flow_core/tests/cross-launch-released.txt
//  - The same scenarios with switching on, against switching off: see Bound.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <initializer_list>
#include <random>
#include <string>
#include <vector>

#include "../../patch_core/resume_plan.h"
#ifndef RELEASED_RULES
#include "../../patch_core/slow_transfer.h"
#endif
#include "../flow_json.h"
#include "../round_engine.h"

namespace {

using flowjson::Value;

#ifdef RELEASED_RULES
constexpr int kTickMs = 500;
std::string StepSlow(const std::string&, const std::string&, double, double,
                     double, double) {
  return "{}";
}
std::string Sidecar(const std::string& url, const std::string& previous,
                    double total, bool = false) {
  return pushy::resume::SidecarJson(url, "", "", previous,
                                    static_cast<long long>(total));
}
#else
constexpr int kTickMs = pushy::slow::kTickMs;
const auto StepSlow = pushy::slow::StepJson;
std::string Sidecar(const std::string& url, const std::string& previous,
                    double total, bool given_up = false) {
  return pushy::resume::SidecarJson(url, "", "", previous,
                                    static_cast<long long>(total), given_up);
}
#endif

const char kOff[] = "{\"enabled\":false}";
constexpr double kMB = 1e6;
// What the platforms' own idle timeouts do to a mirror that never answers.
constexpr double kIdleTimeoutMs = 30000;
constexpr int kMaxLaunches = 60;

struct Mirror {
  double kbps;            // 0: accepts the request, never sends a byte
  bool ranges = true;     // false: answers a range with the whole file
  int fail_launch = 0;    // in this launch every request fails ...
  double fail_after = 0;  // ... this many ms after it started
};

struct Case {
  std::string name;
  std::vector<Mirror> mirrors;
  double total;
  // Of launch 1, 2, ...; the last one repeats.
  std::vector<double> sessions;
  // On disk from the first mirror before the first launch, with a sidecar of
  // an older SDK.
  double seed = 0;
  std::string policy = "{}";
  // From these launches on: a crash hold; switching turned off.
  int hold_from = 1000;
  int off_from = 1000;
};

std::string Url(size_t mirror) {
  return std::string("https://") + static_cast<char>('a' + mirror) +
         ".example/f.ppk";
}

struct Disk {
  std::string sidecar;
  double size = 0;
};

struct World {
  explicit World(const Case& scenario) : c(scenario) {}

  const Case& c;
  Disk disk;
  double now = 0;
  double wasted = 0;
  int switches = 0;
  int switched_in = 0;
  int drops = 0;
  int dropped_in = 0;
  int launch = 0;
  double session_ms = 0;
  // Every request with what it sent and left behind.
  std::string log;
  std::string path;

  void Drop() {
    wasted += disk.size;
    if (disk.size > 0) {
      ++drops;
      dropped_in = launch;
    }
    disk.size = 0;
  }

  // DownloadTask.java / RCTPushyDownloader.mm / DownloadTask.ts in short.
  // "" when installed, an error code, or "killed" at the end of the session.
  std::string Download(const std::string& url, const std::string& policy) {
    path += url[8];
    const std::string outcome = Transfer(url, policy);
    log += outcome + " " + disk.sidecar + " " +
           std::to_string(static_cast<long long>(disk.size)) + "\n";
    return outcome;
  }

  std::string Transfer(const std::string& url, const std::string& policy) {
    const Mirror& mirror = c.mirrors[static_cast<size_t>(url[8] - 'a')];
    const bool fails = mirror.fail_launch == launch;
    bool ok = false;
    const Value plan = flowjson::Parse(
        pushy::resume::PlanRequestJson(disk.sidecar, url,
                                       static_cast<long long>(disk.size)),
        &ok);
    const std::string action = plan.Get("action").AsString();
    log += url + " " + action + flowjson::Stringify(plan.Get("headers")) +
           policy + " ";
    if (action == "complete") {
      return "";
    }
    double on_disk = 0;
    double total = -1;
    if (action == "resume") {
      on_disk = plan.Get("offset").AsNumber();
      total = plan.Get("total").IsNumber() ? plan.Get("total").AsNumber() : -1;
      if (plan.Get("sidecar").IsString()) {
        disk.sidecar = plan.Get("sidecar").AsString();
      }
    } else {
      Drop();
      disk.sidecar = plan.Get("sidecar").AsString();
    }
    const std::string watch =
        plan.Get("slowSwitched").Truthy() ? "" : policy;
    const double start = now;
    if (fails && mirror.fail_after <= 0) {
      now += 100;
      return "DOWNLOAD_FAILED";
    }
    double received = 0;
    if (mirror.kbps > 0) {
      const bool partial = on_disk > 0 && mirror.ranges;
      const long long body =
          static_cast<long long>(partial ? c.total - on_disk : c.total);
      const std::string range =
          partial ? "bytes " + std::to_string(static_cast<long long>(on_disk)) +
                        "-" + std::to_string(static_cast<long long>(c.total) - 1) +
                        "/" + std::to_string(static_cast<long long>(c.total))
                  : "";
      const Value decision = flowjson::Parse(
          pushy::resume::ClassifyResponseJson(
              partial ? 206 : 200, static_cast<long long>(on_disk), range, "",
              body, disk.sidecar, url, static_cast<long long>(disk.size)),
          &ok);
      if (!decision.Get("append").Truthy()) {
        Drop();
      }
      on_disk = decision.Get("base").AsNumber();
      total = decision.Get("total").AsNumber();
      if (decision.Get("sidecar").IsString()) {
        disk.sidecar = decision.Get("sidecar").AsString();
      }
      disk.sidecar = Sidecar(url, disk.sidecar, total);
    }
    std::string state = StepSlow(watch, "", now, on_disk, received, total);
    for (;;) {
      if (now >= session_ms) {
        return "killed";
      }
      now += kTickMs;
      received = std::min(c.total - on_disk,
                          received + mirror.kbps * kTickMs / 8);
      if (mirror.kbps > 0) {
        disk.size = on_disk + received;
        if (disk.size >= c.total) {
          return "";
        }
      } else if (now - start >= kIdleTimeoutMs) {
        return "DOWNLOAD_FAILED";
      }
      if (fails && now - start >= mirror.fail_after) {
        return "DOWNLOAD_FAILED";
      }
      state = StepSlow(watch, state, now, on_disk, received, total);
      if (flowjson::Parse(state, &ok).Get("slow").Truthy()) {
        disk.sidecar = Sidecar(url, disk.sidecar, 0, true);
        ++switches;
        switched_in = launch;
        return "DOWNLOAD_SLOW";
      }
    }
  }

  // Whether this launch's round installed the update.
  bool Launch() {
    now = 0;
    session_ms = c.sessions[std::min<size_t>(static_cast<size_t>(launch),
                                             c.sessions.size() - 1)];
    path += launch++ > 0 ? " | " : "";
    Value event = Value::Object();
    event.Set("type", Value::String("start"));
    event.Set("config",
              Value::String("{\"appKey\":\"k\",\"endpoints\":[\"https://e\"],"
                            "\"afterDownload\":\"none\"}"));
    event.Set("crashHold", Value::Bool(launch >= c.hold_from));
    std::string paths;
    for (size_t i = 0; i < c.mirrors.size(); i++) {
      const std::string url = Url(i);
      paths += (i > 0 ? ",\"" : "\"") + url.substr(0, url.size() - 6) + "\"";
    }
    Value state = Value::Undefined();
    for (;;) {
      event.Set("now", Value::Number(now));
      const Value step = flowcore::StepRound(state, event);
      state = step.Get("state");
      event = Value::Object();
      for (const Value& command : step.Get("commands").elements()) {
        const std::string type = command.Get("type").AsString();
        if (type == "collectEnv") {
          bool ok = false;
          event.Set("type", Value::String("env"));
          event.Set("env", flowjson::Parse(
                               "{\"packageVersion\":\"1.0\",\"currentVersion\":"
                               "\"cur\",\"uuid\":\"u\",\"buildTime\":\"1\","
                               "\"os\":\"ios 17\"}",
                               &ok));
        } else if (type == "http") {
          event.Set("type", Value::String("http"));
          event.Set("at", Value::Number(1));
          event.Set("text",
                    Value::String("{\"update\":true,\"hash\":\"h2\",\"full\":"
                                  "\"f.ppk\",\"paths\":[" + paths +
                                  "],\"slowSwitch\":" +
                                  (launch >= c.off_from ? kOff : c.policy) +
                                  "}"));
        } else if (type == "checkInstalled") {
          Value partial = Value::Object();
          partial.Set("sidecar", Value::String(disk.sidecar));
          partial.Set("size", Value::Number(disk.size));
          Value partials = Value::Object();
          partials.Set("full", std::move(partial));
          event.Set("type", Value::String("installed"));
          event.Set("installed", Value::Bool(false));
          event.Set("partials", std::move(partials));
        } else if (type == "download") {
          const std::string url = command.Get("url").AsString();
          const std::string code =
              Download(url, command.Get("slowSwitch").AsString());
          if (code == "killed") {
            return false;
          }
          event.Set("type", Value::String("download"));
          event.Set("ok", Value::Bool(code.empty()));
          event.Set("code", Value::String(code));
        } else if (type == "commit") {
          return !command.Get("hash").AsString().empty();
        } else if (type == "finish") {
          return false;
        }
      }
    }
  }

  // Launches until the update is installed; 0 when it never was.
  int Run() {
    if (c.seed > 0) {
      disk.size = c.seed;
      disk.sidecar = Sidecar(Url(0), "", c.total);
    }
    while (launch < kMaxLaunches) {
      if (Launch()) {
        return launch;
      }
    }
    return 0;
  }
};

constexpr int kRandomCases = 1200;

std::vector<Case> RandomCases(unsigned seed = 20261228) {
  std::mt19937 random(seed);
  // The standard distributions differ between libraries.
  const auto pick = [&](std::initializer_list<double> values) {
    return values.begin()[random() % values.size()];
  };
  std::vector<Case> cases;
  for (int i = 0; i < kRandomCases; i++) {
    Case c;
    c.name = "random " + std::to_string(i);
    const size_t mirrors = 2 + random() % 2;
    for (size_t m = 0; m < mirrors; m++) {
      Mirror mirror{pick({0, 200, 400, 600, 900, 1200, 2000, 4000, 8000})};
      mirror.ranges = random() % 3 > 0;
      if (random() % 2 == 0) {
        mirror.fail_launch = static_cast<int>(1 + random() % 4);
        mirror.fail_after = pick({0, 0, 2000, 12000});
      }
      c.mirrors.push_back(mirror);
    }
    c.total = pick({1, 3, 8, 20}) * kMB;
    c.hold_from = static_cast<int>(pick({1000, 1000, 1000, 1, 2, 3}));
    c.off_from = static_cast<int>(pick({1000, 1000, 1000, 2}));
    for (int n = 1; n <= 6; n++) {
      c.sessions.push_back(n >= c.hold_from
                               ? pick({4e3, 5e3, 8e3})
                               : pick({6e3, 15e3, 25e3, 45e3, 90e3}));
    }
    c.seed = random() % 4 == 0 ? c.total * pick({0.1, 0.4, 0.8}) : 0;
    cases.push_back(c);
  }
  return cases;
}

std::string Fingerprint(const std::string& text) {
  uint64_t hash = 1469598103934665603ULL;
  for (const char byte : text) {
    hash = (hash ^ static_cast<unsigned char>(byte)) * 1099511628211ULL;
  }
  char hex[17];
  std::snprintf(hex, sizeof(hex), "%016llx",
                static_cast<unsigned long long>(hash));
  return hex;
}

}  // namespace

#ifdef RELEASED_RULES

int main(int argc, char** argv) {
  std::ofstream out(argc > 1 ? argv[1] : "cross-launch-released.txt");
  for (Case c : RandomCases()) {
    c.policy = kOff;
    World world(c);
    const int launches = world.Run();
    out << launches << " " << Fingerprint(world.log) << "\n";
  }
  return 0;
}

#else

namespace {

int failures = 0;

void Report(bool pass, const World& world, int launches) {
  if (!pass) {
    ++failures;
  }
  std::fprintf(pass ? stdout : stderr,
               "[%s] %s: %s in launch %d, %.1f MB dropped, %d switch(es): %s\n",
               pass ? "PASS" : "FAIL", world.c.name.c_str(),
               launches > 0 ? "installed" : "NOT installed", world.launch,
               world.wasted / kMB, world.switches, world.path.c_str());
}

struct Expected {
  Case c;
  int max_launches;
  double max_wasted;
  int switches;
};

void Handwritten() {
  const std::string on = "{}";
  std::vector<Expected> cases = {
      // The user's own network is slow: a switch cannot help, and must cost
      // one bounded detour at most.
      {{"both slow, killed in B", {{500}, {500}}, 10 * kMB, {60e3}}, 4, 1 * kMB, 1},
      {{"both slow, killed in A before the switch", {{500}, {500}}, 10 * kMB, {8e3}}, 24, 0, 0},
      {{"both slow, killed right after the switch", {{300}, {300}}, 4 * kMB, {11e3}}, 12, 1 * kMB, 1},
      {{"both slow, B without ranges", {{500}, {500, false}}, 10 * kMB, {60e3}}, 7, 11 * kMB, 1},
      {{"both slow, switching off", {{500}, {500}}, 10 * kMB, {60e3}, 0, kOff}, 3, 0, 0},
      // Only the first mirror is slow: switching pays.
      {{"only A slow", {{300}, {8000}}, 10 * kMB, {60e3}}, 1, 1 * kMB, 1},
      {{"only A slow, B without ranges", {{300}, {8000, false}}, 10 * kMB, {60e3}}, 1, 1 * kMB, 1},
      {{"only A slow, several launches in B", {{300}, {2000}}, 30 * kMB, {40e3}}, 4, 1 * kMB, 1},
      // Progress already made.
      {{"25 of 30 MB here: finish where it is", {{800}, {8000}}, 30 * kMB, {60e3}, 25 * kMB}, 1, 0, 0},
      {{"most of it here, but A went silent", {{0}, {8000}}, 30 * kMB, {60e3}, 25 * kMB}, 1, 25 * kMB, 0},
      {{"a little here, both slow", {{500}, {500}}, 10 * kMB, {60e3}, 1 * kMB}, 4, 2 * kMB, 1},
      {{"barely below the limit: not worth starting over", {{900}, {900}}, 10 * kMB, {60e3}}, 2, 0, 0},
      // No first byte.
      {{"A silent", {{0}, {2000}}, 10 * kMB, {60e3}}, 1, 0, 1},
      {{"A silent, short launches", {{0}, {1000}}, 10 * kMB, {20e3}}, 6, 0, 1},
      {{"B silent, both launches short", {{500}, {0}}, 4 * kMB, {25e3}}, 5, 1 * kMB, 1},
      {{"B silent, long launches", {{500}, {0}}, 10 * kMB, {60e3}}, 5, 2 * kMB, 1},
      // After the switch, B fails outright: A keeps what it delivers then.
      {{"both slow, B fails later", {{500}, {500, true, 2}}, 10 * kMB, {60e3}}, 5, 4 * kMB, 1},
      {{"both slow, B dies midway later", {{500}, {500, true, 3, 5000}}, 10 * kMB, {30e3}}, 10, 5 * kMB, 1},
      {{"both slow, B goes silent for good", {{500}, {500, true, 2, 1e9}}, 10 * kMB, {60e3}}, 4, 1 * kMB, 1},
      // Nobody resumes: whoever can deliver it in one launch gets a turn.
      {{"neither resumes, only A fits a launch", {{300, false}, {100, false}}, 1.5 * kMB, {45e3}}, 4, 6 * kMB, 1},
      {{"neither resumes, only B fits a launch", {{200, false}, {2000, false}}, 8 * kMB, {40e3}}, 5, 20 * kMB, 1},
      {{"A does not resume, B silent for good", {{200, false}, {0}}, 1 * kMB, {45e3}}, 4, 3 * kMB, 1},
      // Switched, then only crash holds.
      {{"switched, then crash holds", {{300}, {2000, false}}, 3 * kMB, {15e3, 5e3}, 0, on, 2}, 18, 3 * kMB, 1},
  };
  // A fails outright and B takes over without any switch: the next launch
  // goes back to A, as it always did.
  for (const char* policy : {"{}", kOff}) {
    const std::string state = policy == std::string(kOff) ? "off: " : "on: ";
    for (const bool ranges : {true, false}) {
      const std::string b = ranges ? "" : ", B without ranges";
      cases.push_back({{state + "A fails in launch 1" + b, {{8000, true, 1}, {2000, ranges}}, 20 * kMB, {60e3}, 0, policy}, 2, 15 * kMB, 0});
      cases.push_back({{state + "A fails in launch 3" + b, {{1500, true, 3}, {1200, ranges}}, 20 * kMB, {30e3}, 0, policy}, 7, 16 * kMB, 0});
      cases.push_back({{state + "A dies midway in launch 2" + b, {{1500, true, 2, 9000}, {1200, ranges}}, 20 * kMB, {30e3}, 0, policy}, 6, 11 * kMB, 0});
      cases.push_back({{state + "A fails in a crash hold" + b, {{2000, true, 1}, {2000, ranges}}, 3 * kMB, {5e3}, 0, policy, 1}, 4, 1.5 * kMB, 0});
      cases.push_back({{state + "A fails in a later crash hold" + b, {{2000, true, 2}, {2000, ranges}}, 3 * kMB, {5e3}, 0, policy, 1}, 5, 3 * kMB, 0});
    }
  }
  for (const Expected& expected : cases) {
    World world(expected.c);
    const int launches = world.Run();
    Report(launches > 0 && launches <= expected.max_launches &&
               world.wasted <= expected.max_wasted &&
               world.switches == expected.switches,
           world, launches);
  }
  std::printf("%zu cross-launch cases\n", cases.size());
}

// Bound: when switching off installs the update within kMaxLaunches, so does
// switching on. Without a switch it takes the same launches. With one it
// takes at most 2 more; where it takes longer, that is for no other reason
// than
//  - the mirror switched to is slower than the first one: a switch is made
//    once and blindly, and is not taken back while that mirror delivers; or
//  - progress was dropped, at the switch or when a mirror failed after it,
//    and launches had become shorter since it was made.
// So it is compared with switching off from an empty disk, starting right
// after the switch (or the last such drop), every mirror as slow as the
// slowest one used. The number of drops is bounded as well.
void Random(const char* released_path) {
  constexpr int kMaxExtraDrops = 8;
  std::ifstream released(released_path);
  int installed = 0;
  int switched = 0;
  int within = 0;
  const int failed_before = failures;
  for (const Case& c : RandomCases()) {
    Case off_case = c;
    off_case.policy = kOff;
    World off(off_case);
    const int off_launches = off.Run();
    int expected_launches = -1;
    std::string expected_print;
    released >> expected_launches >> expected_print;
    if (off_launches != expected_launches ||
        Fingerprint(off.log) != expected_print) {
      std::fprintf(stderr, "differs from the released rules (launch %d):\n%s",
                   expected_launches, off.log.c_str());
      Report(false, off, off_launches);
    }
    World on(c);
    const int on_launches = on.Run();
    if (on.switches == 0) {
      if (on_launches != off_launches || on.path != off.path ||
          on.wasted > off.wasted) {
        Report(false, on, on_launches);
      }
      continue;
    }
    ++switched;
    if (on.switches > 1) {
      Report(false, on, on_launches);
    }
    if (off_launches == 0) {
      continue;
    }
    ++installed;
    if (on_launches > 0 && on_launches <= off_launches + 2) {
      ++within;
    } else {
      Case fresh = off_case;
      fresh.seed = 0;
      double slowest = 1e9;
      for (const char step : on.path) {
        if (step >= 'a' && step <= 'c' &&
            c.mirrors[static_cast<size_t>(step - 'a')].kbps > 0) {
          slowest = std::min(slowest,
                             c.mirrors[static_cast<size_t>(step - 'a')].kbps);
        }
      }
      for (Mirror& mirror : fresh.mirrors) {
        mirror.kbps = std::min(mirror.kbps, slowest);
      }
      World reference(fresh);
      reference.launch = std::max(on.switched_in + 1, on.dropped_in);
      const int bound = reference.Run();
      if (bound > 0 && (on_launches == 0 || on_launches > bound)) {
        std::fprintf(stderr, "off: launch %d, bound: launch %d\n",
                     off_launches, bound);
        Report(false, on, on_launches);
      }
    }
    if (on_launches > 0 && on.drops > off.drops + kMaxExtraDrops) {
      Report(false, on, on_launches);
    }
  }
  std::printf(
      "%d random scenarios, %d failed; %d switched, %d of them installed with "
      "switching off, %d of those within 2 launches of it\n",
      kRandomCases, failures - failed_before, switched, installed, within);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    std::fprintf(stderr, "usage: %s cross-launch-released.txt\n", argv[0]);
    return 2;
  }
  Handwritten();
  Random(argv[1]);
  return failures > 0 ? 1 : 0;
}

#endif
