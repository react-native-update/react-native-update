// The downloaders' decisions behind a C interface, for
// src/__tests__/crossLaunchDownload.test.ts (bun:ffi). A result is valid until
// the next call. The header's visibility is hidden, hence the attribute.
#include <string>

#include "../resume_plan.h"
#include "../slow_transfer.h"

#define EXPORTED extern "C" __attribute__((visibility("default")))

namespace {

const char* Keep(std::string text) {
  static std::string kept;
  kept = std::move(text);
  return kept.c_str();
}

long long Bytes(double value) { return static_cast<long long>(value); }

}  // namespace

EXPORTED const char* planRequest(const char* sidecar, const char* url,
                                 double partial_size) {
  return Keep(
      pushy::resume::PlanRequestJson(sidecar, url, Bytes(partial_size)));
}

EXPORTED const char* classifyResponse(int status, double resume_offset,
                                      const char* content_range,
                                      double content_length,
                                      const char* sidecar, const char* url,
                                      double partial_size) {
  return Keep(pushy::resume::ClassifyResponseJson(
      status, Bytes(resume_offset), content_range, "", Bytes(content_length),
      sidecar, url, Bytes(partial_size)));
}

EXPORTED const char* sidecar(const char* url, const char* previous,
                             double total, bool given_up) {
  return Keep(pushy::resume::SidecarJson(url, "", "", previous, Bytes(total),
                                         given_up));
}

EXPORTED const char* slowStep(const char* policy, const char* state, double now,
                              double on_disk, double received, double total) {
  return Keep(
      pushy::slow::StepJson(policy, state, now, on_disk, received, total));
}
