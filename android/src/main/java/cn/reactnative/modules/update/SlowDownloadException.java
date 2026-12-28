package cn.reactnative.modules.update;

import java.io.IOException;

/**
 * A transfer given up because its mirror was too slow (TransferMonitor).
 * Rejected with DOWNLOAD_SLOW, so the caller tries the next mirror.
 */
class SlowDownloadException extends IOException {
    SlowDownloadException(String url, Throwable cause) {
        super("Mirror too slow: " + url, cause);
    }
}
