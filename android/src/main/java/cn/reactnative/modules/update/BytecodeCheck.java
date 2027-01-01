package cn.reactnative.modules.update;

import androidx.annotation.Nullable;
import java.io.IOException;
import java.io.InputStream;

/**
 * Whether a downloaded bundle's Hermes bytecode can run on this binary: the
 * shared core's comparison with the embedded bundle
 * (cpp/patch_core/bytecode_check.h, over JNI).
 */
final class BytecodeCheck {
    /** Magic and version: all of a bundle the check ever reads. */
    private static final int HEADER_BYTES = 12;

    private BytecodeCheck() {
    }

    /** The bytecode version a bundle stream starts with; 0 when unknown. */
    static int versionOf(InputStream in) throws IOException {
        byte[] header = new byte[HEADER_BYTES];
        int length = 0;
        while (length < header.length) {
            int read = in.read(header, length, header.length - length);
            if (read < 0) {
                return 0;
            }
            length += read;
        }
        return versionOf(header);
    }

    private static native int versionOf(byte[] header);

    /**
     * "hbc 96 != 99" when the bundle cannot run next to an embedded bundle of
     * embeddedVersion; null when it can or either version is unknown (0).
     */
    @Nullable
    static native String mismatch(String bundlePath, int embeddedVersion);

    /** The refused versions (StoreSchema.KEY_REFUSED_VERSIONS; null for none) with hash added. */
    static native String addRefused(String refused, String hash, String detail);

    /** Whether hash is one of the refused versions. */
    static native boolean isRefused(String refused, String hash);

    /** The refused versions once JS reports hash. */
    static native String markReported(String refused, String hash);
}
