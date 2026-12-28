import { dlopen, suffix } from 'bun:ffi';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_FETCH_TIMEOUT_MS, DOWNLOAD_HEDGE_DELAY_MS } from '../utils';
import {
  createClient,
  createJsonResponse,
  mockCore,
  mockI18n,
  mockPlatform,
} from './helpers';

// Updates through JS that take several launches, each killed mid-download: a
// fresh client per launch over one modelled native downloader and disk. Only
// the IO is modelled: what the downloader decides comes from the C++ rules the
// platforms ship (cpp/patch_core), compiled here. Their native-round
// counterpart is cpp/update_flow_core/tests/cross_launch_test.cpp.

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const MB = 1e6;

interface Mirror {
  /** 0: accepts the request, never sends a byte. */
  kbps: number;
  /** false: answers a range with the whole file. */
  ranges?: boolean;
  /**
   * Redirects a HEAD probe to a URL signed anew each time, as dispatching CDNs
   * do; it serves both.
   */
  signs?: boolean;
  /** How it answers a HEAD probe: not at all, or with an error. */
  head?: 'silent' | 'error';
  /** In this launch every request fails, this many ms after it started. */
  failLaunch?: number;
  failAfter?: number;
}

interface Scenario {
  name: string;
  a: Mirror;
  b: Mirror;
  total: number;
  /** Of launch 1, 2, ...; the last one repeats. */
  sessions: number[];
  /** On disk from A before the first launch, with a sidecar of an old SDK. */
  seed?: number;
  off?: boolean;
  /** Switching is off from this launch on, until this launch. */
  offFrom?: number;
  offUntil?: number;
  /** When the platform gives up a request without an answer. */
  idleTimeoutMs?: number;
  /** A native module from before slow-mirror switching. */
  oldNative?: boolean;
}

interface Expected extends Scenario {
  /** Mirrors tried, launches separated by |. */
  path: string;
  maxWasted: number;
}

const rules = (() => {
  const root = join(import.meta.dir, '../..');
  const core = join(root, 'cpp/patch_core');
  const out = join(root, '.tmp/js-rules');
  mkdirSync(out, { recursive: true });
  const library = join(out, `rules-${process.pid}.${suffix}`);
  execFileSync('c++', [
    ...['-std=c++17', '-O1', '-shared', '-fPIC'],
    join(core, 'tests/rules_ffi.cpp'),
    join(core, 'resume_plan.cpp'),
    join(core, 'slow_transfer.cpp'),
    join(root, 'cpp/update_flow_core/flow_json.cpp'),
    ...['-o', library],
  ]);
  const { symbols } = dlopen(library, {
    planRequest: { args: ['cstring', 'cstring', 'f64'], returns: 'cstring' },
    classifyResponse: {
      args: ['i32', 'f64', 'cstring', 'f64', 'cstring', 'cstring', 'f64'],
      returns: 'cstring',
    },
    sidecar: {
      args: ['cstring', 'cstring', 'f64'],
      returns: 'cstring',
    },
    slowStep: {
      args: ['cstring', 'cstring', 'f64', 'f64', 'f64', 'f64'],
      returns: 'cstring',
    },
  });
  const c = (text: string) => Buffer.from(`${text}\0`);
  return {
    plan: (sidecar: string, url: string, size: number) =>
      JSON.parse(`${symbols.planRequest(c(sidecar), c(url), size)}`),
    classify: (
      status: number,
      offset: number,
      range: string,
      length: number,
      sidecar: string,
      url: string,
      size: number
    ) =>
      JSON.parse(
        `${symbols.classifyResponse(status, offset, c(range), length, c(sidecar), c(url), size)}`
      ),
    sidecar: (url: string, previous: string, total: number) =>
      `${symbols.sidecar(c(url), c(previous), total)}`,
    slowStep: (
      policy: string,
      state: string,
      now: number,
      onDisk: number,
      received: number,
      total: number
    ) =>
      `${symbols.slowStep(c(policy), c(state), now, onDisk, received, total)}`,
  };
})();

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
beforeEach(() => {
  (globalThis as any).__DEV__ = false;
  // The waits between retries.
  globalThis.setTimeout = ((fn: () => void) =>
    realSetTimeout(fn, 0)) as unknown as typeof setTimeout;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});

/** cut: this launch dies that many ms after it started. */
const run = async (s: Scenario, cut?: { launch: number; at: number }) => {
  const disk = { sidecar: '', size: 0, from: '' };
  /** <archive>.held and .held.resume; the latter also records the switch. */
  let held: typeof disk | undefined;
  let switched: { launch: number; at: number } | undefined;
  let signature = 0;
  if (s.seed) {
    disk.sidecar = rules.sidecar(`${A}/f`, '', s.total);
    disk.from = `${A}/f`;
    disk.size = s.seed;
  }
  let wasted = 0;
  let now = 0;
  let launch = 1;
  let trace = '';
  const log: string[] = [];
  let killed: () => void = () => {};

  const drop = () => {
    wasted += disk.size;
    disk.size = 0;
  };
  // DownloadTask.java / RCTPushyDownloader.mm / DownloadTask.ts in short.
  const transfer = (url: string, policy: string): string => {
    const session =
      cut?.launch === launch
        ? cut.at
        : s.sessions[Math.min(launch, s.sessions.length) - 1];
    if (now >= session) {
      return 'killed';
    }
    const isSwitched = !!switched;
    if (
      held?.size &&
      rules.plan(held.sidecar, url, held.size).action !== 'fresh'
    ) {
      drop();
      Object.assign(disk, held);
      held = undefined;
    }
    const mirror = url.startsWith(A) ? s.a : s.b;
    const fails = mirror.failLaunch === launch;
    const plan = rules.plan(disk.sidecar, url, disk.size);
    log.push(`${url} ${plan.action} ${JSON.stringify(plan.headers)} ${policy}`);
    if (plan.action === 'complete') {
      return '';
    }
    let base = plan.action === 'resume' ? plan.offset : 0;
    let total = plan.total ?? -1;
    if (plan.action === 'resume') {
      // Never one mirror's bytes appended to another's.
      expect(disk.from).toBe(url);
    } else {
      drop();
      disk.sidecar = '';
    }
    const watch = isSwitched ? '' : policy;
    const start = now;
    if (fails && !mirror.failAfter) {
      now += 100;
      return 'DOWNLOAD_FAILED';
    }
    if (mirror.kbps) {
      const part = base > 0 && mirror.ranges !== false;
      const decision = rules.classify(
        part ? 206 : 200,
        base,
        part ? `bytes ${base}-${s.total - 1}/${s.total}` : '',
        part ? s.total - base : s.total,
        disk.sidecar,
        url,
        disk.size
      );
      if (!decision.append) {
        drop();
      }
      ({ base, total } = decision);
      disk.sidecar = rules.sidecar(url, disk.sidecar, total);
      disk.from = url;
    }
    let received = 0;
    let state = rules.slowStep(watch, '', now, base, received, total);
    while (now < session) {
      now += 500;
      if (mirror.kbps) {
        received = Math.min(s.total - base, received + mirror.kbps * 62.5);
        disk.size = base + received;
        if (disk.size >= s.total) {
          return '';
        }
      } else if (now - start >= (s.idleTimeoutMs ?? 30000)) {
        return 'DOWNLOAD_FAILED';
      }
      if (fails && now - start >= (mirror.failAfter ?? 0)) {
        return 'DOWNLOAD_FAILED';
      }
      if (watch) {
        state = rules.slowStep(watch, state, now, base, received, total);
      }
      if (watch && JSON.parse(state).slow) {
        // One mirror per archive over all launches, whatever its URL.
        expect(switched).toBeUndefined();
        switched = { launch, at: now };
        held = { ...disk };
        Object.assign(disk, { sidecar: '', size: 0, from: '' });
        return 'DOWNLOAD_SLOW';
      }
    }
    return 'killed';
  };
  const download = async (options: {
    updateUrl: string;
    slowSwitch?: string;
  }) => {
    const { updateUrl: url, slowSwitch = '' } = options;
    trace += url.startsWith(A) ? 'A' : 'B';
    const outcome = transfer(url, slowSwitch);
    log.push(`${outcome} ${disk.sidecar} ${disk.size}`);
    if (outcome === 'killed') {
      killed();
      return new Promise<never>(() => {});
    }
    if (outcome) {
      throw Object.assign(new Error(outcome), { code: outcome });
    }
  };

  for (; launch <= 20; launch++) {
    now = 0;
    trace += launch > 1 ? '|' : '';
    let silent = 0;
    globalThis.fetch = mock(async (url: string, init: RequestInit = {}) => {
      if (init.method !== 'HEAD') {
        return createJsonResponse({});
      }
      const mirror = url.startsWith(A) ? s.a : s.b;
      if (silent && url.startsWith(B)) {
        now += DOWNLOAD_HEDGE_DELAY_MS;
      }
      if (mirror.head === 'silent') {
        if (++silent === 2 || (url.startsWith(B) && s.a.head === 'error')) {
          // Nobody answers: the probe ends with its last timeout.
          now += DEFAULT_FETCH_TIMEOUT_MS;
        }
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        });
      }
      return {
        ...createJsonResponse({}),
        status: mirror.head ? 503 : 200,
        url: mirror.signs ? `${url}?sign=${++signature}` : url,
      };
    }) as unknown as typeof fetch;
    mockPlatform({ OS: 'ios', Version: 17 });
    mockI18n();
    mockCore({
      ...(s.oldNative ? {} : { supportedSlowSwitchVersion: 1 }),
      PushyModule: {
        downloadFullUpdate: download,
      },
    });
    const { client } = await createClient();
    const died = new Promise<undefined>((resolve) => {
      killed = () => resolve(undefined);
    });
    const installed = await Promise.race([
      client
        .downloadUpdate({
          update: true,
          hash: 'new-hash',
          full: 'f',
          paths: [A, B],
          ...(s.off ||
          (launch >= (s.offFrom ?? Infinity) &&
            launch < (s.offUntil ?? Infinity))
            ? { slowSwitch: { enabled: false } }
            : {}),
        } as any)
        // Every attempt failed: the next launch tries again.
        .catch((): undefined => undefined),
      died,
    ]);
    if (installed) {
      return { launch, path: trace, wasted, switched, log };
    }
  }
  return {
    launch: Infinity,
    path: `${trace} never installed`,
    wasted,
    switched,
    log,
  };
};

describe('a JS download over several killed launches', () => {
  const slow = { kbps: 500 };
  const scenarios: Expected[] = [
    {
      name: 'both slow, killed in B',
      a: slow,
      b: slow,
      total: 10 * MB,
      sessions: [60e3],
      path: 'AB|A|A|A',
      maxWasted: 4 * MB,
    },
    {
      name: 'both slow, killed in A',
      a: slow,
      b: slow,
      total: 2.2 * MB,
      sessions: [8e3],
      path: 'A|A|A|A|A',
      maxWasted: 0,
    },
    {
      name: 'both slow, B without ranges',
      a: slow,
      b: { kbps: 500, ranges: false },
      total: 10 * MB,
      sessions: [60e3],
      path: 'AB|A|A|A',
      maxWasted: 4 * MB,
    },
    {
      name: 'only A slow',
      a: { kbps: 300 },
      b: { kbps: 8000 },
      total: 10 * MB,
      sessions: [60e3],
      path: 'AB',
      maxWasted: 1 * MB,
    },
    {
      name: 'most of it here',
      a: { kbps: 800 },
      b: { kbps: 8000 },
      total: 30 * MB,
      sessions: [60e3],
      seed: 25 * MB,
      path: 'A',
      maxWasted: 0,
    },
    {
      name: 'A silent, short launches',
      a: { kbps: 0 },
      b: { kbps: 4000 },
      total: 5 * MB,
      sessions: [20e3],
      path: 'AB',
      maxWasted: 0,
    },
    {
      name: 'B silent, short launches',
      a: slow,
      b: { kbps: 0 },
      total: 4 * MB,
      sessions: [25e3],
      path: 'AB|A|A|A',
      maxWasted: 1 * MB,
    },
    {
      name: 'both slow, B fails later',
      a: slow,
      b: { kbps: 500, failLaunch: 2 },
      total: 10 * MB,
      sessions: [60e3],
      path: 'AB|A|A|A',
      maxWasted: 4 * MB,
    },
    {
      name: 'B fails at once: A goes on in the same launch',
      a: slow,
      b: { kbps: 500, failLaunch: 1 },
      total: 4 * MB,
      sessions: [80e3],
      path: 'ABA',
      maxWasted: 0,
    },
    // A fails outright and B takes over without a switch: the next launch goes
    // back to A, as it always did.
    ...[false, true].flatMap((off) =>
      [true, false].map((ranges) => ({
        name: `A fails once, B ${ranges ? 'resumes' : 'does not'}${off ? ', off' : ''}`,
        a: { kbps: 8000, failLaunch: 1 },
        b: { kbps: 2000, ranges },
        total: 20 * MB,
        sessions: [60e3],
        off,
        path: 'AB|A',
        maxWasted: 15 * MB,
      }))
    ),
    {
      name: 'switched, then turned off, both mirrors signing',
      a: { ...slow, signs: true },
      b: { ...slow, signs: true },
      total: 10 * MB,
      sessions: [20e3, 200e3],
      offFrom: 2,
      path: 'AB|A',
      maxWasted: 1 * MB,
    },
    {
      name: 'switched, then turned off, only B signing',
      a: slow,
      b: { ...slow, signs: true },
      total: 10 * MB,
      sessions: [60e3],
      offFrom: 2,
      path: 'AB|A|A|A',
      maxWasted: 4 * MB,
    },
    {
      name: 'switched, turned off for a launch, on again',
      a: slow,
      b: { ...slow, signs: true },
      total: 10 * MB,
      sessions: [60e3],
      offFrom: 2,
      offUntil: 3,
      path: 'AB|A|A|A',
      maxWasted: 4 * MB,
    },
    // A cannot be reached at all: the probe finds B, in every launch.
    ...[15e3, 30e3].flatMap((idleTimeoutMs) =>
      [
        { sessions: [13e3], path: 'B', maxWasted: 0 },
        { sessions: [8e3, 24e3], path: 'B|B', maxWasted: 8 * MB },
      ].map((launches) => ({
        name: `A unreachable for ${idleTimeoutMs / 1e3} s, B without ranges, launches of ${launches.sessions.join()}`,
        a: { kbps: 0, head: 'silent' as const },
        b: { kbps: 8000, ranges: false },
        total: 10 * MB,
        idleTimeoutMs,
        ...launches,
      }))
    ),
    {
      name: 'B leads by its probe and is slow: A, not B under its other URL',
      a: { kbps: 8000, head: 'error' },
      b: { kbps: 300, signs: true },
      total: 5 * MB,
      sessions: [60e3],
      path: 'BA',
      maxWasted: 0,
    },
    {
      name: 'switching off',
      a: slow,
      b: slow,
      total: 10 * MB,
      sessions: [60e3],
      off: true,
      path: 'A|A|A',
      maxWasted: 0,
    },
  ];
  for (const scenario of scenarios) {
    test(scenario.name, async () => {
      const { path, wasted } = await run(scenario);
      expect(path).toBe(scenario.path);
      expect(wasted).toBeLessThanOrEqual(scenario.maxWasted);
    });
  }

  // Hundreds of simulated downloads take longer than bun's 5 s on a slow CPU.
  const RANDOM_TIMEOUT_MS = 60_000;

  // Off means the released behavior: the same requests, headers, options and
  // sidecars as on a native module that knows nothing of switching.
  const randomScenarios = (count: number, signing: boolean): Scenario[] => {
    let seed = 20261228;
    const pick = <T>(values: T[]): T => {
      seed = (seed * 48271) % 2147483647;
      return values[seed % values.length];
    };
    const mirror = (): Mirror => ({
      kbps: pick([0, 200, 400, 900, 2000, 8000]),
      ranges: pick([true, true, false]),
      failLaunch: pick([0, 0, 1, 2, 3]),
      failAfter: pick([0, 2000, 12000]),
      signs: signing && pick([true, false]),
      head: pick([undefined, undefined, 'silent', 'error']),
    });
    return Array.from({ length: count }, (_, i) => {
      const total = pick([1, 3, 8, 20]) * MB;
      return {
        name: `random ${i}`,
        a: mirror(),
        b: mirror(),
        total,
        sessions: [0, 1, 2, 3].map(() => pick([5e3, 15e3, 45e3, 90e3])),
        seed: pick([0, 0, 0.4, 0.8]) * total,
        idleTimeoutMs: pick([15e3, 30e3]),
      };
    });
  };
  test(
    'switching off equals an old native module',
    async () => {
      for (const signing of [false, true]) {
        for (const scenario of randomScenarios(100, signing)) {
          const off = await run({ ...scenario, off: true });
          const old = await run({ ...scenario, oldNative: true });
          expect(off).toEqual(old);
          expect(off.switched).toBeUndefined();
        }
      }
    },
    RANDOM_TIMEOUT_MS
  );

  // The bound of cross_launch_test.cpp: at worst the launch that switched is
  // lost from the switch on. The reference is the released behavior, HEAD
  // probes included, with that launch killed at the moment of the switch.
  test(
    'at worst the rest of the launch that switched is lost',
    async () => {
      let compared = 0;
      for (const scenario of randomScenarios(400, true)) {
        const on = await run(scenario);
        const reference = await run({ ...scenario, off: true }, on.switched);
        if (!on.switched) {
          expect([on.path, on.wasted]).toEqual([
            reference.path,
            reference.wasted,
          ]);
          continue;
        }
        if (reference.launch < Infinity) {
          compared++;
          if (on.launch > reference.launch) {
            console.log(scenario, on.path, reference.path);
          }
          expect(on.launch).toBeLessThanOrEqual(reference.launch);
        }
      }
      expect(compared).toBeGreaterThan(20);
    },
    RANDOM_TIMEOUT_MS
  );
});
