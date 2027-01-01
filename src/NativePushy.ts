import { type TurboModule, TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  getConstants: () => {
    downloadRootDir: string;
    packageVersion: string;
    currentVersion: string;
    isFirstTime: boolean;
    rolledBackVersion: string;
    /**
     * JSON object {"<hash>": detail} of the downloaded versions this binary
     * cannot run (cpp/patch_core/bytecode_check.h); the detail is non-empty
     * until markRefusedReported. '' when there are none, absent on older
     * native modules.
     */
    refusedVersions?: string;
    buildTime: string;
    uuid: string;
    isUsingBundleUrl: boolean;
    currentVersionInfo: string;
    supportedDiffVersion: number;
    /**
     * SHA-256 of the running hot-update bundle as recorded by the install
     * (cpp/patch_core/install_record.h); '' for the embedded bundle, legacy
     * installs, or older native modules.
     */
    currentBundleSha256?: string;
    /**
     * Version of the slowSwitch download option (scripts/contract.ts
     * slowSwitch): >= 1 when the native downloaders can give up a slow
     * mirror with DOWNLOAD_SLOW. Absent on older native modules, which know
     * neither the option nor a way to cancel a download.
     */
    supportedSlowSwitchVersion?: number;
  };
  setLocalHashInfo(hash: string, info: string): Promise<void>;
  getLocalHashInfo(hash: string): Promise<string>;
  setUuid(uuid: string): Promise<void>;
  /**
   * Persist the config subset the native cold-start update check consumes
   * (appKey, endpoints, afterDownload policy; NATIVE_CHECKUPDATE_DESIGN
   * §10.1). Stored as a raw JSON string, parsed natively on read. JS is the
   * default config source. Native hosts may also call configure(); select
   * nativeConfigSource: 'native' in JS to leave host configuration untouched.
   * A native side without persisted config skips its check.
   */
  syncNativeConfig(config: string): Promise<void>;
  /**
   * Raw response cached by the native cold-start check, including the request
   * and config fingerprints that scope reuse (§10.3). Resolves to
   * an empty string when absent; never rejects.
   */
  getNativeCheckCache(): Promise<string>;
  /**
   * JS obtained a valid check response in this process for `config` (the
   * same JSON syncNativeConfig persists). The delayed cold-start round skips
   * its own request when its persisted config matches; a crash-rescue round
   * is unaffected (§10.3). Older native modules lack this method.
   */
  markJsCheckCompleted(config: string): Promise<void>;
  /**
   * JS is about to report this refusedVersions entry: later launches hand it
   * out without its detail. Settles once that is persisted. Comes with the
   * refusedVersions constant.
   */
  markRefusedReported(hash: string): Promise<void>;
  reloadUpdate(options: { hash: string }): Promise<void>;
  restartApp(): Promise<void>;
  setNeedUpdate(options: { hash: string }): Promise<void>;
  markSuccess(): Promise<void>;
  /**
   * sha256 of the JS bundle embedded in the binary (the pdiff source), lazily
   * computed and cached natively. Resolves to an empty string when unknown
   * (debug build, no embedded bundle, hash failure) — never rejects.
   */
  getBundleHash(): Promise<string>;
  resetToPackagedBundle(): Promise<void>;
  downloadPatchFromPpk(options: {
    updateUrl: string;
    hash: string;
    originHash: string;
    /**
     * The policy (JSON text) under which this download may be given up as
     * too slow and reject with DOWNLOAD_SLOW. Absent: never. Only passed
     * when supportedSlowSwitchVersion says the native side knows it.
     */
    slowSwitch?: string;
  }): Promise<void>;
  downloadPatchFromPackage(options: {
    updateUrl: string;
    hash: string;
    slowSwitch?: string;
  }): Promise<void>;
  downloadFullUpdate(options: {
    updateUrl: string;
    hash: string;
    slowSwitch?: string;
  }): Promise<void>;
  /**
   * The transfers this process made for one version, oldest first, as a JSON
   * array of {url, bytes, durationMs, firstByteMs?, ok, slow}; reading
   * removes them. Never rejects. Older native modules lack this method.
   */
  getDownloadStats(hash: string): Promise<string>;
  downloadAndInstallApk(options: {
    url: string;
    target: string;
    hash: string;
  }): Promise<void>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.get<Spec>('Pushy') as Spec | null;
