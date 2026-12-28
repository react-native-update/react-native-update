#include "resume_plan.h"

#include <algorithm>
#include <cmath>
#include <vector>

// Relative like every other cross-core include: use_frameworks! flattens the
// pod's headers.
#include "../update_flow_core/flow_json.h"

namespace pushy {
namespace resume {
namespace {

using flowjson::Value;

bool IsSpace(char c) { return c == ' ' || c == '\t'; }

std::string Trim(const std::string& text) {
  size_t begin = 0;
  size_t end = text.size();
  while (begin < end && IsSpace(text[begin])) {
    ++begin;
  }
  while (end > begin && IsSpace(text[end - 1])) {
    --end;
  }
  return text.substr(begin, end - begin);
}

// Digits only (no sign, no trailing text), within long long. -1 otherwise.
long long ParseDigits(const std::string& text) {
  if (text.empty() || text.size() > 18) {
    return -1;
  }
  long long value = 0;
  for (char c : text) {
    if (c < '0' || c > '9') {
      return -1;
    }
    value = value * 10 + (c - '0');
  }
  return value;
}

// A mirror that left nothing to resume when it was last asked.
struct Setback {
  std::string url;
  int unanswered = 0;
  int turn = 0;
  bool no_range = false;
};

struct Sidecar {
  // What a switch recorded, whichever url the sidecar is for.
  std::string slow;
  std::vector<Setback> setbacks;
  bool valid = false;
  std::string etag;
  std::string last_modified;
  long long total = 0;
};

int Count(const Value& value) {
  return value.IsNumber() && value.AsNumber() >= 1
             ? static_cast<int>(std::fmin(value.AsNumber(), 1e6))
             : 0;
}

// The sidecar for url, or invalid (absent, oversized, not a JSON object,
// another url): a partial without one is untrusted.
Sidecar ReadSidecar(const std::string& text, const std::string& url) {
  Sidecar sidecar;
  if (text.empty() || static_cast<long long>(text.size()) > kMaxSidecarBytes) {
    return sidecar;
  }
  bool ok = false;
  Value root = flowjson::Parse(text, &ok);
  if (!ok || !root.IsObject()) {
    return sidecar;
  }
  if (root.Get("slow").IsString()) {
    sidecar.slow = root.Get("slow").AsString();
  }
  for (const Value& entry : root.Get("setbacks").elements()) {
    if (entry.At(0).IsString()) {
      sidecar.setbacks.push_back(
          {entry.At(0).AsString(), Count(entry.At(1)), Count(entry.At(2)),
           entry.At(3).Truthy()});
    }
  }
  const Value& url_value = root.Get("url");
  if (!url_value.IsString() || url_value.AsString() != url) {
    return sidecar;
  }
  sidecar.valid = true;
  const Value& etag = root.Get("etag");
  if (etag.IsString()) {
    sidecar.etag = etag.AsString();
  }
  const Value& last_modified = root.Get("lastModified");
  if (last_modified.IsString()) {
    sidecar.last_modified = last_modified.AsString();
  }
  const Value& total = root.Get("total");
  if (total.IsNumber() && total.AsNumber() > 0 &&
      total.AsNumber() < 9007199254740992.0 &&
      std::floor(total.AsNumber()) == total.AsNumber()) {
    sidecar.total = static_cast<long long>(total.AsNumber());
  }
  return sidecar;
}

Value Number(long long n) { return Value::Number(static_cast<double>(n)); }

// The sidecar as an object; url "" vouches for no partial.
Value ToJson(const Sidecar& sidecar, const std::string& url) {
  Value meta = Value::Object();
  meta.Set("url", Value::String(url));
  if (!sidecar.etag.empty()) {
    meta.Set("etag", Value::String(sidecar.etag));
  }
  if (!sidecar.last_modified.empty()) {
    meta.Set("lastModified", Value::String(sidecar.last_modified));
  }
  if (sidecar.total > 0) {
    meta.Set("total", Number(sidecar.total));
  }
  if (!sidecar.slow.empty()) {
    meta.Set("slow", Value::String(sidecar.slow));
  }
  if (!sidecar.setbacks.empty()) {
    Value setbacks = Value::Array();
    for (const Setback& setback : sidecar.setbacks) {
      Value entry = Value::Array();
      entry.Push(Value::String(setback.url));
      entry.Push(Value::Number(setback.unanswered));
      entry.Push(Value::Number(setback.turn));
      entry.Push(Value::Bool(setback.no_range));
      setbacks.Push(std::move(entry));
    }
    meta.Set("setbacks", std::move(setbacks));
  }
  return meta;
}

// How many downloads so far brought bytes that never add up.
int Turn(const Sidecar& sidecar) {
  int turn = 0;
  for (const Setback& setback : sidecar.setbacks) {
    turn = std::max(turn, setback.turn);
  }
  return turn;
}

// Removes url's setback and returns it, an empty one when it had none.
Setback TakeSetback(Sidecar* sidecar, const std::string& url) {
  auto& all = sidecar->setbacks;
  const auto it = std::find_if(all.begin(), all.end(), [&](const Setback& one) {
    return one.url == url;
  });
  Setback taken;
  taken.url = url;
  if (it != all.end()) {
    taken = *it;
    all.erase(it);
  }
  return taken;
}

// Sets the result's "sidecar" when a spent switch has to be remembered:
// partial_url "" when no partial survives. asked: the mirror a request is
// about to go to, "" when one answered.
void KeepSwitch(Value* result, Sidecar sidecar, const std::string& partial_url,
                const std::string& asked) {
  if (sidecar.slow.empty()) {
    return;
  }
  if (!asked.empty()) {
    const int turn = Turn(sidecar);
    Setback setback = TakeSetback(&sidecar, asked);
    setback.unanswered++;
    setback.turn = turn;
    sidecar.setbacks.push_back(setback);
  }
  if (partial_url.empty()) {
    sidecar.etag.clear();
    sidecar.last_modified.clear();
    sidecar.total = 0;
  }
  result->Set("sidecar",
              Value::String(flowjson::Stringify(ToJson(sidecar, partial_url))));
}

Value Action(const char* action) {
  Value result = Value::Object();
  result.Set("action", Value::String(action));
  return result;
}

std::string Complete(long long total) {
  Value result = Action("complete");
  result.Set("total", Number(total));
  return flowjson::Stringify(result);
}

bool IsEncoded(const std::string& content_encoding) {
  std::string encoding = Trim(content_encoding);
  if (encoding.empty()) {
    return false;
  }
  for (char& c : encoding) {
    if (c >= 'A' && c <= 'Z') {
      c = static_cast<char>(c - 'A' + 'a');
    }
  }
  return encoding != "identity";
}

}  // namespace

long long ParseContentRangeTotal(const std::string& header,
                                 long long expected_start) {
  const std::string unit = "bytes ";
  if (header.compare(0, unit.size(), unit) != 0) {
    return -1;
  }
  const std::string range = header.substr(unit.size());
  const size_t slash = range.find('/');
  const size_t dash = range.find('-');
  if (slash == std::string::npos || dash == std::string::npos || dash > slash) {
    return -1;
  }
  const long long start = ParseDigits(Trim(range.substr(0, dash)));
  const long long end = ParseDigits(Trim(range.substr(dash + 1, slash - dash - 1)));
  if (start < 0 || end < 0 || start != expected_start || end < start) {
    return -1;
  }
  const std::string total_part = Trim(range.substr(slash + 1));
  if (total_part == "*") {
    return 0;
  }
  const long long total = ParseDigits(total_part);
  return total > end ? total : -1;
}

std::string PlanRequestJson(const std::string& sidecar_text,
                            const std::string& url, long long partial_size) {
  const Sidecar sidecar = ReadSidecar(sidecar_text, url);
  if (sidecar.valid && partial_size > 0) {
    if (sidecar.total > 0 && partial_size == sidecar.total) {
      return Complete(sidecar.total);
    }
    if (sidecar.total <= 0 || partial_size < sidecar.total) {
      Value headers = Value::Object();
      headers.Set("Range", Value::String("bytes=" + std::to_string(partial_size) + "-"));
      headers.Set("Accept-Encoding", Value::String("identity"));
      const std::string& validator =
          sidecar.etag.empty() ? sidecar.last_modified : sidecar.etag;
      if (!validator.empty()) {
        headers.Set("If-Range", Value::String(validator));
      }
      Value result = Action("resume");
      result.Set("offset", Number(partial_size));
      if (sidecar.total > 0) {
        result.Set("total", Number(sidecar.total));
      }
      if (!sidecar.slow.empty()) {
        result.Set("slowSwitched", Value::Bool(true));
      }
      KeepSwitch(&result, sidecar, url, url);
      result.Set("headers", headers);
      return flowjson::Stringify(result);
    }
  }
  Value result = Action("fresh");
  if (!sidecar.slow.empty()) {
    result.Set("slowSwitched", Value::Bool(true));
    KeepSwitch(&result, sidecar, "", url);
  }
  return flowjson::Stringify(result);
}

std::string ClassifyResponseJson(int status, long long resume_offset,
                                 const std::string& content_range,
                                 const std::string& content_encoding,
                                 long long content_length,
                                 const std::string& sidecar_text,
                                 const std::string& url,
                                 long long partial_size) {
  Sidecar sidecar = ReadSidecar(sidecar_text, url);
  const auto restart = [&] {
    Value result = Action("restart");
    KeepSwitch(&result, sidecar, "", url);
    return flowjson::Stringify(result);
  };
  if (status == 416) {
    if (sidecar.valid && sidecar.total > 0 && partial_size == sidecar.total) {
      return Complete(sidecar.total);
    }
    return restart();
  }
  if (status < 200 || status > 299) {
    return flowjson::Stringify(Action("httpError"));
  }
  const bool encoded = IsEncoded(content_encoding);
  const bool append = status == 206 && resume_offset > 0;
  long long total = 0;
  if (append) {
    // Encoded range bytes or a missing/mismatched Content-Range: the appended
    // bytes could not be trusted. Restarting (once) beats failing, which
    // would keep the partial and hit the same wall on every attempt.
    total = encoded ? -1 : ParseContentRangeTotal(content_range, resume_offset);
    if (total < 0) {
      return restart();
    }
  } else if (!encoded && content_length > 0) {
    total = content_length;
  }
  Value result = Action("write");
  result.Set("append", Value::Bool(append));
  result.Set("base", Number(append ? resume_offset : 0));
  result.Set("total", Number(total));
  result.Set("encoded", Value::Bool(encoded));
  result.Set("persistSidecar", Value::Bool(!encoded));
  const int turn = Turn(sidecar);
  Setback setback = TakeSetback(&sidecar, url);
  if (!append && (setback.no_range || encoded || resume_offset > 0)) {
    setback.unanswered = 0;
    setback.turn = turn + 1;
    setback.no_range = true;
    sidecar.setbacks.push_back(setback);
  }
  KeepSwitch(&result, sidecar, encoded ? "" : url, "");
  return flowjson::Stringify(result);
}

std::string SidecarJson(const std::string& url, const std::string& etag,
                        const std::string& last_modified,
                        const std::string& previous_sidecar, long long total,
                        bool given_up) {
  Sidecar sidecar = ReadSidecar(previous_sidecar, url);
  if (given_up) {
    sidecar.slow = url;
    TakeSetback(&sidecar, url);
    return flowjson::Stringify(ToJson(sidecar, sidecar.valid ? url : ""));
  }
  if (!etag.empty()) {
    sidecar.etag = etag;
  }
  if (!last_modified.empty()) {
    sidecar.last_modified = last_modified;
  }
  sidecar.total = total;
  return flowjson::Stringify(ToJson(sidecar, url));
}

}  // namespace resume
}  // namespace pushy
