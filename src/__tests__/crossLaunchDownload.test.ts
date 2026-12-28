import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createClient,
  createJsonResponse,
  mockCore,
  mockI18n,
  mockPlatform,
} from './helpers';

// Updates through JS that take several launches, each killed mid-download: a
// fresh client per launch over one modelled native downloader and disk. The
// model keeps the sidecar as cpp/patch_core/resume_plan.h does; the same
// scenarios run against that code in
// cpp/update_flow_core/tests/cross_launch_test.cpp.

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const MB = 1e6;

interface Mirror {
  /** 0: accepts the request, never sends a byte. */
  kbps: number;
  /** false: answers a range with the whole file. */
  ranges?: boolean;
}

interface Scenario {
  name: string;
  a: Mirror;
  b: Mirror;
  total: number;
  sessionMs: number;
  /** On disk from A before the first launch, with a sidecar of an old SDK. */
  seed?: number;
  off?: boolean;
  /** Mirrors tried, launches separated by |. */
  path: string;
  maxWasted: number;
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  (globalThis as any).__DEV__ = false;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const run = async (s: Scenario) => {
  const disk = { sidecar: undefined as any, size: 0 };
  if (s.seed) {
    disk.sidecar = { url: `${A}/f` };
    disk.size = s.seed;
  }
  let wasted = 0;
  let switches = 0;
  let now = 0;
  let trace = '';
  let killed: () => void = () => {};

  const download = async (options: {
    updateUrl: string;
    slowSwitch?: string;
  }) => {
    const { updateUrl: url } = options;
    const mirror = url.startsWith(A) ? s.a : s.b;
    trace += url.startsWith(A) ? 'A' : 'B';
    const drop = () => {
      wasted += disk.size;
      disk.size = 0;
    };
    const slow = disk.sidecar?.slow;
    const mayGiveUp = !!options.slowSwitch && !slow;
    let base = disk.sidecar?.url === url ? disk.size : 0;
    const ranged = base > 0;
    if (!ranged) {
      drop();
      disk.sidecar = slow ? { url: '', slow, avoid: url } : undefined;
    }
    if (mirror.kbps) {
      const whole = ranged && mirror.ranges === false;
      if (whole) {
        drop();
        base = 0;
      }
      disk.sidecar = {
        url,
        ...(slow ? { slow, ...(whole ? { avoid: url } : {}) } : {}),
      };
    }
    const giveUpAfter = mirror.kbps ? 10500 : 4500;
    const tenSeconds = (mirror.kbps / 8) * giveUpAfter;
    const left = s.total - base - tenSeconds;
    const slowHere =
      (base + tenSeconds) * 2 < s.total &&
      (!mirror.kbps ||
        (mirror.kbps < 1000 &&
          (left * 8) / mirror.kbps > (s.total * 8) / 1000 + 15000));
    const outcomes: [number, string][] = [
      mirror.kbps
        ? [((s.total - base) * 8) / mirror.kbps, 'done']
        : [30000, 'DOWNLOAD_FAILED'],
      ...(mayGiveUp && slowHere
        ? [[giveUpAfter, 'DOWNLOAD_SLOW'] as [number, string]]
        : []),
      [s.sessionMs - now, 'killed'],
    ];
    const [ms, outcome] = outcomes.sort((x, y) => x[0] - y[0])[0];
    now += ms;
    disk.size = base + (mirror.kbps / 8) * ms;
    if (outcome === 'done') {
      return;
    }
    if (outcome === 'killed') {
      killed();
      return new Promise<never>(() => {});
    }
    if (outcome === 'DOWNLOAD_SLOW') {
      switches++;
      disk.sidecar = {
        url: disk.sidecar?.url === url ? url : '',
        slow: url,
      };
    }
    throw Object.assign(new Error(outcome), { code: outcome });
  };

  for (let launch = 1; launch <= 20; launch++) {
    now = 0;
    trace += launch > 1 ? '|' : '';
    globalThis.fetch = mock(async (url: string) => ({
      ...createJsonResponse({}),
      status: 200,
      url,
    })) as unknown as typeof fetch;
    mockPlatform({ OS: 'ios', Version: 17 });
    mockI18n();
    mockCore({
      supportedSlowSwitchVersion: 1,
      PushyModule: {
        downloadFullUpdate: download,
        getPartialDownloads: async () =>
          JSON.stringify({
            full: disk.sidecar && {
              sidecar: JSON.stringify(disk.sidecar),
              size: disk.size,
            },
          }),
      },
    });
    const { client } = await createClient();
    const died = new Promise<undefined>((resolve) => {
      killed = () => resolve(undefined);
    });
    const installed = await Promise.race([
      client.downloadUpdate({
        update: true,
        hash: 'new-hash',
        full: 'f',
        paths: [A, B],
        ...(s.off ? { slowSwitch: { enabled: false } } : {}),
      } as any),
      died,
    ]);
    if (installed) {
      return { path: trace, wasted, switches };
    }
  }
  return { path: `${trace} never installed`, wasted, switches };
};

describe('a JS download over several killed launches', () => {
  const slow = { kbps: 500 };
  const scenarios: Scenario[] = [
    {
      name: 'both slow, killed in B',
      a: slow,
      b: slow,
      total: 10 * MB,
      sessionMs: 60e3,
      path: 'AB|B|B',
      maxWasted: 1 * MB,
    },
    {
      name: 'both slow, killed in A',
      a: slow,
      b: slow,
      total: 2.2 * MB,
      sessionMs: 8e3,
      path: 'A|A|A|A|A',
      maxWasted: 0,
    },
    {
      name: 'both slow, B without ranges',
      a: slow,
      b: { kbps: 500, ranges: false },
      total: 10 * MB,
      sessionMs: 60e3,
      path: 'AB|B|A|A|A',
      maxWasted: 8 * MB,
    },
    {
      name: 'only A slow',
      a: { kbps: 300 },
      b: { kbps: 8000 },
      total: 10 * MB,
      sessionMs: 60e3,
      path: 'AB',
      maxWasted: 1 * MB,
    },
    {
      name: 'most of it here',
      a: { kbps: 800 },
      b: { kbps: 8000 },
      total: 30 * MB,
      sessionMs: 60e3,
      seed: 25 * MB,
      path: 'A',
      maxWasted: 0,
    },
    {
      name: 'A silent, short launches',
      a: { kbps: 0 },
      b: { kbps: 1000 },
      total: 5 * MB,
      sessionMs: 20e3,
      path: 'AB|B|B',
      maxWasted: 0,
    },
    {
      name: 'B silent, short launches',
      a: slow,
      b: { kbps: 0 },
      total: 4 * MB,
      sessionMs: 25e3,
      path: 'AB|A|A|A',
      maxWasted: 1 * MB,
    },
    {
      name: 'switching off',
      a: slow,
      b: slow,
      total: 10 * MB,
      sessionMs: 60e3,
      off: true,
      path: 'A|A|A',
      maxWasted: 0,
    },
  ];
  for (const scenario of scenarios) {
    test(scenario.name, async () => {
      const { path, wasted, switches } = await run(scenario);
      expect(path).toBe(scenario.path);
      expect(wasted).toBeLessThanOrEqual(scenario.maxWasted);
      expect(switches).toBeLessThanOrEqual(1);
    });
  }
});
