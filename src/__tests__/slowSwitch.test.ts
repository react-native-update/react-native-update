import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createClient,
  createJsonResponse,
  flush,
  mockCore,
  mockI18n,
  mockPlatform,
  restoreDevAfterEach,
} from './helpers';
import { evalHarmonyModule, source, stripComments } from './nativeSources';
import { baseReactNative } from './setup';

// Slow-mirror switching on the JS side: the same rule as the native round
// (cpp/update_flow_core/round_engine.cpp), and every pairing of this bundle
// with an older or newer native module.

restoreDevAfterEach();
const realSetTimeout = globalThis.setTimeout;
const realFetch = globalThis.fetch;
beforeEach(() => {
  // No real backoff between retry attempts.
  globalThis.setTimeout = ((fn: () => void) =>
    realSetTimeout(fn, 0)) as unknown as typeof setTimeout;
});
afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.fetch = realFetch;
});

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const C = 'https://c.example.com';
const update = (overrides: Record<string, unknown> = {}) => ({
  update: true as const,
  hash: 'new-hash',
  name: 'v2',
  diff: 'd',
  full: 'f',
  paths: [A, B],
  ...overrides,
});

const slow = Object.assign(new Error('mirror too slow'), {
  code: 'DOWNLOAD_SLOW',
});
const failed = Object.assign(new Error('offline'), { code: 'DOWNLOAD_FAILED' });
const unapplied = Object.assign(new Error('bad patch'), {
  code: 'PATCH_FAILED',
});

type Outcome = Error | undefined;

/**
 * A client over a native module whose downloads answer `outcomes` in order
 * (then succeed). `calls` lists each download as [strategy, url, slowSwitch].
 */
const setup = async (
  outcomes: Outcome[],
  {
    native = 1,
    head = (url: string) => ({ status: 200, url }),
    stats,
    options = {},
  }: {
    native?: number;
    /** How a mirror answers its HEAD probe. */
    head?: (url: string) => { status: number; url: string };
    stats?: unknown;
    options?: Record<string, unknown>;
  } = {}
) => {
  (globalThis as any).__DEV__ = false;
  const calls: [string, string, string | undefined][] = [];
  const optionKeys: string[][] = [];
  const download = (strategy: string) =>
    mock((params: { updateUrl: string; slowSwitch?: string }) => {
      calls.push([strategy, params.updateUrl, params.slowSwitch]);
      optionKeys.push(Object.keys(params));
      const outcome = outcomes.shift();
      return outcome ? Promise.reject(outcome) : Promise.resolve();
    });
  const requests: { url: string; method: string; body?: any }[] = [];
  globalThis.fetch = mock(async (url: string, init: any = {}) => {
    requests.push({
      url: String(url),
      method: init.method,
      body: init.body && JSON.parse(init.body),
    });
    return {
      ...createJsonResponse({}),
      ...(init.method === 'HEAD' ? head(String(url)) : { status: 200, url }),
    };
  }) as unknown as typeof fetch;
  mockPlatform({ OS: 'ios', Version: 17 });
  mockI18n();
  mockCore({
    supportedSlowSwitchVersion: native,
    PushyModule: {
      downloadPatchFromPpk: download('diff'),
      downloadPatchFromPackage: download('pdiff'),
      downloadFullUpdate: download('full'),
      ...(stats === undefined
        ? {}
        : { getDownloadStats: mock(async () => stats) }),
    },
  });
  const events: { type: string; data: any }[] = [];
  const { client } = await createClient({
    logger: (event: { type: string; data: any }) => events.push(event),
    ...options,
  });
  return {
    client,
    calls,
    optionKeys,
    events,
    heads: () => requests.filter(({ method }) => method === 'HEAD'),
    reports: () =>
      requests
        .filter(({ url }) => url.includes('/report/'))
        .map(({ body }) => body),
  };
};

describe('a native module that can give up a slow mirror', () => {
  test('probes as before; the last mirror is never given up', async () => {
    const { client, calls, heads } = await setup([failed, undefined]);
    expect(await client.downloadUpdate(update())).toBe('new-hash');
    expect(heads().map(({ url }) => url)).toEqual([`${A}/d`]);
    expect(calls).toEqual([
      ['diff', `${A}/d`, '{}'],
      ['diff', `${B}/d`, undefined],
    ]);
  });

  test('DOWNLOAD_SLOW moves on to the next mirror, once', async () => {
    const { client, calls, events } = await setup([slow, undefined]);
    expect(await client.downloadUpdate(update({ paths: [A, B, C] }))).toBe(
      'new-hash'
    );
    expect(calls).toEqual([
      ['diff', `${A}/d`, '{}'],
      ['diff', `${B}/d`, undefined],
    ]);
    await flush();
    // A switch is not a failure: no fallback event, no error attached.
    expect(events.map(({ type }) => type)).toEqual([
      'downloading',
      'downloadSuccess',
    ]);
    expect(events[1].data.error).toBeUndefined();
  });

  test('when the other mirrors fail outright the slow one gets its turn back', async () => {
    const { client, calls } = await setup([slow, failed, undefined]);
    await client.downloadUpdate(update());
    expect(calls).toEqual([
      ['diff', `${A}/d`, '{}'],
      ['diff', `${B}/d`, undefined],
      ['diff', `${A}/d`, undefined],
    ]);
  });

  test('one switch covers later strategies and retries, which start elsewhere', async () => {
    const { client, calls } = await setup([
      slow,
      unapplied,
      failed,
      failed,
      undefined,
    ]);
    await client.downloadUpdate(update());
    expect(calls).toEqual([
      ['diff', `${A}/d`, '{}'],
      ['diff', `${B}/d`, undefined],
      ['full', `${B}/f`, undefined],
      ['full', `${A}/f`, undefined],
      // The retry: diff is exhausted; B failed first, so A leads the ranking
      // and still goes last for having been slow.
      ['full', `${B}/f`, undefined],
    ]);
  });

  test('a failure before any switch leaves the next strategy allowed to give up', async () => {
    const { client, calls } = await setup([unapplied, slow, undefined]);
    await client.downloadUpdate(update());
    expect(calls).toEqual([
      ['diff', `${A}/d`, '{}'],
      ['full', `${A}/f`, '{}'],
      ['full', `${B}/f`, undefined],
    ]);
  });

  test.each([
    ['a single mirror', { paths: [A] }],
    ['the same mirror twice', { paths: [A, A] }],
  ])('%s: never allowed to give up', async (_name, overrides) => {
    const { client, calls, optionKeys } = await setup([undefined]);
    await client.downloadUpdate(update(overrides));
    expect(calls).toEqual([['diff', `${A}/d`, undefined]]);
    expect(optionKeys[0]).not.toContain('slowSwitch');
  });

  // The probe hands over the URL it was redirected to; the configured one
  // still follows in the list.
  const node = (url: string) => url.replace('https://', 'https://node7.');

  test('a single redirecting mirror is no alternative to itself', async () => {
    const { client, calls, optionKeys } = await setup([failed, undefined], {
      head: (url) => ({ status: 200, url: node(url) }),
    });
    await client.downloadUpdate(update({ paths: [A] }));
    expect(calls).toEqual([
      ['diff', node(`${A}/d`), undefined],
      ['diff', `${A}/d`, undefined],
    ]);
    expect(optionKeys.flat()).not.toContain('slowSwitch');
  });

  test('a redirecting mirror given up goes last under both its URLs, in later strategies too', async () => {
    const { client, calls } = await setup(
      [slow, failed, failed, unapplied, failed, failed, undefined],
      {
        head: (url) =>
          url.startsWith(A)
            ? { status: 503, url }
            : { status: 200, url: node(url) },
      }
    );
    await client.downloadUpdate(update());
    expect(calls).toEqual([
      ['diff', node(`${B}/d`), '{}'],
      ['diff', `${A}/d`, undefined],
      ['diff', node(`${B}/d`), undefined],
      ['diff', `${B}/d`, undefined],
      ['full', `${A}/f`, undefined],
      ['full', node(`${B}/f`), undefined],
      ['full', `${B}/f`, undefined],
    ]);
  });

  test('the last mirror may be given up only while another one follows it', async () => {
    // B redirects and leads, A fails: what follows is B again.
    const { client, calls } = await setup([failed, failed, undefined], {
      head: (url) =>
        url.startsWith(A)
          ? { status: 503, url }
          : { status: 200, url: node(url) },
    });
    await client.downloadUpdate(update());
    expect(calls).toEqual([
      ['diff', node(`${B}/d`), '{}'],
      ['diff', `${A}/d`, '{}'],
      ['diff', `${B}/d`, undefined],
    ]);
  });

  test("the server's thresholds are passed through", async () => {
    const slowSwitch = { enabled: true, firstByteMs: 2500, minKbps: 700 };
    const { client, calls } = await setup([undefined]);
    await client.downloadUpdate(update({ slowSwitch }));
    expect(JSON.parse(String(calls[0][2]))).toEqual(slowSwitch);
  });
});

describe('a native module with switching turned off by the server', () => {
  const off = { slowSwitch: { enabled: false } };

  test('probes as before and never passes the option', async () => {
    const { client, calls, optionKeys, heads } = await setup([undefined]);
    await client.downloadUpdate(update(off));
    expect(heads().map(({ url }) => url)).toEqual([`${A}/d`]);
    expect(calls).toEqual([['diff', `${A}/d`, undefined]]);
    expect(optionKeys.flat()).not.toContain('slowSwitch');
  });

  test('a first mirror that fails its probe goes behind the next one', async () => {
    const { client, calls } = await setup([failed, undefined], {
      head: (url) => ({ status: url.startsWith(A) ? 503 : 200, url }),
    });
    await client.downloadUpdate(update(off));
    expect(calls).toEqual([
      ['diff', `${B}/d`, undefined],
      ['diff', `${A}/d`, undefined],
    ]);
  });

  test('speeds are still reported, a redirected mirror under its own host', async () => {
    const node = 'https://node7.cdn.example.net/d';
    const { client, calls, reports } = await setup([undefined], {
      head: (url) => ({ status: 200, url: url.startsWith(A) ? node : url }),
      stats: JSON.stringify([
        { url: node, bytes: 5, durationMs: 9, firstByteMs: 3, ok: true },
      ]),
    });
    await client.downloadUpdate(
      update({ slowSwitch: { enabled: false, report: true } })
    );
    await flush();
    expect(calls).toEqual([['diff', node, undefined]]);
    const [speed] = reports().filter(({ type }) => type === 'download_speed');
    expect(speed.legs.map(({ host }: any) => host)).toEqual(['a.example.com']);
    expect(JSON.stringify(speed)).not.toContain('node7');
  });
});

describe('an older native module', () => {
  test('keeps the HEAD probe and failure fallback, and never sees the option', async () => {
    const { client, calls, optionKeys, heads } = await setup(
      [failed, undefined],
      { native: 0, stats: '[]' }
    );
    await client.downloadUpdate(
      update({ slowSwitch: { enabled: true, report: true } })
    );
    expect(heads().length).toBeGreaterThan(0);
    expect(calls).toEqual([
      ['diff', `${A}/d`, undefined],
      ['diff', `${B}/d`, undefined],
    ]);
    expect(optionKeys.flat()).not.toContain('slowSwitch');
  });
});

describe("the server's wait between probes", () => {
  // The first mirror answers its probe after `answerMs` on a clock that only
  // advances with the timers, so no test really waits.
  const run = async (
    slowSwitch: unknown,
    answerMs: number,
    {
      native = 1,
      status = 200,
      outcomes = [undefined],
    }: { native?: number; status?: number; outcomes?: Outcome[] } = {}
  ) => {
    const { client, calls } = await setup(outcomes, {
      native,
      head: (url) => ({ status: url.startsWith(A) ? status : 200, url }),
    });
    const probes: [string, number][] = [];
    const respond = globalThis.fetch;
    let now = 0;
    let timers: { at: number; run: () => void }[] = [];
    const at = (ms: number, run: () => void) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return timer;
    };
    const { clearTimeout } = globalThis;
    globalThis.setTimeout = ((run: () => void, ms = 0) =>
      at(ms, run)) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((timer: unknown) => {
      timers = timers.filter((other) => other !== timer);
    }) as typeof clearTimeout;
    globalThis.fetch = ((url: string, init: any = {}) => {
      if (init.method !== 'HEAD') {
        return respond(url, init);
      }
      probes.push([url, now]);
      return new Promise((resolve) =>
        at(url.startsWith(A) ? answerMs : 1, () => resolve(respond(url, init)))
      );
    }) as unknown as typeof fetch;
    try {
      let done = false;
      const download = client
        .downloadUpdate(update({ slowSwitch }))
        .finally(() => {
          done = true;
        });
      while (!done) {
        await new Promise((resolve) => realSetTimeout(resolve, 0));
        const next = timers.sort((a, b) => a.at - b.at).shift();
        if (next) {
          now = next.at;
          next.run();
        }
      }
      await download;
    } finally {
      globalThis.clearTimeout = clearTimeout;
    }
    return { calls, probes };
  };
  const firstDownload = async (...args: Parameters<typeof run>) => {
    const { calls, probes } = await run(...args);
    return { url: calls[0][1], probed: probes.length };
  };
  const first = { url: `${A}/d`, probed: 1 };
  const second = { url: `${B}/d`, probed: 2 };
  const patient = { enabled: true, probeDelayMs: 4000 };

  test('without one the next mirror is probed after a second', async () => {
    expect(await firstDownload({ enabled: true }, 900)).toEqual(first);
    expect(await firstDownload({ enabled: true }, 3000)).toEqual(second);
    expect(await firstDownload(undefined, 3000)).toEqual(second);
  });

  test('a first mirror that answers within it is used, on older native modules too', async () => {
    expect(await firstDownload(patient, 3000)).toEqual(first);
    expect(await firstDownload(patient, 3000, { native: 0 })).toEqual(first);
    expect(await firstDownload(patient, 4500)).toEqual(second);
  });

  test('an unusable one, or switching turned off, leaves the default', async () => {
    for (const probeDelayMs of [0, -1, '4000', null, Number.NaN]) {
      expect(
        await firstDownload({ enabled: true, probeDelayMs }, 3000)
      ).toEqual(second);
    }
    expect(await firstDownload({ ...patient, enabled: false }, 3000)).toEqual(
      second
    );
  });

  test('a first mirror that fails its probe is left at once', async () => {
    const { calls, probes } = await run(patient, 20, { status: 503 });
    expect(probes).toEqual([
      [`${A}/d`, 0],
      [`${B}/d`, 20],
    ]);
    expect(calls[0][1]).toBe(`${B}/d`);
  });

  test('it ends once a mirror was given up, which goes last anyway', async () => {
    const { calls, probes } = await run(patient, 3000, {
      outcomes: [slow, unapplied, undefined],
    });
    expect(calls.map(([type, url]) => [type, url])).toEqual([
      ['diff', `${A}/d`],
      ['diff', `${B}/d`],
      ['full', `${B}/f`],
    ]);
    const [, full, next] = probes;
    expect([full[0], next[0]]).toEqual([`${A}/f`, `${B}/f`]);
    expect(next[1] - full[1]).toBe(1000);
  });
});

describe('the supportedSlowSwitchVersion constant', () => {
  const constants = {
    currentVersionInfo: '{}',
    downloadRootDir: '/tmp',
    packageVersion: '1.0.0',
    currentVersion: '',
    rolledBackVersion: '',
    buildTime: '1',
    uuid: 'u',
  };
  const methods = {
    setLocalHashInfo: () => {},
    setUuid: () => {},
    getLocalHashInfo: async () => '{}',
  };
  let fresh = 0;
  const load = async (
    module: Record<string, unknown>,
    { turbo = false, OS = 'ios' } = {}
  ) => {
    mockI18n();
    const pushy = turbo
      ? { ...methods, getConstants: () => ({ ...constants, ...module }) }
      : { ...methods, ...constants, ...module };
    mock.module('react-native', () => ({
      ...baseReactNative(),
      Platform: { OS, Version: 1 },
      NativeModules: { Pushy: pushy },
      TurboModuleRegistry: { get: () => pushy },
    }));
    // The spec module caches the turbo module it found at load.
    mock.module('../NativePushy', () => ({ default: turbo ? pushy : null }));
    const globals = globalThis as { __turboModuleProxy?: unknown };
    const proxy = globals.__turboModuleProxy;
    globals.__turboModuleProxy = turbo ? () => pushy : undefined;
    try {
      const core = await import(`../core?slow-switch-${fresh++}`);
      return core.supportedSlowSwitchVersion;
    } finally {
      globals.__turboModuleProxy = proxy;
    }
  };

  test.each([
    ['old bridge', false],
    ['TurboModule', true],
  ])('%s: the native value, 0 when it is missing', async (_name, turbo) => {
    expect(await load({ supportedSlowSwitchVersion: 1 }, { turbo })).toBe(1);
    expect(await load({}, { turbo })).toBe(0);
    // Not a number: nothing to rely on.
    expect(
      await load({ supportedSlowSwitchVersion: () => {} }, { turbo })
    ).toBe(0);
  });

  test('web: 0, although every property of the empty module is a function', async () => {
    expect(await load({}, { OS: 'web' })).toBe(0);
  });
});

describe('download speed report', () => {
  const stats = JSON.stringify([
    {
      url: `${A}/secret/path?token=1`,
      bytes: 1000,
      durationMs: 10500,
      firstByteMs: 80,
      ok: false,
      slow: true,
    },
    { url: `${B}/d`, bytes: 9000, durationMs: 900, firstByteMs: 60, ok: true },
    { url: `${B}/d`, bytes: 0, durationMs: 40, ok: true },
    { nonsense: true },
    null,
  ]);
  const speed = (reports: any[]) =>
    reports.filter(({ type }) => type === 'download_speed');

  test('sent once per update, by host, without the device id', async () => {
    const { client, reports } = await setup([slow, undefined], { stats });
    await client.downloadUpdate(update({ slowSwitch: { report: true } }));
    await flush();
    expect(speed(reports())).toEqual([
      {
        type: 'download_speed',
        hash: 'new-hash',
        packageVersion: '1.0.0',
        cInfo: { rnu: '10.0.0', rn: '0.73.0', os: 'ios' },
        legs: [
          {
            host: 'a.example.com',
            bytes: 1000,
            durationMs: 10500,
            firstByteMs: 80,
            ok: false,
            slow: true,
          },
          {
            host: 'b.example.com',
            bytes: 9000,
            durationMs: 900,
            firstByteMs: 60,
            ok: true,
            slow: false,
          },
        ],
      },
    ]);
    // The lifecycle events are what they were.
    expect(
      reports()
        .map(({ type }) => type)
        .filter((type) => type !== 'download_speed')
    ).toEqual(['download_success']);
  });

  test('sent for a failed update and with switching off, too', async () => {
    const { client, reports } = await setup([failed, failed, failed, failed], {
      stats,
      options: { maxRetries: 0 },
    });
    await expect(
      client.downloadUpdate(
        update({ slowSwitch: { enabled: false, report: true } })
      )
    ).rejects.toThrow();
    await flush();
    expect(speed(reports())).toHaveLength(1);
  });

  test.each([
    ['the server did not ask', {}, { stats }],
    [
      'telemetry is disabled',
      { slowSwitch: { report: true } },
      { stats, options: { disableTelemetry: true } },
    ],
    ['the method is missing', { slowSwitch: { report: true } }, {}],
    ['nothing was measured', { slowSwitch: { report: true } }, { stats: '[]' }],
    ['the text is broken', { slowSwitch: { report: true } }, { stats: '{' }],
  ])('not sent when %s', async (_name, overrides, options) => {
    const { client, reports } = await setup([undefined], options);
    expect(await client.downloadUpdate(update(overrides))).toBe('new-hash');
    await flush();
    expect(speed(reports())).toEqual([]);
  });
});

describe('the native check cache', () => {
  test('a cached response with slowSwitch is reused as it is', async () => {
    (globalThis as any).__DEV__ = false;
    const response = update({ slowSwitch: { enabled: false } });
    let config = '';
    let request = '';
    mockPlatform({ OS: 'ios', Version: 17 });
    mockI18n();
    const PushyModule = {
      syncNativeConfig: mock(async (value: string) => {
        config = value;
      }),
      getNativeCheckCache: mock(async () =>
        JSON.stringify({
          ts: Math.floor(Date.now() / 1000),
          body: JSON.stringify(response),
          request,
          config,
        })
      ),
    };
    mockCore({ PushyModule, supportedSlowSwitchVersion: 1 });
    const { client } = await createClient();
    // What this bundle asks: the capability must not appear in the request,
    // or no native round (which knows nothing of it) could match.
    const fetchMock = mock(async (_url: string, init: any) => {
      request = init.body;
      return createJsonResponse({ upToDate: true });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await client.checkUpdate();
    expect(request).not.toContain('slow');
    expect(config).not.toContain('slow');
    const asked = fetchMock.mock.calls.length;

    mockCore({ PushyModule, supportedSlowSwitchVersion: 1 });
    const { client: next } = await createClient();
    expect(await next.checkUpdate()).toEqual(response);
    expect(fetchMock.mock.calls.length).toBe(asked);
  });
});

describe('harmony TransferMonitor', () => {
  const load = (step: (...args: any[]) => string) => {
    const timers = new Map<number, () => void>();
    let now = 0;
    let nextTimer = 1;
    const module = evalHarmonyModule(
      'SlowTransfer.ts',
      '({ TransferMonitor, recordTransfer, takeTransfers })',
      {
        NativePatchCore: { slowTransferStep: step },
        monotonicNowMs: () => now,
        logger: { warn() {} },
        getErrorMessage: String,
        setInterval: (fn: () => void) => {
          timers.set(nextTimer, fn);
          return nextTimer++;
        },
        clearInterval: (timer: number) => timers.delete(timer),
      }
    ) as any;
    return {
      ...module,
      timers,
      advance: (ms: number) => {
        now += ms;
        for (const tick of [...timers.values()]) {
          tick();
        }
      },
    };
  };

  test('asks the core on a timer without any data and gives up once', () => {
    const seen: any[][] = [];
    const { TransferMonitor, advance, timers } = load((...args) => {
      seen.push(args);
      return JSON.stringify({ slow: args[2] > 4000 });
    });
    const onSlow = mock(() => {});
    const monitor = new TransferMonitor('{}', onSlow);
    for (let i = 0; i < 12; i++) {
      advance(500);
    }
    expect(onSlow).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);
    expect(seen[0].slice(1)).toEqual(['', 0, 0, 0, -1]);
    expect(monitor.finish('u', false)).toEqual({
      url: 'u',
      bytes: 0,
      durationMs: 6000,
      ok: false,
      slow: true,
    });
  });

  test('without a policy it only measures; a throwing core stops the watch', () => {
    const step = mock(() => {
      throw new Error('no such function');
    });
    const { TransferMonitor, advance, timers } = load(step);
    const onSlow = mock(() => {});
    const silent = new TransferMonitor('', onSlow);
    advance(100);
    silent.addReceived(10);
    advance(900);
    silent.addReceived(5);
    expect(step).not.toHaveBeenCalled();
    expect(silent.finish('u', true)).toEqual({
      url: 'u',
      bytes: 15,
      durationMs: 1000,
      firstByteMs: 100,
      ok: true,
      slow: false,
    });
    new TransferMonitor('{}', onSlow);
    advance(500);
    expect(timers.size).toBe(0);
    expect(onSlow).not.toHaveBeenCalled();
  });

  test('transfers are taken once, per version, the oldest dropped first', () => {
    const { recordTransfer, takeTransfers } = load(() => '{}');
    recordTransfer('other', { url: 'x' });
    for (let i = 0; i < 20; i++) {
      recordTransfer('h', { url: String(i) });
    }
    const taken = JSON.parse(takeTransfers('h'));
    expect(taken).toHaveLength(16);
    expect(taken[15].url).toBe('19');
    expect(takeTransfers('h')).toBe('[]');
    expect(takeTransfers('other')).toBe('[]');
  });
});

test('android drops the held partial only once the version is in place', () => {
  const code = stripComments(
    source(
      'android/src/main/java/cn/reactnative/modules/update/DownloadTask.java'
    )
  );
  // Before that, a death mid-install would lose what the slow mirror delivered.
  expect(
    code.match(
      /do\w*Patch\w*\(\);\s*promoteStaging\(\);\s*deleteHeldPartial\(/g
    )
  ).toHaveLength(3);
  expect(code.match(/(?<!void )deleteHeldPartial\(params/g)).toHaveLength(3);
});
