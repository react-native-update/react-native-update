#import <Foundation/Foundation.h>

// Path of the resume sidecar that records what a partial download at
// `savePath` belongs to (url + validators + total). Shared with the unzip
// step, which must drop it together with the archive it vouches for.
FOUNDATION_EXPORT NSString *RCTPushyResumeSidecarPath(NSString *savePath);

// What earlier downloads left at `savePath`, for the order of its mirrors
// (flowcore::OrderMirrors): {sidecar, size}; nil without a sidecar.
FOUNDATION_EXPORT NSDictionary *RCTPushyPartialDownload(NSString *savePath);

// Size of the file at `path` in bytes; -1 when it cannot be read.
FOUNDATION_EXPORT long long RCTPushyFileSize(NSString *path);

// nil when the volume holding `path` can take `bytesToWrite` plus the
// cpp/patch_core/archive_limits.h safety margin (or the free space is
// unknown); the reason otherwise. `path` need not exist yet — the check walks
// up to an existing ancestor.
FOUNDATION_EXPORT NSString *RCTPushyFreeSpaceShortfall(NSString *path, long long bytesToWrite);

@interface RCTPushyDownloader : NSObject

// slowSwitch: the policy (cpp/patch_core/slow_transfer.h) under which the
// download may be given up as too slow, failing with DOWNLOAD_SLOW; nil or
// empty never. mayGiveUp is asked right before that happens.
// transferHandler gets one entry per HTTP request once it is over, before
// completionHandler: {url, bytes, durationMs, firstByteMs?, ok, slow}.
+ (void)download:(NSString *)downloadPath savePath:(NSString *)savePath
    timeoutInterval:(NSTimeInterval)timeoutInterval
         slowSwitch:(NSString *)slowSwitch
          mayGiveUp:(BOOL (^)(void))mayGiveUp
    progressHandler:(void (^)(long long, long long))progressHandler
    transferHandler:(void (^)(NSDictionary *transfer))transferHandler
completionHandler:(void (^)(NSString *path, NSError *error))completionHandler;

@end
