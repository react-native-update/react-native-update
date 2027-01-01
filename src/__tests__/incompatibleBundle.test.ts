import { describe, expect, mock, test } from 'bun:test';
import {
  createClient,
  createJsonResponse,
  flush,
  mockCore,
  mockI18n,
  mockPlatform,
  restoreDevAfterEach,
} from './helpers';
import { evalHarmonyModule, harmonyStoreSchema } from './nativeSources';
import { baseReactNative } from './setup';

// A downloaded version whose Hermes bytecode this binary cannot run
// (cpp/patch_core/bytecode_check.h) is refused by the native side: no update,
// reported once, neither a failed patch nor a rollback.

restoreDevAfterEach();

const setup = ({
  refusedVersions = new Set<string>(),
  unreportedRefusals = [] as [string, string][],
  PushyModule = {},
} = {}) => {
  (globalThis as any).__DEV__ = false;
  mockPlatform({ OS: 'android', Version: 30 });
  mockCore({ PushyModule, refusedVersions, unreportedRefusals });
  mockI18n();
  const reports: Record<string, unknown>[] = [];
  const fetch = mock(
    async (url: string, init?: { body: string }): Promise<any> => {
      if (String(url).includes('/report/')) {
        reports.push(JSON.parse(init!.body));
        // An older server does not know the type.
        return { ok: false, status: 400, text: async () => 'bad type' };
      }
      return createJsonResponse({
        update: true,
        hash: 'refused',
        full: 'refused.ppk',
        paths: ['cdn.example.com'],
      });
    }
  );
  (globalThis as any).fetch = fetch;
  return { reports, refusedVersions };
};

describe('incompatible bundle', () => {
  test('a refused version is no update and is not downloaded', async () => {
    const downloadFullUpdate = mock(async () => {});
    setup({
      refusedVersions: new Set(['refused']),
      PushyModule: { downloadFullUpdate },
    });
    const { client } = await createClient();
    expect(await client.checkUpdate()).toEqual({ upToDate: true });
    // A result the app kept from before the refusal.
    expect(
      await client.downloadUpdate({
        update: true,
        hash: 'refused',
        full: 'refused.ppk',
        paths: ['cdn.example.com'],
      })
    ).toBeUndefined();
    expect(downloadFullUpdate).not.toHaveBeenCalled();
  });

  test('each refusal is reported once, and a 400 is harmless', async () => {
    const markRefusedReported = mock(async (_hash: string) => {});
    const { reports } = setup({
      refusedVersions: new Set(['old', 'refused']),
      unreportedRefusals: [['refused', 'hbc 96 != 99']],
      PushyModule: { markRefusedReported },
    });
    const logger = mock(() => {});
    await createClient({ logger });
    await createClient();
    await flush();
    expect(markRefusedReported.mock.calls).toEqual([['refused']]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      type: 'incompatible_bundle',
      hash: 'refused',
      packageVersion: '1.0.0',
      detail: 'hbc 96 != 99',
    });
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'incompatibleBundle' })
    );
  });

  test('a refusal the native side cannot settle waits for a later launch', async () => {
    const { reports } = setup({
      unreportedRefusals: [['refused', 'hbc 96 != 99']],
      PushyModule: {
        markRefusedReported: async () => {
          throw new Error('disk full');
        },
      },
    });
    await createClient();
    await flush();
    expect(reports).toEqual([]);
  });

  test('a download refused natively is no update, and no failure', async () => {
    const refuse = mock(() =>
      Promise.reject(new Error('[INCOMPATIBLE_BUNDLE] refused before'))
    );
    const { reports, refusedVersions } = setup({
      PushyModule: {
        downloadPatchFromPpk: refuse,
        downloadPatchFromPackage: refuse,
        downloadFullUpdate: refuse,
      },
    });
    const { client } = await createClient({ maxRetries: 3 });
    expect(
      await client.downloadUpdate({
        update: true,
        hash: 'refused',
        diff: 'refused.diff',
        pdiff: 'refused.pdiff',
        full: 'refused.ppk',
        paths: ['cdn.example.com', 'cdn2.example.com'],
      })
    ).toBeUndefined();
    await flush();
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(reports).toEqual([]);
    expect([...refusedVersions]).toEqual(['refused']);
    expect(await client.checkUpdate()).toEqual({ upToDate: true });
  });

  for (const method of ['switchVersion', 'switchVersionLater'] as const) {
    test(`${method} refused: no patch_fail, not offered again`, async () => {
      const reject = mock(() =>
        Promise.reject(
          Object.assign(new Error('failed'), { code: 'INCOMPATIBLE_BUNDLE' })
        )
      );
      const { reports, refusedVersions } = setup({
        PushyModule: { reloadUpdate: reject, setNeedUpdate: reject },
      });
      const { client, sharedState } = await createClient();
      expect(await client.checkUpdate()).toMatchObject({ hash: 'refused' });
      sharedState.downloadedHash = 'refused';
      await expect(client[method]('refused')).rejects.toMatchObject({
        code: 'INCOMPATIBLE_BUNDLE',
      });
      await flush();
      expect(reports).toEqual([]);
      expect([...refusedVersions]).toEqual(['refused']);
      expect(sharedState.downloadedHash).toBeUndefined();
      expect(await client.checkUpdate()).toEqual({ upToDate: true });
    });
  }

  test('core reads the constant; absent or malformed reads as none', async () => {
    const load = async (refusedVersions: unknown, key: string) => {
      const base = baseReactNative();
      mock.module('react-native', () => ({
        ...base,
        NativeModules: {
          Pushy: { ...base.NativeModules.Pushy, refusedVersions },
        },
      }));
      const core = await import(`../core?refused-${key}`);
      return [[...core.refusedVersions], core.unreportedRefusals];
    };
    expect(await load('{"a":"","b":"hbc 96 != 99"}', 'some')).toEqual([
      ['a', 'b'],
      [['b', 'hbc 96 != 99']],
    ]);
    expect(await load(undefined, 'absent')).toEqual([[], []]);
    expect(await load('', 'empty')).toEqual([[], []]);
    expect(await load('{', 'malformed')).toEqual([[], []]);
  });
});

// The Harmony wiring, through the actual UpdateContext. The core is a stand-in
// (its own tests pin it): a "bundle" is its bytecode version, 0 when unknown.
const harmony = (
  state: Record<string, unknown>,
  bundles: Record<string, number>,
  embedded: number | Error,
  { modifiedTime = 7, failing = '' } = {}
) => {
  const values = new Map<string, unknown>([['uuid', 'u']]);
  const removed: string[] = [];
  const verifyInstall = mock(async () => {});
  let stored: Record<string, any> = {
    firstTime: false,
    firstTimeOk: true,
    ...state,
  };
  const readEmbedded = mock((_m: unknown, _n: string, job: any) => {
    if (embedded instanceof Error) {
      throw embedded;
    }
    return job({ fd: 1, offset: 0, length: 100 });
  });
  const scheduled: string[] = [];
  const fetched: string[] = [];
  const schema = harmonyStoreSchema();
  const resolveLaunch = mock((s: typeof stored) => {
    const brokenFirstLoad = !s.firstTime && !s.firstTimeOk;
    const next: typeof stored = brokenFirstLoad
      ? {
          ...s,
          currentVersion: s.lastVersion,
          lastVersion: '',
          firstTimeOk: true,
          rolledBackVersion: s.currentVersion,
        }
      : { ...s, firstTime: false };
    return {
      ...next,
      loadVersion: next.currentVersion,
      didRollback: brokenFirstLoad,
      consumedFirstTime: s.firstTime,
    };
  });
  const context = evalHarmonyModule(
    'UpdateContext.ts',
    `const context = Object.create(UpdateContext.prototype);
     context.preferences = preferences;
     context.rootDir = '/root';
     context.context = { resourceManager: {} };
     context.taskChain = Promise.resolve();
     context.cleanupInFlight = null;
     context.cleanupStarts = 0;
     context.flushBatchDepth = 0;
     context.trace = () => {};
     context.flushStore = async () => {};
     context.getPackageVersion = () => '2.0';
     context.getBundleModifiedTime = () => modifiedTime;
     context.hasDownloadedVersion = () => false;
     context;`,
    {
      ...schema,
      modifiedTime,
      PPK_DELTA_SUFFIX: '.ppk.patch',
      PACKAGE_DELTA_SUFFIX: '.app.patch',
      DownloadTaskParams: class {},
      DownloadTask: class {
        execute = async (params: { hash: string }) => {
          fetched.push(params.hash);
        };
      },
      readState: () => ({ ...stored }),
      writeState: (_store: unknown, next: typeof stored) => {
        stored = { ...next };
      },
      STATE_OP_SWITCH_VERSION: 1,
      STATE_OP_RESOLVE_LAUNCH: 6,
      STATE_OP_DROP_INCOMPATIBLE: 7,
      ERROR_INCOMPATIBLE_BUNDLE: 'INCOMPATIBLE_BUNDLE',
      ERROR_SWITCH_VERSION_FAILED: 'SWITCH_VERSION_FAILED',
      HARMONY_BUNDLE_FILE_NAME: 'bundle.harmony.js',
      preferences: {
        getSync: (key: string, fallback: string) => values.get(key) ?? fallback,
        putSync: (key: string, value: string) => values.set(key, value),
        deleteSync: (key: string) => values.delete(key),
      },
      logger: { error() {}, info() {}, warn() {}, debug() {} },
      getErrorMessage: (error: any) => String(error?.message ?? error),
      createPushyError: (code: string, message: string) =>
        Object.assign(new Error(message), { code }),
      toPushyError: (error: unknown) => error,
      assertSafePathComponent: (hash: string) => hash,
      verifyInstallForActivation: verifyInstall,
      scheduleNativeSync: (_context: unknown, rolledBack: string) =>
        scheduled.push(rolledBack),
      withRawFd: async (...args: [unknown, string, unknown]) =>
        readEmbedded(...args),
      withRawFdSync: readEmbedded,
      fileIo: {
        accessSync: () => true,
        rmdir: async (path: string) => removed.push(path),
      },
      NativePatchCore: {
        bytecodeVersionOfRawFd: () => embedded,
        bytecodeMismatch: (path: string, version: number) => {
          const bundle = bundles[path.split('/')[2]];
          return bundle && version && bundle !== version
            ? `hbc ${bundle} != ${version}`
            : '';
        },
        addRefusedVersion: (text: string, hash: string, detail: string) => {
          if (failing === 'record') {
            throw new Error('no record');
          }
          return JSON.stringify({
            [hash]: detail,
            ...JSON.parse(text || '{}'),
          });
        },
        isRefusedVersion: (text: string, hash: string) =>
          hash in JSON.parse(text || '{}'),
        markRefusedReported: (text: string, hash: string) =>
          JSON.stringify({ ...JSON.parse(text), [hash]: '' }),
        runStateCore: (op: number, s: typeof stored, hash: string) => {
          if (op === 6) {
            return resolveLaunch(s);
          }
          if (op === 1) {
            return {
              ...s,
              currentVersion: hash,
              lastVersion: s.currentVersion,
            };
          }
          expect(op).toBe(7);
          if (failing === 'state') {
            throw new Error('no state');
          }
          const last = s.lastVersion === hash ? '' : s.lastVersion;
          return s.currentVersion === hash
            ? {
                ...s,
                currentVersion: last,
                lastVersion: '',
                firstTime: false,
                firstTimeOk: true,
              }
            : { ...s, lastVersion: last };
        },
      },
    }
  ) as {
    getBundleUrl(): string;
    switchVersion(hash: string): Promise<void>;
    refusedVersions(): string;
    markRefusedReported(hash: string): Promise<void>;
    downloadFullUpdate(url: string, hash: string): Promise<void>;
    downloadPatchFromPackage(url: string, hash: string): Promise<void>;
    downloadPatchFromPpk(
      url: string,
      hash: string,
      origin: string
    ): Promise<void>;
  };
  return {
    context,
    values,
    removed,
    verifyInstall,
    scheduled,
    fetched,
    readEmbedded,
    state: () => stored,
  };
};

describe('incompatible bundle on harmony', () => {
  test('a launch falls back without consuming a first load', async () => {
    const h = harmony(
      { currentVersion: 'bad', lastVersion: 'good', firstTime: true },
      { bad: 96, good: 99 },
      99
    );
    expect(h.context.getBundleUrl()).toBe('/root/good/bundle.harmony.js');
    expect(h.values.has('firstLoadMarked')).toBe(false);
    expect(h.scheduled).toEqual(['']);
    await flush();
    expect(h.removed).toEqual(['/root/bad']);
    expect(h.values.get('bytecodeVersionCache')).toBe('2.0|7|99');
    // Handed out until JS reports it, and the embedded version is cached.
    expect(h.context.refusedVersions()).toBe('{"bad":"hbc 96 != 99"}');
    expect(h.context.refusedVersions()).toBe('{"bad":"hbc 96 != 99"}');
    await h.context.markRefusedReported('bad');
    expect(h.context.refusedVersions()).toBe('{"bad":""}');
    h.context.getBundleUrl();
    expect(h.readEmbedded).toHaveBeenCalledTimes(1);
  });

  test('a switch to it is refused with its own code', async () => {
    const h = harmony({ currentVersion: 'good' }, { bad: 96, good: 99 }, 99);
    h.values.set('hash_bad', '{}');
    await expect(h.context.switchVersion('bad')).rejects.toMatchObject({
      code: 'INCOMPATIBLE_BUNDLE',
    });
    expect(h.state().currentVersion).toBe('good');
    await flush();
    expect(h.removed).toEqual(['/root/bad']);
    expect(h.values.has('hash_bad')).toBe(false);
    // The directory is gone: the record check would reject with another code.
    expect(h.verifyInstall).toHaveBeenCalledTimes(1);
    await expect(h.context.switchVersion('bad')).rejects.toMatchObject({
      code: 'INCOMPATIBLE_BUNDLE',
    });
    expect(h.verifyInstall).toHaveBeenCalledTimes(1);
    await h.context.switchVersion('good');
  });

  test('a refused version is not downloaded, any other is', async () => {
    const h = harmony({}, {}, 99);
    h.values.set('refusedVersions', '{"bad":""}');
    for (const download of [
      () => h.context.downloadFullUpdate('u', 'bad'),
      () => h.context.downloadPatchFromPackage('u', 'bad'),
      () => h.context.downloadPatchFromPpk('u', 'bad', 'good'),
    ]) {
      await expect(download()).rejects.toMatchObject({
        code: 'INCOMPATIBLE_BUNDLE',
      });
    }
    expect(h.fetched).toEqual([]);
    await h.context.downloadFullUpdate('u', 'other');
    // An unreadable record holds nothing back.
    h.values.set('refusedVersions', '{');
    await h.context.downloadFullUpdate('u', 'bad');
    expect(h.fetched).toEqual(['other', 'bad']);
  });

  test('a refusal that cannot be recorded is one all the same', async () => {
    const state = { currentVersion: 'bad', lastVersion: 'good' };
    const bundles = { bad: 96, good: 99 };
    const record = harmony(state, bundles, 99, { failing: 'record' });
    expect(record.context.getBundleUrl()).toBe('/root/good/bundle.harmony.js');
    // Not even out of the state: the packaged bundle, nothing consumed.
    const stuck = harmony({ ...state, firstTime: true }, bundles, 99, {
      failing: 'state',
    });
    expect(stuck.context.getBundleUrl()).toBe('');
    expect(stuck.state()).toMatchObject({ ...state, firstTime: true });
    expect(stuck.scheduled).toEqual(['']);
    await expect(stuck.context.switchVersion('bad')).rejects.toMatchObject({
      code: 'INCOMPATIBLE_BUNDLE',
    });
  });

  test('no binary identity, no cached embedded version', async () => {
    const h = harmony({ currentVersion: 'v' }, { v: 99 }, 99, {
      modifiedTime: 0,
    });
    // What an older binary could have left under that key.
    h.values.set('bytecodeVersionCache', '2.0|0|96');
    expect(h.context.getBundleUrl()).toBe('/root/v/bundle.harmony.js');
    expect(h.values.get('bytecodeVersionCache')).toBe('2.0|0|96');
  });

  for (const [what, bundle, embedded] of [
    ['an unknown bundle', 0, 99],
    ['an unknown embedded bundle', 96, 0],
    ['an unreadable embedded bundle', 96, new Error('no rawfile')],
  ] as const) {
    test(`${what} behaves as before`, async () => {
      const h = harmony({ currentVersion: 'v' }, { v: bundle }, embedded);
      expect(h.context.getBundleUrl()).toBe('/root/v/bundle.harmony.js');
      await h.context.switchVersion('v');
      expect(h.values.has('refusedVersions')).toBe(false);
      expect(h.values.has('bytecodeVersionCache')).toBe(embedded === 99);
    });
  }
});
