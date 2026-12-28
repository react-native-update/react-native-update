import { describe, expect, test } from 'bun:test';
import { DownloadTaskParams } from '../../harmony/pushy/src/main/ets/DownloadTaskParams';
import { evalHarmonyModule } from './nativeSources';

// The resume decisions DownloadTask.ts used to parse itself (Content-Range
// and the rest) live in the shared native core and are pinned by
// cpp/patch_core/tests/resume-plan-vectors.json.

describe('harmony DownloadTaskParams', () => {
  test('defaults to a full-package task with empty paths', () => {
    const params = new DownloadTaskParams();
    expect(params.type).toBe(DownloadTaskParams.TASK_TYPE_PATCH_FULL);
    expect(params.url).toBe('');
    expect(params.hash).toBe('');
    expect(params.originHash).toBe('');
    expect(params.targetFile).toBe('');
    expect(params.unzipDirectory).toBe('');
    expect(params.originDirectory).toBe('');
    expect(params.deadlineUptimeMs).toBe(0);
    expect(params.slowSwitch).toBe('');
  });

  test('task types are distinct', () => {
    expect(
      new Set([
        DownloadTaskParams.TASK_TYPE_PATCH_FULL,
        DownloadTaskParams.TASK_TYPE_PATCH_FROM_APP,
        DownloadTaskParams.TASK_TYPE_PATCH_FROM_PPK,
      ]).size
    ).toBe(3);
  });
});

describe('harmony DownloadTask giving up a slow mirror', () => {
  /**
   * One transfer against a scripted http request and an in-memory file. The
   * monitor is scripted too: `giveUp` is the shared core's verdict.
   */
  const transfer = (
    slowSwitch: string,
    plan: Record<string, unknown> = { action: 'fresh' },
    decision: Record<string, unknown> = {}
  ) => {
    const sidecars: string[] = [];
    let monitored: unknown[] = [];
    const handlers = new Map<string, (data?: any) => void>();
    const written: number[] = [];
    const recorded: any[] = [];
    let respond: (code: number) => void = () => {};
    let releaseWrite: () => void = () => {};
    let closed = false;
    let destroyed = false;
    let giveUp: () => void = () => {};
    const request = {
      on: (name: string, handler: (data?: any) => void) =>
        handlers.set(name, handler),
      off: (name: string) => handlers.delete(name),
      requestInStream: () =>
        new Promise<number>((resolve) => {
          respond = resolve;
        }),
      destroy: () => {
        destroyed = true;
      },
    };
    const DownloadTask = evalHarmonyModule('DownloadTask.ts', 'DownloadTask', {
      HARMONY_BUNDLE_FILE_NAME: 'bundle.harmony.js',
      setTimeout,
      clearTimeout,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      http: { createHttp: () => request, RequestMethod: { GET: 'GET' } },
      monotonicNowMs: () => performance.now(),
      MAX_ARCHIVE_BYTES: 1e9,
      ERROR_DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
      ERROR_DOWNLOAD_SLOW: 'DOWNLOAD_SLOW',
      createPushyError: (code: string, message: string) =>
        Object.assign(new Error(message), { code }),
      toPushyError: (error: any, code: string) =>
        Object.assign(error, { code: error.code ?? code }),
      getErrorMessage: String,
      ensureFreeSpace: async () => {},
      unlinkIfExists: async () => {},
      recordTransfer: (hash: string, stats: any) =>
        recorded.push([hash, stats]),
      TransferMonitor: class {
        received = 0;
        constructor(
          readonly policy: string,
          onSlow: () => void,
          ...archive: number[]
        ) {
          monitored = [policy, ...archive];
          giveUp = onSlow;
        }
        setArchive() {}
        addReceived(bytes: number) {
          this.received += bytes;
        }
        stop() {}
        finish(url: string, ok: boolean) {
          return { url, ok, bytes: this.received, policy: this.policy };
        }
      },
      NativePatchCore: {
        resumePlanRequest: () => JSON.stringify(plan),
        resumeClassifyResponse: () =>
          JSON.stringify({
            action: 'write',
            total: 100,
            base: 0,
            append: false,
            persistSidecar: true,
            ...decision,
          }),
        resumeSidecar: (...args: unknown[]) => JSON.stringify(args),
        planFreeSpaceProbe: () => ({
          probe: false,
          reserve: 0,
          reservedUntil: 0,
        }),
      },
      fileIo: {
        OpenMode: {},
        accessSync: () => false,
        open: async () => ({ fd: 1 }),
        stat: async () => ({ size: 100 }),
        write: async (_fd: number, data: ArrayBuffer) => {
          await new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
          if (closed) {
            throw new Error('write after close');
          }
          written.push(data.byteLength);
        },
        close: async () => {
          closed = true;
        },
      },
    }) as any;
    const task = Object.create(DownloadTask.prototype);
    Object.assign(task, {
      onProgressUpdate() {},
      ensureParentDirectory: async () => {},
      deleteResumeSidecar: async () => {
        sidecars.push('');
      },
      writeSidecarText: async (_file: string, text: string) => {
        sidecars.push(text);
      },
      readSidecarText: async () => sidecars.at(-1) ?? 'old',
    });
    const params = Object.assign(new DownloadTaskParams(), {
      url: 'https://a.example.com/x',
      hash: 'h',
      targetFile: '/f',
      slowSwitch,
    });
    const result = task.transferArchive(params).then(
      (outcome: unknown) => outcome,
      (error: any) => error.code
    );
    return {
      result,
      sidecars,
      monitored: () => monitored,
      written,
      recorded,
      respond: (code: number) => respond(code),
      receive: (bytes: number) =>
        handlers.get('dataReceive')?.(new ArrayBuffer(bytes)),
      end: () => handlers.get('dataEnd')?.(),
      giveUp: () => giveUp(),
      releaseWrite: () => releaseWrite(),
      isClosed: () => closed,
      isDestroyed: () => destroyed,
    };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  test('before any response', async () => {
    const run = transfer('{}');
    await settle();
    run.giveUp();
    expect(await run.result).toBe('DOWNLOAD_SLOW');
    expect(run.isDestroyed()).toBe(true);
    expect(run.recorded).toEqual([
      [
        'h',
        { url: 'https://a.example.com/x', ok: false, bytes: 0, policy: '{}' },
      ],
    ]);
  });

  test('mid-body: settles only once the pending write is done, later bytes are dropped', async () => {
    const run = transfer('{}');
    await settle();
    run.respond(200);
    await settle();
    run.receive(10);
    await settle();
    run.giveUp();
    await settle();
    // The next mirror reopens this very file, so it must not start yet.
    expect(run.isClosed()).toBe(false);
    expect(run.isDestroyed()).toBe(false);
    run.receive(20);
    run.releaseWrite();
    expect(await run.result).toBe('DOWNLOAD_SLOW');
    expect(run.written).toEqual([10]);
    expect(run.isClosed()).toBe(true);
  });

  test('the give-up is recorded in the sidecar before the next mirror starts', async () => {
    const run = transfer('{}');
    await settle();
    run.respond(200);
    await settle();
    run.giveUp();
    expect(await run.result).toBe('DOWNLOAD_SLOW');
    const url = 'https://a.example.com/x';
    // Dropped for the fresh request, written for the response, then kept as
    // it was with givenUp.
    const persisted = JSON.stringify([url, '', '', '', 100, false]);
    expect(run.sidecars).toEqual([
      '',
      persisted,
      JSON.stringify([url, '', '', persisted, 0, true]),
    ]);
  });

  test('after an earlier switch no mirror is given up, and the record is kept', async () => {
    const run = transfer(
      '{}',
      { action: 'fresh', slowSwitched: true, sidecar: 'marker' },
      { sidecar: 'marker2' }
    );
    await settle();
    expect(run.monitored()).toEqual(['', 0, -1]);
    expect(run.sidecars).toEqual(['marker']);
    run.respond(200);
    await settle();
    expect(JSON.parse(run.sidecars[1])[3]).toBe('marker2');
    run.end();
    await run.result;
  });

  test('a resumed transfer is judged with the bytes on disk; a restart keeps the record', async () => {
    const run = transfer(
      '{}',
      { action: 'resume', offset: 60, total: 100, headers: {} },
      { action: 'restart', sidecar: 'marker' }
    );
    await settle();
    expect(run.monitored()).toEqual(['{}', 60, 100]);
    run.respond(416);
    expect(await run.result).toEqual({ staleRange: 'marker' });
  });

  test('after a switch a resumed request is recorded before it goes out', async () => {
    const run = transfer(
      '{}',
      {
        action: 'resume',
        offset: 60,
        total: 100,
        headers: {},
        slowSwitched: true,
        sidecar: 'asked',
      },
      { action: 'restart', sidecar: 'marker' }
    );
    await settle();
    expect(run.sidecars).toEqual(['asked']);
    run.respond(416);
    expect(await run.result).toEqual({ staleRange: 'marker' });
  });

  test('a finished transfer is unaffected', async () => {
    const run = transfer('');
    await settle();
    run.respond(200);
    await settle();
    run.receive(100);
    await settle();
    run.releaseWrite();
    run.end();
    expect(await run.result).toBe('done');
    expect(run.recorded[0][1].ok).toBe(true);
  });
});
