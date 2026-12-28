// Updates that take several launches, each killed mid-download: the real
// round engine, slow-transfer rule and resume decisions around a modelled
// downloader (the IO the platforms do, slow_transfer.h) and modelled mirrors.
//
//  - Handwritten cases: launches, order of requests and bytes thrown away.
//  - Random scenarios (fixed seed) with switching off: every request, its
//    headers and every sidecar are exactly those of the rules released before
//    there was switching. cross-launch-released.txt holds their fingerprints,
//    written by this file compiled against those sources. With OLD a scratch
//    directory:
//      git archive 09a380e5 cpp | tar x -C "$OLD"
//      cp cpp/update_flow_core/tests/cross_launch_test.cpp "$OLD/test.cpp"
//      mv "$OLD/test.cpp" "$OLD/cpp/update_flow_core/tests/"
//      cd "$OLD/cpp/update_flow_core/tests"
//      c++ -std=c++17 -DRELEASED_RULES ../*.cpp ../../patch_core/resume_plan.cpp test.cpp
//      ./a.out cross-launch-released.txt
//  - Random scenarios with switching on: see Random.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <initializer_list>
#include <map>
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
#else
constexpr int kTickMs = pushy::slow::kTickMs;
const auto StepSlow = pushy::slow::StepJson;
#endif

std::string Sidecar(const std::string& url, const std::string& previous,
                    double total) {
  return pushy::resume::SidecarJson(url, "", "", previous,
                                    static_cast<long long>(total));
}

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
  bool moves = false;     // its URL is another one in every launch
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
  // From these launches on: a crash hold; switching turned off, on.
  int hold_from = 1000;
  int off_from = 1000;
  int on_from = 0;
  // The process dies instead of this file step of a hold or a restore.
  int die_at_step = 1000;
};

struct Partial {
  std::string sidecar;
  bool exists = false;
  double size = 0;
  std::string from;  // whose bytes they are; no decision looks at it
};

struct Killed {};

struct World {
  explicit World(const Case& scenario) : c(scenario) {}

  const Case& c;
  Partial disk;
  Partial held;
  bool switched = false;  // <archive>.held.resume exists
  double now = 0;
  double wasted = 0;
  int switches = 0;
  int launch = 0;
  int steps = 0;
  bool mixed = false;  // resumed onto another URL's bytes
  double session_ms = 0;
  // Launches that end early: when.
  std::map<int, double> cuts;
  // The launch of the switch, and when it happened.
  int switched_in = 0;
  double switched_at = 0;
  // The launch that died in a hold or a restore, and when.
  int died_in = 0;
  double died_at = 0;
  // Every request with what it sent and left behind.
  std::string log;
  // The mirrors asked, launches separated by |.
  std::string path;

  std::string Url(size_t mirror) const {
    std::string host(1, static_cast<char>('a' + mirror));
    if (c.mirrors[mirror].moves) {
      host += std::to_string(launch);
    }
    return "https://" + host + ".example/f.ppk";
  }

  void Drop() {
    wasted += disk.size;
    disk.size = 0;
    disk.exists = false;
  }

  void Step() {
    if (++steps == c.die_at_step) {
      died_in = launch;
      died_at = now;
      throw Killed();
    }
  }

  static bool Fresh(const Partial& partial, const std::string& url) {
    bool ok = false;
    return flowjson::Parse(pushy::resume::PlanRequestJson(
                               partial.sidecar, url,
                               static_cast<long long>(partial.size)),
                           &ok)
               .Get("action")
               .AsString() == "fresh";
  }

  // holdPartial of the three downloaders.
  void Hold() {
    Step();
    held.sidecar = disk.sidecar;
    switched = true;
    ++switches;
    Step();
    if (disk.exists) {
      held.exists = true;
      held.size = disk.size;
      held.from = disk.from;
      disk.exists = false;
      disk.size = 0;
    }
    Step();
    disk.sidecar = "";
  }

  // restoreHeldPartial.
  void Restore(const std::string& url) {
    if (!switched || !held.exists || Fresh(held, url)) {
      return;
    }
    Step();
    Drop();
    Step();
    disk.sidecar = "";
    Step();
    disk.sidecar = held.sidecar;
    Step();
    disk.exists = true;
    disk.size = held.size;
    disk.from = held.from;
    held.exists = false;
    held.size = 0;
  }

  // DownloadTask.java / RCTPushyDownloader.mm / DownloadTask.ts in short.
  // "" when installed, an error code, or "killed" at the end of the session.
  std::string Download(const std::string& url, const std::string& policy) {
    path += url[8];
    Restore(url);
    const std::string outcome = Transfer(url, switched ? "" : policy);
    log += outcome + " " + disk.sidecar + " " +
           std::to_string(static_cast<long long>(disk.size)) + "\n";
    if (outcome == "DOWNLOAD_SLOW") {
      switched_at = now;
      switched_in = launch;
      Hold();
    }
    return outcome;
  }

  std::string Transfer(const std::string& url, const std::string& watch) {
    const Mirror& mirror = c.mirrors[static_cast<size_t>(url[8] - 'a')];
    const bool fails = mirror.fail_launch == launch;
    bool ok = false;
    const Value plan = flowjson::Parse(
        pushy::resume::PlanRequestJson(disk.sidecar, url,
                                       static_cast<long long>(disk.size)),
        &ok);
    const std::string action = plan.Get("action").AsString();
    log += url + " " + action + flowjson::Stringify(plan.Get("headers")) +
           watch + " ";
    if (action == "complete") {
      return "";
    }
    double on_disk = 0;
    double total = -1;
    if (action == "resume") {
      on_disk = plan.Get("offset").AsNumber();
      total = plan.Get("total").IsNumber() ? plan.Get("total").AsNumber() : -1;
      mixed = mixed || disk.from != url;
    } else {
      Drop();
      disk.sidecar = "";
    }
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
        disk.exists = true;
        disk.from = url;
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
        return "DOWNLOAD_SLOW";
      }
    }
  }

  // Whether this launch's round installed the update.
  bool Launch() {
    now = 0;
    session_ms = c.sessions[std::min<size_t>(static_cast<size_t>(launch),
                                             c.sessions.size() - 1)];
    path += launch++ > 0 ? "|" : "";
    if (cuts.count(launch) > 0) {
      session_ms = std::min(session_ms, cuts[launch]);
    }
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
                                  (launch >= c.off_from || launch < c.on_from
                                       ? kOff
                                       : c.policy) +
                                  "}"));
        } else if (type == "checkInstalled") {
          event.Set("type", Value::String("installed"));
          event.Set("installed", Value::Bool(false));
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
      disk.exists = true;
      disk.size = c.seed;
      disk.from = Url(0);
      disk.sidecar = Sidecar(Url(0), "", c.total);
    }
    while (launch < kMaxLaunches) {
      try {
        if (Launch()) {
          return launch;
        }
      } catch (const Killed&) {
      }
    }
    return 0;
  }
};

constexpr int kRandomCases = 1200;
// Of those, how many of each seed to run.
size_t case_limit = kRandomCases;
constexpr unsigned kSeed = 20261228;

std::vector<Case> RandomCases(unsigned seed = kSeed) {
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
  if (cases.size() > case_limit) {
    cases.resize(case_limit);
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
  std::string path;
  double max_wasted;
  int switches;
};

void Handwritten() {
  std::vector<Expected> cases = {
      // The user's own network is slow: a switch cannot help, and costs the rest
      // of one launch.
      {{"both slow, killed in B", {{500}, {500}}, 10 * kMB, {60e3}}, "ab|a|a|a", 4 * kMB, 1},
      {{"both slow, killed in A before the switch", {{500}, {500}}, 4 * kMB, {8e3}}, "a|a|a|a|a|a|a|a", 0, 0},
      {{"both slow, killed right after the switch", {{300}, {300}}, 4 * kMB, {11e3}}, "ab|a|a|a|a|a|a|a|a|a", 1 * kMB, 1},
      {{"both slow, B without ranges", {{500}, {500, false}}, 10 * kMB, {60e3}}, "ab|a|a|a", 4 * kMB, 1},
      {{"both slow, switching off", {{500}, {500}}, 10 * kMB, {60e3}, 0, kOff}, "a|a|a", 0, 0},
      // Only the first mirror is slow: switching pays, if one launch is enough.
      {{"only A slow", {{300}, {8000}}, 10 * kMB, {60e3}}, "ab", 0, 1},
      {{"only A slow, B needs more than a launch", {{300}, {2000}}, 12 * kMB, {40e3}}, "ab|a|a|a|a|a|a|a|a", 8 * kMB, 1},
      // Progress already made is kept, whatever B does.
      {{"most of it here, both slow", {{500}, {500}}, 30 * kMB, {60e3}, 10 * kMB}, "ab|a|a|a|a|a|a", 4 * kMB, 1},
      {{"25 of 30 MB here, A nearly done", {{800}, {8000}}, 30 * kMB, {60e3}, 25 * kMB}, "a", 0, 0},
      {{"barely below the limit: not worth starting over", {{900}, {900}}, 10 * kMB, {60e3}}, "a|a", 0, 0},
      // No first byte.
      {{"A silent", {{0}, {2000}}, 10 * kMB, {60e3}}, "ab", 0, 1},
      {{"A silent for one launch, most of it here", {{4000, true, 1, 9e9}, {0}}, 30 * kMB, {60e3}, 25 * kMB}, "a", 0, 0},
      {{"B silent", {{500}, {0}}, 4 * kMB, {25e3}}, "ab|a|a|a", 0, 1},
      {{"B fails: A goes on in the same launch", {{500}, {500, true, 1}}, 4 * kMB, {80e3}}, "aba", 0, 1},
      {{"B dies midway: A goes on in the same launch", {{500}, {500, true, 1, 5000}}, 4 * kMB, {80e3}}, "aba", 1 * kMB, 1},
      // Nobody resumes.
      {{"neither resumes, only A fits a launch", {{300, false}, {100, false}}, 1.5 * kMB, {45e3}}, "ab|a", 1 * kMB, 1},
      // The record of the switch holds whatever the URLs are.
      {{"B moves", {{500}, {500, true, 0, 0, true}}, 10 * kMB, {60e3}}, "ab|a|a|a", 4 * kMB, 1},
      {{"switching turned off after the switch", {{500}, {500, true, 0, 0, true}}, 10 * kMB, {60e3}, 0, "{}", 1000, 2}, "ab|a|a|a", 4 * kMB, 1},
      {{"switched, then crash holds", {{300}, {2000, false}}, 1 * kMB, {15e3, 5e3}, 0, "{}", 2}, "a|a|a|a", 0, 0},
      // Killed between the file steps of the hold (1-3) and the restore (4-7).
      {{"dies at step 1", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 1}, "a|ab|a|a|a", 4 * kMB, 1},
      {{"dies at step 2", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 2}, "a|a|a|a", 0, 1},
      {{"dies at step 3", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 3}, "a|a|a|a", 0, 1},
      {{"dies at step 4", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 4}, "ab|a|a|a|a", 4 * kMB, 1},
      {{"dies at step 5", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 5}, "ab|a|a|a|a", 4 * kMB, 1},
      {{"dies at step 6", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 6}, "ab|a|a|a|a", 4 * kMB, 1},
      {{"dies at step 7", {{500}, {500}}, 10 * kMB, {60e3}, 0, "{}", 1000, 1000, 0, 7}, "ab|a|a|a|a", 4 * kMB, 1},
  };
  for (const Expected& expected : cases) {
    World world(expected.c);
    const int launches = world.Run();
    Report(launches > 0 && world.path == expected.path && !world.mixed &&
               world.wasted <= expected.max_wasted &&
               world.switches == expected.switches,
           world, launches);
  }
  std::printf("%zu cross-launch cases\n", cases.size());
}

void Released(const char* released_path) {
  std::ifstream released(released_path);
  const int failed_before = failures;
  for (Case c : RandomCases()) {
    c.policy = kOff;
    World world(c);
    const int launches = world.Run();
    int expected_launches = -1;
    std::string expected_print;
    released >> expected_launches >> expected_print;
    if (launches != expected_launches ||
        Fingerprint(world.log) != expected_print || world.switched ||
        world.held.exists) {
      std::fprintf(stderr, "differs from the released rules (launch %d):\n%s",
                   expected_launches, world.log.c_str());
      Report(false, world, launches);
    }
  }
  std::printf("%zu scenarios with switching off, %d differ from the released "
              "rules\n", case_limit, failures - failed_before);
}

// With switching on, at worst the launch that switched is lost from the switch
// on: the update is installed no later than with switching off and that launch
// killed at that very moment. There is no bound against switching off alone:
// what is lost is the rest of one launch, and when launches differ in length,
// or a mirror fails in one of them only, that may take several to make up. With
// launches of one length and mirrors that do not come and go it takes one.
//
// Half the scenarios also have mirrors whose URL changes with every launch,
// switching turned off or on on the way, and a process death between the file
// steps of a hold or a restore.
void Random() {
  int switched = 0;
  int compared = 0;
  int steady = 0;
  const int failed_before = failures;
  for (unsigned round = 0; round < 4; round++) {
    std::mt19937 random(round);
    for (Case c : RandomCases(kSeed + round)) {
      if (round % 2 == 1) {
        for (Mirror& mirror : c.mirrors) {
          mirror.moves = random() % 4 == 0;
        }
        c.on_from = static_cast<int>(random() % 4);
        c.off_from = random() % 2 == 0 ? static_cast<int>(2 + random() % 5) : 1000;
        c.die_at_step = random() % 2 == 0 ? static_cast<int>(1 + random() % 7) : 1000;
      }
      const bool is_steady = round == 2;
      if (is_steady) {
        c.sessions = {c.sessions[0]};
        for (Mirror& mirror : c.mirrors) {
          mirror.fail_launch = 0;
        }
      }
      Case off_case = c;
      off_case.policy = kOff;
      World on(c);
      const int on_launches = on.Run();
      if (on.mixed || on.switches > 1) {
        Report(false, on, on_launches);
      }
      World off(off_case);
      if (on.died_in > 0) {
        off.cuts[on.died_in] = on.died_at;
      }
      if (on.switches == 0) {
        if (off.Run() != on_launches || off.path != on.path) {
          Report(false, on, on_launches);
        }
        continue;
      }
      ++switched;
      off.cuts[on.switched_in] = on.switched_at;
      const int bound = off.Run();
      if (bound > 0) {
        ++compared;
        if (on_launches == 0 || on_launches > bound) {
          std::fprintf(stderr, "killed at the switch: launch %d, %s\n", bound,
                       off.path.c_str());
          Report(false, on, on_launches);
        }
      }
      if (is_steady) {
        World plain(off_case);
        const int off_launches = plain.Run();
        if (off_launches > 0) {
          ++steady;
          if (on_launches == 0 || on_launches > off_launches + 1) {
            std::fprintf(stderr, "off: launch %d, %s\n", off_launches,
                         plain.path.c_str());
            Report(false, on, on_launches);
          }
        }
      }
    }
  }
  std::printf(
      "%d random scenarios with a switch, %d failed; %d compared with a launch "
      "killed at the switch, %d with switching off\n",
      switched, failures - failed_before, compared, steady);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2 || argc > 3) {
    std::fprintf(stderr, "usage: cross_launch_test <cross-launch-released.txt> "
                         "[random cases of each seed]\n");
    return 2;
  }
  if (argc == 3) {
    case_limit = std::min(case_limit, static_cast<size_t>(std::stoul(argv[2])));
  }
  Handwritten();
  Released(argv[1]);
  Random();
  std::printf("%d failed\n", failures);
  return failures == 0 ? 0 : 1;
}
#endif
