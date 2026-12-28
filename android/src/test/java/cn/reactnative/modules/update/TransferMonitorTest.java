package cn.reactnative.modules.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

// The watching thread around the shared decision (cpp/patch_core/
// slow_transfer.h, pinned by its own vectors): here the decision is scripted.
public class TransferMonitorTest {
    private static final String SLOW = "{\"slow\":true}";
    private static final String FINE = "{\"slow\":false}";

    @Test
    public void givesUpOnceWithoutAnyData() throws Exception {
        CountDownLatch aborted = new CountDownLatch(1);
        AtomicInteger aborts = new AtomicInteger();
        AtomicInteger steps = new AtomicInteger();
        TransferMonitor monitor = TransferMonitor.start("{}", 7, 0, () -> {
            aborts.incrementAndGet();
            aborted.countDown();
        }, (policy, state, nowMs, onDisk, received, total) -> {
            assertEquals("{}", policy);
            assertEquals(0, received);
            assertEquals(7, onDisk);
            assertEquals(-1, total);
            // The state comes back as returned.
            assertEquals(steps.get() == 0 ? "" : FINE, state);
            return steps.incrementAndGet() < 2 ? FINE : SLOW;
        });
        assertTrue(aborted.await(5, TimeUnit.SECONDS));
        Thread.sleep(700);
        monitor.close();
        assertTrue(monitor.isSlow());
        assertEquals(1, aborts.get());
        assertEquals(2, steps.get());
        JSONObject stats = monitor.toStats("https://a/x", false);
        assertTrue(stats.getBoolean("slow"));
        assertFalse(stats.has("firstByteMs"));
        // A transfer that made it anyway was not given up.
        assertFalse(monitor.toStats("https://a/x", true).getBoolean("slow"));
    }

    @Test
    public void withoutAPolicyItOnlyMeasures() throws Exception {
        for (String policy : new String[] {null, ""}) {
            TransferMonitor monitor = TransferMonitor.start(policy, 0, -1, () -> {
                throw new AssertionError("aborted");
            }, (p, state, nowMs, onDisk, received, total) -> {
                throw new AssertionError("asked");
            });
            monitor.setReceived(10);
            monitor.setReceived(30);
            monitor.close();
            assertFalse(monitor.isSlow());
            JSONObject stats = monitor.toStats("https://a/x", true);
            assertEquals(30, stats.getLong("bytes"));
            assertTrue(stats.getLong("firstByteMs") <= stats.getLong("durationMs"));
        }
    }

    @Test
    public void aCoreThatFailsLeavesTheTransferAlone() throws Exception {
        AtomicInteger steps = new AtomicInteger();
        TransferMonitor monitor = TransferMonitor.start("{}", 0, -1, () -> {
            throw new AssertionError("aborted");
        }, (policy, state, nowMs, onDisk, received, total) -> {
            steps.incrementAndGet();
            throw new UnsatisfiedLinkError("step");
        });
        Thread.sleep(700);
        monitor.close();
        assertFalse(monitor.isSlow());
        assertEquals(1, steps.get());
    }

    @Test
    public void aClosedMonitorNeverAborts() throws Exception {
        AtomicInteger aborts = new AtomicInteger();
        TransferMonitor monitor = TransferMonitor.start(
            "{}", 0, -1, aborts::incrementAndGet,
            (policy, state, nowMs, onDisk, received, total) -> nowMs < 400 ? FINE : SLOW);
        monitor.close();
        Thread.sleep(700);
        assertEquals(0, aborts.get());
        assertFalse(monitor.isSlow());
    }

    @Test
    public void statsAreTakenOncePerVersion() throws Exception {
        TransferMonitor monitor = TransferMonitor.start(null, 0, -1, () -> { });
        monitor.close();
        DownloadStats.record("other", monitor, "https://o/x", true);
        for (int i = 0; i < 20; i++) {
            DownloadStats.record("hash", monitor, "https://a/" + i, true);
        }
        JSONArray taken = new JSONArray(DownloadStats.take("hash"));
        assertEquals(16, taken.length());
        assertEquals("https://a/19", taken.getJSONObject(15).getString("url"));
        assertEquals("[]", DownloadStats.take("hash"));
        assertEquals("[]", DownloadStats.take("other"));
    }

    @Test
    public void aSlowMirrorHasItsOwnCode() {
        assertEquals(ErrorCodes.DOWNLOAD_SLOW,
            ErrorCodes.forDownloadFailure(new SlowDownloadException("https://a/x", null)));
        assertTrue(ErrorCodes.isMirrorRetryable(ErrorCodes.DOWNLOAD_SLOW));
    }
}
