package cn.reactnative.modules.update;

/**
 * A version this binary cannot run (BytecodeCheck) was refused instead of
 * activated or downloaded. UpdateModule rejects it with INCOMPATIBLE_BUNDLE.
 */
class IncompatibleBundleException extends IllegalStateException {
    IncompatibleBundleException(String hash, String detail) {
        super("Bundle version " + hash + " cannot run on this binary: " + detail);
    }
}
