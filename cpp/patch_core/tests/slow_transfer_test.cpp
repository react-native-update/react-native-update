// Replays tests/slow-transfer-vectors.json through
// cpp/patch_core/slow_transfer.h: each transfer is ticked through its phases
// and must turn slow at the given time, or never.
#include <cstdio>
#include <fstream>
#include <sstream>
#include <string>

#include "../../update_flow_core/flow_json.h"
#include "../slow_transfer.h"

int main(int argc, char** argv) {
  if (argc < 2) {
    std::fprintf(stderr, "usage: slow_transfer_test <slow-transfer-vectors.json>\n");
    return 2;
  }
  std::ifstream in(argv[1]);
  std::stringstream buffer;
  buffer << in.rdbuf();
  bool ok = false;
  const flowjson::Value file = flowjson::Parse(buffer.str(), &ok);
  if (!ok || !file.Get("transfers").IsArray()) {
    std::fprintf(stderr, "cannot read %s\n", argv[1]);
    return 2;
  }
  int failures = 0;
  int cases = 0;
  for (const auto& c : file.Get("transfers").elements()) {
    const flowjson::Value& policy = c.Get("policy");
    const std::string policy_text =
        policy.IsString() ? policy.AsString() : flowjson::Stringify(policy);
    const double total = c.Get("total").AsNumber();
    const flowjson::Value& kept = c.Get("onDisk");
    const double on_disk = kept.IsNumber() ? kept.AsNumber() : 0;
    double now = 1000000;
    double received = 0;
    double slow_at = -1;
    std::string state;
    const double start = now;
    const auto step = [&] {
      state = pushy::slow::StepJson(policy_text, state, now, on_disk,
                                    received, total);
      const flowjson::Value parsed = flowjson::Parse(state, &ok);
      if (!ok || !parsed.Get("slow").IsBool()) {
        std::fprintf(stderr, "[FAIL] %s: bad state %s\n",
                     c.Get("name").AsString().c_str(), state.c_str());
        ++failures;
      }
      if (parsed.Get("slow").AsBool() && slow_at < 0) {
        slow_at = now - start;
      }
    };
    step();
    for (const auto& phase : c.Get("phases").elements()) {
      const flowjson::Value& tick = phase.Get("tickMs");
      const double interval =
          tick.IsNumber() ? tick.AsNumber() : pushy::slow::kTickMs;
      for (double at = interval; at <= phase.Get("ms").AsNumber();
           at += interval) {
        now += interval;
        received += phase.Get("kbps").AsNumber() * interval / 8;
        step();
      }
    }
    const flowjson::Value& expected = c.Get("slowAt");
    const double want = expected.IsNumber() ? expected.AsNumber() : -1;
    if (slow_at != want) {
      std::fprintf(stderr, "[FAIL] %s: slow at %.0f, expected %.0f\n",
                   c.Get("name").AsString().c_str(), slow_at, want);
      ++failures;
    }
    ++cases;
  }
  // A state that is not one starts over instead of failing the transfer.
  const flowjson::Value fresh =
      flowjson::Parse(pushy::slow::StepJson("{}", "garbage", 5, 0, 0, -1), &ok);
  if (!ok || fresh.Get("slow").AsBool() || fresh.Get("start").AsNumber() != 5) {
    std::fprintf(stderr, "[FAIL] a garbage state does not start over\n");
    ++failures;
  }
  if (failures > 0) {
    std::fprintf(stderr, "%d slow transfer check(s) failed\n", failures);
    return 1;
  }
  std::printf("%d slow transfer vectors passed\n", cases);
  return 0;
}
