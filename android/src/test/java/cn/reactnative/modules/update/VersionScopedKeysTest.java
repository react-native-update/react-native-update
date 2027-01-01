package cn.reactnative.modules.update;

import static org.junit.Assert.assertEquals;

import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import org.junit.Test;

public class VersionScopedKeysTest {
    private static final List<String> STORED = Arrays.asList(
        "schemaVersion",
        "uuid",
        "nativeConfig",
        "bundleHashCache",
        "packageVersion",
        "currentVersion",
        "hash_abc",
        "hash_def",
        "firstLoadMarked",
        "nativeCheckIncomplete",
        "refusedVersions",
        "bytecodeVersionCache",
        null
    );

    // The round breadcrumb survives both: it only decides whether the next
    // launch resumes the round without the start delay. The response cache
    // lives in the cache store, which both events clear as a whole. A refused
    // version stays refused, and the embedded bundle's bytecode version stays
    // cached, until the binary changes.
    private static final HashSet<String> VERSION_KEYS = new HashSet<>(Arrays.asList(
        "hash_abc", "hash_def", "firstLoadMarked"));

    @Test
    public void resetDropsVersionKeysAndKeepsInstallKeysAndRefusals() {
        assertEquals(VERSION_KEYS, new HashSet<>(VersionScopedKeys.clearedOnReset(STORED)));
    }

    @Test
    public void upgradeDropsVersionKeysAndRefusalsAndKeepsInstallKeys() {
        HashSet<String> cleared = new HashSet<>(VERSION_KEYS);
        cleared.add("refusedVersions");
        cleared.add("bytecodeVersionCache");
        assertEquals(cleared, new HashSet<>(VersionScopedKeys.clearedOnUpgrade(STORED)));
    }

    @Test
    public void keyNamesMatchTheirOwners() {
        assertEquals("firstLoadMarked", StoreSchema.KEY_FIRST_LOAD_MARKER);
        assertEquals("nativeCheckIncomplete", StoreSchema.KEY_ROUND_BREADCRUMB);
        assertEquals("nativeCheckResp", StoreSchema.KEY_CHECK_CACHE);
        assertEquals("nativeConfig", StoreSchema.KEY_NATIVE_CONFIG);
        assertEquals("refusedVersions", StoreSchema.KEY_REFUSED_VERSIONS);
    }
}
