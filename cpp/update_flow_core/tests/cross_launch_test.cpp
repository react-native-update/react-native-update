// Updates that take several launches, each killed mid-download: the real
// round engine, slow-transfer rule and resume decisions around a modelled
// downloader (the IO the platforms do) and modelled mirrors. Pinned: at most
// one mirror is given up per archive over all launches, the bytes thrown away
// for it are bounded, and the update gets installed.
#include <algorithm>
#include <cstdio>
#include <map>
#include <string>
#include <vector>

#include "../../patch_core/resume_plan.h"
#include "../../patch_core/slow_transfer.h"
#include "../flow_json.h"
#include "../round_engine.h"

namespace {

using flowjson::Value;

const char kA[] = "https://a.example/f.ppk";
constexpr double kMB = 1e6;
// What the platforms' own idle timeouts do to a mirror that never answers.
constexpr double kIdleTimeoutMs = 30000;

struct Mirror {
  double kbps;         // 0: accepts the request, never sends a byte
  bool ranges = true;  // false: answers a range with the whole file
};

struct Case {
  const char* name;
  Mirror a;
  Mirror b;
  double total;
  double session_ms;
  // On disk from mirror A before the first launch, with an old sidecar.
  double seed;
  // Expectations.
  int max_launches;
  double max_wasted;
  int switches;
  std::string policy = "{}";
};

struct Disk {
  std::string sidecar;
  double size = 0;
};

struct World {
  const Case& c;
  Disk disk;
  double now = 0;
  double wasted = 0;
  int switches = 0;

  void Drop() {
    wasted += disk.size;
    disk.size = 0;
  }

  // DownloadTask.java / RCTPushyDownloader.mm / DownloadTask.ts in short.
  // "" when installed, an error code, or "killed" at the end of the session.
  std::string Download(const std::string& url, const std::string& policy) {
    const Mirror& mirror = url == kA ? c.a : c.b;
    bool ok = false;
    const Value plan = flowjson::Parse(
        pushy::resume::PlanRequestJson(disk.sidecar, url,
                                       static_cast<long long>(disk.size)),
        &ok);
    const std::string action = plan.Get("action").AsString();
    if (action == "complete") {
      return "";
    }
    double on_disk = 0;
    double total = -1;
    if (action == "resume") {
      on_disk = plan.Get("offset").AsNumber();
      total = plan.Get("total").IsNumber() ? plan.Get("total").AsNumber() : -1;
    } else {
      Drop();
      disk.sidecar = plan.Get("sidecar").AsString();
    }
    const std::string watch =
        plan.Get("slowSwitched").Truthy() ? "" : policy;
    const double start = now;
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
      disk.sidecar = pushy::resume::SidecarJson(
          url, "", "", disk.sidecar, static_cast<long long>(total));
    }
    std::string state =
        pushy::slow::StepJson(watch, "", now, on_disk, received, total);
    for (;;) {
      if (now >= c.session_ms) {
        return "killed";
      }
      now += pushy::slow::kTickMs;
      received = std::min(c.total - on_disk,
                          received + mirror.kbps * pushy::slow::kTickMs / 8);
      if (mirror.kbps > 0) {
        disk.size = on_disk + received;
        if (disk.size >= c.total) {
          return "";
        }
      } else if (now - start >= kIdleTimeoutMs) {
        return "DOWNLOAD_FAILED";
      }
      state = pushy::slow::StepJson(watch, state, now, on_disk, received, total);
      if (flowjson::Parse(state, &ok).Get("slow").Truthy()) {
        disk.sidecar =
            pushy::resume::SidecarJson(url, "", "", disk.sidecar, 0, true);
        ++switches;
        return "DOWNLOAD_SLOW";
      }
    }
  }

  // Whether this launch's round installed the update.
  bool Launch(std::vector<std::string>* trace) {
    now = 0;
    Value event = Value::Object();
    event.Set("type", Value::String("start"));
    event.Set("config",
              Value::String("{\"appKey\":\"k\",\"endpoints\":[\"https://e\"],"
                            "\"afterDownload\":\"none\"}"));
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
                                  "\"f.ppk\",\"paths\":[\"https://a.example\","
                                  "\"https://b.example\"],\"slowSwitch\":" +
                                  c.policy + "}"));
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
          trace->push_back(url == kA ? "A" : "B");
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
};

}  // namespace

int main() {
  const std::string off = "{\"enabled\":false}";
  const std::vector<Case> cases = {
      // The user's own network is slow: a switch cannot help, and must cost
      // one bounded detour at most.
      {"both slow, killed in B", {500}, {500}, 10 * kMB, 60e3, 0, 4, 1 * kMB, 1},
      {"both slow, killed in A before the switch", {500}, {500}, 10 * kMB, 8e3, 0, 24, 0, 0},
      {"both slow, killed right after the switch", {300}, {300}, 4 * kMB, 11e3, 0, 12, 1 * kMB, 1},
      {"both slow, B without ranges", {500}, {500, false}, 10 * kMB, 60e3, 0, 7, 11 * kMB, 1},
      {"both slow, switching off", {500}, {500}, 10 * kMB, 60e3, 0, 3, 0, 0, off},
      // Only the first mirror is slow: switching pays.
      {"only A slow", {300}, {8000}, 10 * kMB, 60e3, 0, 1, 1 * kMB, 1},
      {"only A slow, B without ranges", {300}, {8000, false}, 10 * kMB, 60e3, 0, 1, 1 * kMB, 1},
      {"only A slow, several launches in B", {300}, {2000}, 30 * kMB, 40e3, 0, 4, 1 * kMB, 1},
      // Progress already made.
      {"25 of 30 MB here: finish where it is", {800}, {8000}, 30 * kMB, 60e3, 25 * kMB, 1, 0, 0},
      {"most of it here, but A went silent", {0}, {8000}, 30 * kMB, 60e3, 25 * kMB, 1, 25 * kMB, 0},
      {"a little here, both slow", {500}, {500}, 10 * kMB, 60e3, 1 * kMB, 4, 2 * kMB, 1},
      {"barely below the limit: not worth starting over", {900}, {900}, 10 * kMB, 60e3, 0, 2, 0, 0},
      // No first byte.
      {"A silent", {0}, {2000}, 10 * kMB, 60e3, 0, 1, 0, 1},
      {"A silent, short launches", {0}, {1000}, 10 * kMB, 20e3, 0, 6, 0, 1},
      {"B silent, both launches short", {500}, {0}, 4 * kMB, 25e3, 0, 5, 1 * kMB, 1},
      {"B silent, long launches", {500}, {0}, 10 * kMB, 60e3, 0, 5, 2 * kMB, 1},
  };
  int failures = 0;
  for (const Case& c : cases) {
    World world{c, {}};
    if (c.seed > 0) {
      world.disk.size = c.seed;
      world.disk.sidecar = pushy::resume::SidecarJson(
          kA, "", "", "", static_cast<long long>(c.total));
    }
    int launch = 1;
    std::string path;
    bool installed = false;
    for (; launch <= 60 && !installed; launch++) {
      std::vector<std::string> trace;
      installed = world.Launch(&trace);
      path += path.empty() ? "" : " | ";
      for (const std::string& mirror : trace) {
        path += mirror;
      }
    }
    launch--;
    const bool pass = installed && launch <= c.max_launches &&
                      world.wasted <= c.max_wasted &&
                      world.switches == c.switches;
    if (!pass) {
      ++failures;
    }
    std::fprintf(pass ? stdout : stderr,
                 "[%s] %s: %s in launch %d, %.1f MB dropped, %d switch(es): %s\n",
                 pass ? "PASS" : "FAIL", c.name,
                 installed ? "installed" : "NOT installed", launch,
                 world.wasted / kMB, world.switches, path.c_str());
  }
  if (failures > 0) {
    std::fprintf(stderr, "%d cross-launch case(s) failed\n", failures);
    return 1;
  }
  std::printf("%zu cross-launch cases passed\n", cases.size());
  return 0;
}
