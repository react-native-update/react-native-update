#pragma once

#include <string>

// Whether a download is slow enough to give up on this mirror and try the
// next one: one pure decision for the three platform downloaders
// (DownloadTask.java through JNI, RCTPushyDownloader.mm, Harmony's
// DownloadTask.ts through NAPI). The downloader calls it from a timer — not
// from its data callback, which never fires while nothing arrives — and, on
// "slow", cancels the request and fails it with DOWNLOAD_SLOW.
// tests/slow-transfer-vectors.json pins this layer.
//
// Who may be interrupted is decided elsewhere: the round engine and
// src/clientDownload.ts hand a policy to a download only when another mirror
// is left and this update has not switched for slowness yet. Without a policy
// a download is never interrupted.
// Keep the core internal to whichever binary links it (see podspec Core).
#pragma GCC visibility push(hidden)

namespace pushy {
namespace slow {

// <generated:slow-switch> (scripts/contract.ts; bun scripts/generate-contract.ts)
constexpr int kSupportedVersion = 1;
constexpr double kDefaultFirstByteMs = 4000;
constexpr double kDefaultWindowMs = 10000;
constexpr double kDefaultMinKbps = 1000;
constexpr double kDefaultMinRemainingMs = 15000;
// </generated:slow-switch>

// How often a downloader calls Step.
constexpr int kTickMs = 500;
// Two calls further apart than this did not watch the transfer in between
// (the process was suspended): that time counts neither towards the first
// byte nor towards the window, which starts over.
constexpr double kMaxTickGapMs = 3000;

// One observation. `state` is the previous return value, "" for the first
// call, made when the request starts; the result is the next state, JSON text
// whose "slow" member is true when the transfer should be given up.
//
//   policy     the server's slowSwitch object as JSON text. Each threshold
//              that is missing or not a positive finite number takes its
//              default. "" never interrupts.
//   now_ms     a monotonic clock
//   received   body bytes this request has delivered so far (a resumed
//              transfer starts at 0)
//   remaining  bytes still to come, -1 when the total is unknown
//
// Slow is either:
//  - no body byte within firstByteMs of the first call; or
//  - over the last windowMs, all of it after the first byte, an average below
//    minKbps (kilobits per second) while the rest would take longer than
//    minRemainingMs at that rate. With an unknown total there is no such
//    estimate, so only a window without a single byte counts: a trickle that
//    may be about to end is left alone.
std::string StepJson(const std::string& policy, const std::string& state,
                     double now_ms, double received, double remaining);

}  // namespace slow
}  // namespace pushy

#pragma GCC visibility pop
