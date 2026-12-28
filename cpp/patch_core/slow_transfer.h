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
// is left and this update has not switched for slowness yet, and a downloader
// ignores it once a mirror was given up for the archive in an earlier launch.
// Without a policy a download is never interrupted.
//
// What the abandoned mirror delivered is kept, by the same steps in all three
// downloaders (DownloadTask.java, RCTPushyDownloader.mm, DownloadTask.ts):
//  - A stray <archive>.held is deleted, the sidecar is written to
//    <archive>.held.resume, then <archive> is renamed to <archive>.held. If
//    any of it fails the download goes on with the same mirror instead.
//  - From then on the existence of <archive>.held.resume means "switched
//    once": no mirror is given up for this archive again, whatever its URL.
//  - A request the held sidecar vouches for (resume_plan.h: the same URL)
//    first puts the held bytes back in place of the other mirror's. So the
//    next launch, which starts with the server's first mirror again,
//    continues as if there had been no switch.
//  - Both files go when the archive is installed, or with the regular cleanup
//    of the download directory.
// Without a switch neither file ever exists.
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
//   on_disk    bytes of the archive this request continues from; the next
//              mirror would start without them
//   received   body bytes this request has delivered so far (a resumed
//              transfer starts at 0)
//   total      the whole archive, -1 when unknown
//
// Slow is either:
//  - no body byte within firstByteMs of the first call; or
//  - over the last windowMs, all of it after the first byte, an average below
//    minKbps (kilobits per second) at which the rest would take more than
//    minRemainingMs longer than the whole archive from zero at minKbps. A
//    window without a single byte always counts; with an unknown total,
//    where there is no such estimate, nothing else does.
std::string StepJson(const std::string& policy, const std::string& state,
                     double now_ms, double on_disk, double received,
                     double total);

}  // namespace slow
}  // namespace pushy

#pragma GCC visibility pop
