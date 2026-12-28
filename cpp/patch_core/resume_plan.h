#pragma once

#include <string>

// Cross-launch resumable download (NATIVE_CHECKUPDATE_DESIGN §11.4): the pure
// decisions every platform's downloader makes around a partial archive and
// its `<archive>.resume` sidecar, one implementation for Android
// (DownloadTask.java, through JNI), iOS (RCTPushyDownloader.mm) and Harmony
// (DownloadTask.ts, through NAPI). The downloaders keep the IO: reading and
// writing the archive and the sidecar, the HTTP request, the single retry
// from zero, progress and limits. tests/resume-plan-vectors.json pins this
// layer.
//
// The sidecar records what a partial belongs to:
//   {"url": "...", "etag": "...", "lastModified": "...", "total": N}
// (url always; the validators when the server sent them; total only when
// known). A partial without a sidecar for the same URL is untrusted.
//
// It also remembers, across launches and mirrors, that this archive's one
// switch away from a slow mirror (slow_transfer.h) is spent:
//   "slow": URL    the mirror given up. While present, no mirror is given up
//                  for this archive again.
//   "setbacks": [[URL, UNANSWERED, TURN, NO_RANGE], ...]  mirrors that left
//                  nothing to resume when last asked: UNANSWERED requests in
//                  a row without an answer; NO_RANGE when it answers a range
//                  with the whole file or encodes the body, so that its bytes
//                  never add up; TURN counts the downloads of that kind, over
//                  all mirrors, up to when it was last asked.
// The setbacks only ever accompany "slow": without a switch the sidecar is what
// it was before there were any. flowcore::OrderMirrors reads them, so that the
// next launch continues where bytes add up. They go when the archive is
// consumed or discarded; a sidecar may hold them alone, with "url": "".
//
// JSON strings in and out, so the bindings stay thin. Keep the core internal
// to whichever binary links it (see podspec Core).
#pragma GCC visibility push(hidden)

namespace pushy {
namespace resume {

// A sidecar is a few hundred bytes; anything larger is not one.
constexpr long long kMaxSidecarBytes = 64 * 1024;

// "bytes <start>-<end>/<total>" (RFC 9110 §14.4), whitespace around the
// numbers allowed, digits only. Returns the total (0 when "*"), or -1 when the
// header is missing or malformed, the start is not expected_start, or the
// range and total contradict each other (end before start, a numeric total
// not beyond end): the appended bytes could not be trusted. A total of 0
// would otherwise pass as "unknown" and skip the final size check.
long long ParseContentRangeTotal(const std::string& header,
                                 long long expected_start);

// What to do before the request, from the sidecar text ("" when there is
// none) and the size of the partial on disk (0 when there is none):
//   {"action":"complete","total":N}  the partial is the whole archive (the
//       process died between download end and unzip): nothing to transfer.
//   {"action":"resume","offset":N,"total":N,"headers":{...}}  (total only
//       when known) send these headers:
//       Range, Accept-Encoding: identity (offsets must address the bytes on
//       disk) and, when the sidecar has a validator, If-Range (a changed file
//       then comes back as a full 200 instead of mismatched bytes).
//   {"action":"fresh"}  discard the partial and its sidecar; send a plain
//       request (fresh downloads keep the platform's transparent encoding).
// "slowSwitched":true when no mirror may be given up as too slow any more.
//
// Here and in ClassifyResponseJson, a "sidecar" member is the text to go on
// with instead of the one passed in: write it before the request goes out (a
// plan's), in place of a sidecar that is to be deleted, or pass it to
// SidecarJson. Only present once "slow" is recorded.
std::string PlanRequestJson(const std::string& sidecar, const std::string& url,
                            long long partial_size);

// What to do with the response to a request PlanRequestJson planned
// (resume_offset is its offset, 0 for a fresh request; partial_size the
// partial's size now; content_length the body's, -1 when unknown):
//   {"action":"complete","total":N}  416 and the partial is the whole archive.
//   {"action":"restart"}  the partial is stale (416, an encoded range body, a
//       missing or mismatched Content-Range): discard it and its sidecar and
//       retry once from zero.
//   {"action":"httpError"}  any other non-2xx status: keep the partial and
//       its sidecar (the resume state) and fail.
//   {"action":"write","append":B,"base":N,"total":N,"encoded":B,
//    "persistSidecar":B}  stream the body: appended at base (append) or
//       replacing the partial (base 0); total is the whole archive (0 when
//       unknown or the body is encoded). Persist the sidecar before the first
//       byte lands unless the body is encoded (no resume across an encoded
//       transfer: offsets would address the encoded representation), in
//       which case delete it.
std::string ClassifyResponseJson(int status, long long resume_offset,
                                 const std::string& content_range,
                                 const std::string& content_encoding,
                                 long long content_length,
                                 const std::string& sidecar,
                                 const std::string& url,
                                 long long partial_size);

// The sidecar text for url: this response's validators, falling back to the
// previous sidecar's (same url only) when the response omits them, and total
// when it is known (> 0). Downloaders write it before streaming and once more
// with the final size after a complete, unencoded transfer, so a process
// that dies between download end and unzip finds the archive complete even
// when the length was unknown up front. What a switch recorded carries over
// from any url's sidecar.
//
// given_up: this mirror was just given up as too slow. The sidecar of its
// partial (previous_sidecar) stays as it is and records that; without a
// trusted partial it vouches for none.
std::string SidecarJson(const std::string& url, const std::string& etag,
                        const std::string& last_modified,
                        const std::string& previous_sidecar, long long total,
                        bool given_up = false);

}  // namespace resume
}  // namespace pushy

#pragma GCC visibility pop
