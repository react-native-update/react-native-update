package cn.reactnative.modules.update;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * What DownloadTask leaves on disk when a slow mirror is given up
 * (cpp/patch_core/slow_transfer.h). Putting it back needs the native resume
 * decision, which the JVM tests do not have; the same steps are covered by
 * src/__tests__/harmonyDownloadTask.test.ts and cross_launch_test.cpp.
 */
public class HeldPartialTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();
    private File archive;
    private File sidecar;
    private File held;
    private File record;

    @Before
    public void setUp() {
        archive = new File(folder.getRoot(), "h.ppk");
        sidecar = new File(folder.getRoot(), "h.ppk.resume");
        held = new File(folder.getRoot(), "h.ppk.held");
        record = new File(folder.getRoot(), "h.ppk.held.resume");
    }

    private static void write(File file, String text) throws Exception {
        Files.write(file.toPath(), text.getBytes(StandardCharsets.UTF_8));
    }

    private static String read(File file) throws Exception {
        return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
    }

    @Test
    public void movesThePartialAsideAndDropsItOnceInstalled() throws Exception {
        write(archive, "bytes");
        write(sidecar, "{}");
        assertTrue(DownloadTask.holdPartial(archive));
        assertEquals("bytes", read(held));
        assertEquals("{}", read(record));
        assertFalse(archive.exists());
        assertFalse(sidecar.exists());
        DownloadTask.deleteHeldPartial(archive);
        assertArrayEquals(new String[0], folder.getRoot().list());
    }

    @Test
    public void nothingDeliveredLeavesOnlyTheRecord() throws Exception {
        assertFalse(DownloadTask.restoreHeldPartial(archive, "https://a/x"));
        assertTrue(DownloadTask.holdPartial(archive));
        assertArrayEquals(new String[] {record.getName()}, folder.getRoot().list());
        // The record's age decides when the regular cleanup takes it.
        assertTrue(record.setLastModified(1000));
        assertTrue(DownloadTask.restoreHeldPartial(archive, "https://a/x"));
        assertTrue(record.lastModified() > 1000);
        assertArrayEquals(new String[] {record.getName()}, folder.getRoot().list());
    }

    @Test
    public void aFailedMoveLeavesThePartialInPlace() throws Exception {
        write(archive, "bytes");
        write(sidecar, "{}");
        // Neither can be replaced: a directory that is not empty.
        assertTrue(record.mkdir());
        assertFalse(DownloadTask.holdPartial(archive));
        assertTrue(record.delete());
        assertTrue(new File(held, "x").mkdirs());
        assertFalse(DownloadTask.holdPartial(archive));
        assertEquals("bytes", read(archive));
        assertEquals("{}", read(sidecar));
    }
}
