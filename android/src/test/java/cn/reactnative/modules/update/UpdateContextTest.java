package cn.reactnative.modules.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.ReadableType;
import java.io.File;
import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.BeforeClass;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

// What a binary upgrade does to the update state, and how a version whose
// bytecode this binary cannot run is refused: the production UpdateContext and
// UpdateModule over the production JNI code, built for this machine by
// scripts/build-host-jni.sh. Only Android itself is a stand-in.
public class UpdateContextTest {
    private static final long INSTALLED_AT = 7;
    private static final int EMBEDDED = 99;
    private static final String DETAIL = "hbc 96 != 99";

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    private final Map<String, StoreMigrationTest.FakePrefs> stores = new HashMap<>();
    private StoreMigrationTest.FakePrefs state;

    @BeforeClass
    public static void loadLibrary() throws Exception {
        String path = System.getenv("PUSHY_HOST_JNI");
        if (path == null) {
            path = "../.tmp/host-jni/" + System.mapLibraryName("rnpushy");
        }
        File library = new File(path).getAbsoluteFile();
        assertTrue(library + " is missing: run scripts/build-host-jni.sh "
            + "(or point PUSHY_HOST_JNI at the library)", library.exists());
        // First: binding the natives initializes classes that would load it again.
        Field loaded = NativeCore.class.getDeclaredField("loaded");
        loaded.setAccessible(true);
        loaded.setBoolean(null, true);
        System.load(library.getPath());
    }

    @Before
    public void createStores() {
        state = new StoreMigrationTest.FakePrefs(new HashMap<>());
        state.values.put(StoreSchema.KEY_SCHEMA_VERSION, "1");
        state.values.put(StoreSchema.KEY_PACKAGE_VERSION, "2.0");
        state.values.put(StoreSchema.KEY_BYTECODE_VERSION_CACHE,
            "2.0|" + INSTALLED_AT + "|" + EMBEDDED);
        stores.put(StoreSchema.STATE_STORE, state);
    }

    // ---- the binary upgrade ----

    @Test
    public void upgradeStopsTheConfigFromClaimingTheReplacedVersion() throws Exception {
        state.values.put(StoreSchema.KEY_PACKAGE_VERSION, "1.0");
        state.values.put(StoreSchema.KEY_NATIVE_CONFIG,
            "{\"appKey\":\"k\",\"packageVersion\":\"1.0\"}");
        start();
        JSONObject config = new JSONObject(stored(StoreSchema.KEY_NATIVE_CONFIG));
        assertFalse(config.has("packageVersion"));
        assertEquals("k", config.getString("appKey"));
        assertEquals("2.0", stored(StoreSchema.KEY_PACKAGE_VERSION));
    }

    @Test
    public void upgradeKeepsAnOverriddenVersion() throws Exception {
        state.values.put(StoreSchema.KEY_PACKAGE_VERSION, "1.0");
        state.values.put(StoreSchema.KEY_NATIVE_CONFIG,
            "{\"appKey\":\"k\",\"packageVersion\":\"override\"}");
        start();
        assertEquals("override", new JSONObject(stored(StoreSchema.KEY_NATIVE_CONFIG))
            .getString("packageVersion"));
    }

    @Test
    public void upgradeForgetsTheRefusedVersionsAndAResetDoesNot() {
        state.values.put(StoreSchema.KEY_REFUSED_VERSIONS, "{\"bad\":\"\"}");
        UpdateContext context = start();
        context.resetToPackagedBundle();
        assertEquals("{\"bad\":\"\"}", context.refusedVersions());

        state.values.put(StoreSchema.KEY_PACKAGE_VERSION, "1.0");
        assertEquals("", start().refusedVersions());
    }

    // ---- the launch ----

    @Test
    public void launchFallsBackToTheVersionBeforeARefusedOne() throws Exception {
        install("bad", 96);
        install("good", EMBEDDED);
        current("bad", "good", true);
        state.values.put(StoreSchema.KEY_HASH_INFO + "bad", "{}");
        UpdateContext context = start();

        assertEquals(bundle("good").getPath(), context.getBundleUrl("assets://packaged"));
        assertEquals("good", stored(StoreSchema.KEY_CURRENT_VERSION));
        assertNull("not a rollback", stored(StoreSchema.KEY_ROLLED_BACK_VERSION));
        assertNull("no first load", stored(StoreSchema.KEY_FIRST_LOAD_MARKER));
        assertNull(stored(StoreSchema.KEY_HASH_INFO + "bad"));
        assertEquals(refusal(DETAIL), context.refusedVersions());
        awaitRemoved("bad");
    }

    @Test
    public void launchUsesThePackagedBundleWithoutAnotherVersion() throws Exception {
        install("bad", 96);
        current("bad", null, false);
        assertEquals("assets://packaged", start().getBundleUrl("assets://packaged"));
        assertNull(stored(StoreSchema.KEY_CURRENT_VERSION));
    }

    @Test
    public void aRollbackNeverReturnsToARefusedVersion() throws Exception {
        install("good", EMBEDDED);
        install("bad", 96);
        current("good", "bad", false);
        // Its first load was consumed and never marked successful.
        state.values.put(StoreSchema.KEY_FIRST_TIME_OK, "0");
        assertEquals("assets://packaged", start().getBundleUrl("assets://packaged"));
        assertEquals("good", stored(StoreSchema.KEY_ROLLED_BACK_VERSION));
    }

    @Test
    public void launchRunsAVersionThatMatchesOrIsNotBytecode() throws Exception {
        install("good", EMBEDDED);
        current("good", null, false);
        assertEquals(bundle("good").getPath(), start().getBundleUrl());
        Files.write(bundle("good").toPath(), "var plain = 1;".getBytes(StandardCharsets.UTF_8));
        assertEquals(bundle("good").getPath(), start().getBundleUrl());
        assertNull(stored(StoreSchema.KEY_REFUSED_VERSIONS));
    }

    @Test
    public void launchUsesThePackagedBundleWhenTheVersionCannotBeDropped() throws Exception {
        install("bad", 96);
        install("good", EMBEDDED);
        current("bad", "good", true);
        UpdateContext context = start();
        state.throwOnCommit = new IllegalStateException("no disk");
        assertEquals("assets://packaged", context.getBundleUrl("assets://packaged"));
        assertEquals("nothing is consumed", "bad", stored(StoreSchema.KEY_CURRENT_VERSION));
        assertNull(stored(StoreSchema.KEY_FIRST_LOAD_MARKER));
        assertNull(stored(StoreSchema.KEY_ROLLED_BACK_VERSION));
        try {
            context.switchVersion("bad");
            fail("refused even when that cannot be recorded");
        } catch (IncompatibleBundleException expected) {
            // The next launch or switch checks again.
        }
        state.throwOnCommit = null;
        assertEquals(bundle("good").getPath(), context.getBundleUrl("assets://packaged"));
        // A state that only missed the disk is right in memory.
        install("bad2", 96);
        current("bad2", "good", false);
        state.failCommit = true;
        assertEquals(bundle("good").getPath(), context.getBundleUrl("assets://packaged"));
    }

    @Test
    public void anUnknownBinaryNeverUsesTheCachedEmbeddedVersion() throws Exception {
        install("new", EMBEDDED);
        current("new", null, false);
        // What an older binary could have left under the key without an identity.
        state.values.put(StoreSchema.KEY_PACKAGE_VERSION, "");
        state.values.put(StoreSchema.KEY_BYTECODE_VERSION_CACHE, "null|0|96");
        UpdateContext context = new UpdateContext(new FakeContext(), null);
        assertEquals(bundle("new").getPath(), context.getBundleUrl("assets://packaged"));
    }

    // ---- switching and downloading, as JS sees them ----

    @Test
    public void aRefusedSwitchKeepsItsCodeOnEveryAttempt() throws Exception {
        install("bad", 96);
        install("good", EMBEDDED);
        current("good", null, false);
        UpdateContext context = start();
        UpdateModule module = new UpdateModule(null, context);

        assertEquals("INCOMPATIBLE_BUNDLE", code(p -> module.setNeedUpdate(options("bad"), p)));
        assertEquals("good", stored(StoreSchema.KEY_CURRENT_VERSION));
        assertEquals(refusal(DETAIL), context.refusedVersions());
        // Now without a directory, which is another failure for any other hash.
        awaitRemoved("bad");
        assertEquals("INCOMPATIBLE_BUNDLE", code(p -> module.setNeedUpdate(options("bad"), p)));
        assertEquals("INCOMPATIBLE_BUNDLE", code(p -> module.reloadUpdate(options("bad"), p)));
        assertEquals("SWITCH_VERSION_FAILED", code(p -> module.setNeedUpdate(options("gone"), p)));
        try {
            context.commitSyncResult(
                UpdateContext.getResetGeneration(), "bad", "{}", true, "{}");
            fail("a round must not activate it either");
        } catch (IncompatibleBundleException expected) {
            assertNull(stored(StoreSchema.KEY_HASH_INFO + "bad"));
        }
    }

    @Test
    public void aRefusedVersionIsNotDownloadedAndAnyOtherIs() throws Exception {
        state.values.put(StoreSchema.KEY_REFUSED_VERSIONS, "{\"bad\":\"\"}");
        UpdateModule module = new UpdateModule(null, start());

        assertEquals("INCOMPATIBLE_BUNDLE",
            code(p -> module.downloadFullUpdate(options("bad"), p)));
        assertEquals("INCOMPATIBLE_BUNDLE",
            code(p -> module.downloadPatchFromPackage(options("bad"), p)));
        assertEquals("INCOMPATIBLE_BUNDLE",
            code(p -> module.downloadPatchFromPpk(options("bad"), p)));
        // Reaches the downloader, whose request fails on the unusable URL.
        assertEquals("DOWNLOAD_FAILED",
            code(p -> module.downloadFullUpdate(options("other"), p)));
        // An unreadable record holds nothing back.
        state.values.put(StoreSchema.KEY_REFUSED_VERSIONS, "{");
        assertEquals("DOWNLOAD_FAILED",
            code(p -> module.downloadFullUpdate(options("bad"), p)));
    }

    @Test
    public void aRefusalIsHandedOutUntilJsReportsIt() throws Exception {
        state.values.put(StoreSchema.KEY_REFUSED_VERSIONS, refusal(DETAIL));
        UpdateContext context = start();
        UpdateModule module = new UpdateModule(null, context);
        assertEquals(refusal(DETAIL), module.getTypedExportedConstants().get("refusedVersions"));
        assertEquals(refusal(DETAIL), module.getTypedExportedConstants().get("refusedVersions"));
        state.failCommit = true;
        assertEquals("FILE_OPERATION_FAILED", code(p -> module.markRefusedReported("bad", p)));
        state.failCommit = false;
        assertNull(code(p -> module.markRefusedReported("bad", p)));
        assertEquals(refusal(""), module.getTypedExportedConstants().get("refusedVersions"));
    }

    // ---- fixtures ----

    private UpdateContext start() {
        PackageInfo info = new PackageInfo();
        info.versionName = "2.0";
        info.lastUpdateTime = INSTALLED_AT;
        return new UpdateContext(new FakeContext(), info);
    }

    private final class FakeContext extends ContextWrapper {
        FakeContext() {
            super(null);
        }

        @Override
        public Context getApplicationContext() {
            return this;
        }

        @Override
        public File getFilesDir() {
            return folder.getRoot();
        }

        @Override
        public SharedPreferences getSharedPreferences(String name, int mode) {
            return stores.computeIfAbsent(
                name, key -> new StoreMigrationTest.FakePrefs(new HashMap<>()));
        }
    }

    private String stored(String key) {
        return StoreSchema.readString(state, key);
    }

    private static String refusal(String detail) {
        return "{\"bad\":\"" + detail + "\"}";
    }

    private void current(String current, String last, boolean firstTime) {
        StateCoreResult next = new StateCoreResult();
        next.packageVersion = "2.0";
        next.currentVersion = current;
        next.lastVersion = last;
        next.firstTime = firstTime;
        next.firstTimeOk = !firstTime;
        SharedPreferences.Editor editor = state.edit();
        StoreSchema.writeState(editor, next);
        editor.commit();
    }

    private File bundle(String hash) {
        return InstallRecord.bundleFile(
            new File(new File(folder.getRoot(), Texts.STORAGE_DIR_NAME), hash));
    }

    /** Installs a version like a download does: sealed, its bundle a bytecode header. */
    private void install(String hash, int bytecodeVersion) throws IOException {
        File bundle = bundle(hash);
        assertTrue(bundle.getParentFile().mkdirs());
        ByteBuffer header = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        header.putLong(0x1F1903C103BC1FC6L).putInt(bytecodeVersion);
        Files.write(bundle.toPath(), header.array());
        InstallRecord.seal(bundle.getParentFile(), hash, null, null);
    }

    private void awaitRemoved(String hash) throws InterruptedException {
        File directory = bundle(hash).getParentFile();
        for (int i = 0; i < 500 && directory.exists(); i++) {
            Thread.sleep(10);
        }
        assertFalse(hash + " is removed", directory.exists());
    }

    private interface Call {
        void run(Promise promise);
    }

    /** The rejection code JS gets; null when resolved. */
    private static String code(Call call) throws InterruptedException {
        BlockingQueue<Object[]> settled = new ArrayBlockingQueue<>(1);
        call.run((Promise) Proxy.newProxyInstance(
            Promise.class.getClassLoader(), new Class<?>[] {Promise.class},
            (proxy, method, args) -> {
                if ("resolve".equals(method.getName())) {
                    settled.add(new Object[] {null});
                } else if ("reject".equals(method.getName())) {
                    settled.add(args);
                }
                return null;
            }));
        Object[] outcome = settled.poll(20, TimeUnit.SECONDS);
        assertTrue("the promise settles", outcome != null);
        return (String) outcome[0];
    }

    private static ReadableMap options(String hash) {
        Map<String, String> values = new HashMap<>();
        values.put("hash", hash);
        values.put("originHash", "good");
        values.put(Texts.OPTION_URL_KEY, "not a url");
        return (ReadableMap) Proxy.newProxyInstance(
            ReadableMap.class.getClassLoader(), new Class<?>[] {ReadableMap.class},
            (proxy, method, args) -> {
                switch (method.getName()) {
                    case "hasKey":
                        return values.containsKey(args[0]);
                    case "isNull":
                        return !values.containsKey(args[0]);
                    case "getString":
                        return values.get(args[0]);
                    case "getType":
                        return ReadableType.String;
                    default:
                        throw new UnsupportedOperationException(method.getName());
                }
            });
    }
}
