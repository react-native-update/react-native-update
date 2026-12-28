#include "slow_transfer.h"

#include <cmath>
#include <utility>

// Relative like every other cross-core include: use_frameworks! flattens the
// headers.
#include "../update_flow_core/flow_json.h"

namespace pushy {
namespace slow {

using flowjson::Value;

namespace {

double Positive(const Value& value, double fallback) {
  const double number = value.AsNumber();
  return value.IsNumber() && std::isfinite(number) && number > 0 ? number
                                                                 : fallback;
}

Value Sample(double at, double received) {
  Value sample = Value::Array();
  sample.Push(Value::Number(at));
  sample.Push(Value::Number(received));
  return sample;
}

}  // namespace

std::string StepJson(const std::string& policy_text,
                     const std::string& state_text, double now,
                     double on_disk, double received, double total) {
  if (policy_text.empty()) {
    return "{\"slow\":false}";
  }
  bool ok = false;
  const Value policy = flowjson::Parse(policy_text, &ok);
  const Value previous = flowjson::Parse(state_text, &ok);

  const bool first_call = !previous.Get("last").IsNumber();
  double start = first_call ? now : previous.Get("start").AsNumber();
  const double gap = first_call ? 0 : now - previous.Get("last").AsNumber();
  const bool unwatched = gap > kMaxTickGapMs || gap < 0;
  if (unwatched) {
    start += gap;
  }

  const double here = on_disk + received;
  const bool too_much_to_drop = total > 0 ? here * 2 >= total : on_disk > 0;

  const double window = Positive(policy.Get("windowMs"), kDefaultWindowMs);
  bool slow = false;
  Value samples = Value::Array();
  if (received <= 0) {
    slow = now - start >
           Positive(policy.Get("firstByteMs"), kDefaultFirstByteMs);
  } else {
    // The samples of the window, oldest first: the one at or just before its
    // start and everything since.
    const Value& seen = previous.Get("samples");
    for (size_t i = unwatched ? seen.Size() : 0; i < seen.Size(); i++) {
      if (i + 1 < seen.Size() &&
          seen.At(i + 1).At(0).AsNumber() <= now - window) {
        continue;
      }
      samples.Push(seen.At(i));
    }
    samples.Push(Sample(now, received));
    const double span = now - samples.At(0).At(0).AsNumber();
    if (span >= window) {
      const double bytes = received - samples.At(0).At(1).AsNumber();
      const double min_kbps =
          Positive(policy.Get("minKbps"), kDefaultMinKbps);
      // Bytes * 8 / kbps is milliseconds.
      slow = bytes <= 0 ||
             (total > 0 && bytes * 8 / span < min_kbps &&
              (total - here) / bytes * span >
                  total * 8 / min_kbps +
                      Positive(policy.Get("minRemainingMs"),
                               kDefaultMinRemainingMs));
    }
  }

  Value state = Value::Object();
  state.Set("slow", Value::Bool(slow && !too_much_to_drop));
  state.Set("start", Value::Number(start));
  state.Set("last", Value::Number(now));
  state.Set("samples", std::move(samples));
  return flowjson::Stringify(state);
}

}  // namespace slow
}  // namespace pushy
