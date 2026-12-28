package cn.reactnative.modules.update;

/** When a mirror is too slow to stay with (cpp/patch_core/slow_transfer.h). */
final class SlowTransfer {
    /** What the supportedSlowSwitchVersion constant reports to JS. */
    // <generated:slow-switch> (scripts/contract.ts; bun scripts/generate-contract.ts)
    static final int SUPPORTED_VERSION = 1;
    // </generated:slow-switch>

    static {
        NativeCore.ensureLoaded();
    }

    private SlowTransfer() {
    }

    /**
     * One observation of a transfer: returns the next state, JSON text whose
     * "slow" member is true when the transfer should be given up. policy is
     * the slowSwitch option, state the previous result ("" at first),
     * remaining -1 when the total is unknown.
     */
    static native String step(
        String policy, String state, long nowMs, long received, long remaining);
}
