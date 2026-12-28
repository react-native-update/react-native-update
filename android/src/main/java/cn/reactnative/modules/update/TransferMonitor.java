package cn.reactnative.modules.update;

import android.util.Log;
import androidx.annotation.Nullable;
import java.io.Closeable;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Watches one HTTP transfer: measures it, and — only with a slowSwitch policy
 * — gives it up when the shared core (SlowTransfer.step) finds its mirror too
 * slow. A thread of its own does the watching, because the download thread
 * sits in a blocking read while nothing arrives.
 */
final class TransferMonitor implements Closeable {
    private static final long TICK_MS = 500;

    /** SlowTransfer.step; the JVM tests have no native library. */
    interface Core {
        @Nullable
        String step(String policy, String state, long nowMs, long onDisk, long received, long total);
    }

    private final String policy;
    private final Core core;
    private final Runnable abort;
    private final long startNanos = System.nanoTime();
    private long firstByteNanos;
    private long endNanos;
    private long received;
    private long onDisk;
    private long total;
    private String state = "";
    private boolean slow;
    private boolean closed;

    /**
     * Starts watching a request that continues from onDisk bytes of an
     * archive of total bytes (-1 when unknown); without a policy (null or
     * empty) it only measures.
     */
    static TransferMonitor start(
        @Nullable String policy, long onDisk, long total, Runnable abort) {
        return start(policy, onDisk, total, abort, SlowTransfer::step);
    }

    static TransferMonitor start(
        @Nullable String policy, long onDisk, long total, Runnable abort, Core core) {
        TransferMonitor monitor = new TransferMonitor(policy == null ? "" : policy, abort, core);
        monitor.setArchive(onDisk, total);
        if (!monitor.policy.isEmpty()) {
            Threads.startDaemon("pushy-transfer-monitor", monitor::watch);
        }
        return monitor;
    }

    private TransferMonitor(String policy, Runnable abort, Core core) {
        this.policy = policy;
        this.abort = abort;
        this.core = core;
    }

    private synchronized void watch() {
        try {
            while (!closed && !tick()) {
                wait(TICK_MS);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Throwable e) {
            // Not being able to judge (a stale native library) must not cost
            // the download: it goes on unwatched.
            Log.w(Texts.LOG_TAG, "slow transfer check failed: " + e);
        }
    }

    // Whether the transfer was given up.
    private boolean tick() throws JSONException {
        String next = core.step(
            policy, state, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos),
            onDisk, received, total);
        if (next == null) {
            return false;
        }
        state = next;
        // While a crash is held the process has seconds left: the partial of
        // this mirror is worth more than a fresh start on another one.
        if (!new JSONObject(next).optBoolean("slow") || SyncCoordinator.isCrashHeld()) {
            return false;
        }
        slow = true;
        abort.run();
        return true;
    }

    /** What the response settled: the offset it continues from and the total. */
    synchronized void setArchive(long onDiskBytes, long totalBytes) {
        onDisk = onDiskBytes;
        total = totalBytes > 0 ? totalBytes : -1;
    }

    /** Body bytes delivered so far. */
    synchronized void setReceived(long bytes) {
        if (received == 0 && bytes > 0) {
            firstByteNanos = System.nanoTime();
        }
        received = bytes;
    }

    /** The transfer is over; isSlow() no longer changes. */
    @Override
    public synchronized void close() {
        if (!closed) {
            closed = true;
            endNanos = System.nanoTime();
            notifyAll();
        }
    }

    synchronized boolean isSlow() {
        return slow;
    }

    /** The closed transfer's entry for DownloadStats. */
    synchronized JSONObject toStats(String url, boolean ok) throws JSONException {
        JSONObject stats = new JSONObject()
            .put("url", url)
            .put("bytes", received)
            .put("durationMs", TimeUnit.NANOSECONDS.toMillis(endNanos - startNanos))
            .put("ok", ok)
            .put("slow", slow && !ok);
        if (received > 0) {
            stats.put("firstByteMs", TimeUnit.NANOSECONDS.toMillis(firstByteNanos - startNanos));
        }
        return stats;
    }
}
