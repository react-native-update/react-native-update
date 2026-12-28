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
  const transfer = (slowSwitch: string) => {
    const handlers = new Map<string, (data?: any) => void>();
    const written: number[] = [];
    const writes: number[] = [];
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
          onSlow: () => void
        ) {
          giveUp = onSlow;
        }
        archive?: number[];
        setArchive(onDisk: number, total: number) {
          this.archive = [onDisk, total];
        }
        addReceived(bytes: number) {
          this.received += bytes;
        }
        stop() {}
        finish(url: string, ok: boolean) {
          const { received: bytes, policy, archive } = this;
          return { url, ok, bytes, policy, archive };
        }
      },
      NativePatchCore: {
        resumePlanRequest: () => '{"action":"fresh"}',
        resumeClassifyResponse: () =>
          '{"action":"write","total":100,"base":0,"append":false}',
        resumeSidecar: () => '',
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
          writes.push(data.byteLength);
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
      deleteResumeSidecar: async () => {},
      writeSidecarText: async () => {},
      readSidecarText: async () => '',
    });
    const params = Object.assign(new DownloadTaskParams(), {
      url: 'https://a.example.com/x',
      hash: 'h',
      targetFile: '/f',
      slowSwitch,
    });
    const result = task.transferArchive(params, false, slowSwitch).then(
      () => 'done',
      (error: any) => error.code
    );
    return {
      result,
      written,
      writes,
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
    await settle();
    expect(run.written).toEqual([10]);
    expect(run.writes).toEqual([10]);
    expect(run.recorded[0][1]).toMatchObject({ bytes: 10, archive: [0, 100] });
    expect(run.isClosed()).toBe(true);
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
    expect(run.recorded[0][1]).toMatchObject({
      ok: true,
      bytes: 100,
      archive: [0, 100],
    });
  });
});

describe('harmony DownloadTask keeping what a slow mirror delivered', () => {
  const A = 'https://a.example.com/x';
  const B = 'https://b.example.com/x';
  const sidecarOf = (url: string) => JSON.stringify({ url });

  /**
   * downloadFile over in-memory files, with scripted transfers. Before
   * `dieAt`, the n-th change of a file, the process dies: nothing after it
   * reaches the disk.
   */
  const setup = (files: Record<string, string>, dieAt = Infinity) => {
    let changes = 0;
    const touched: string[] = [];
    const change = (apply: () => void) => {
      if (++changes >= dieAt) {
        throw new Error('dead');
      }
      apply();
    };
    const unlink = async (path: string) => change(() => delete files[path]);
    const DownloadTask = evalHarmonyModule('DownloadTask.ts', 'DownloadTask', {
      HARMONY_BUNDLE_FILE_NAME: 'bundle.harmony.js',
      DownloadTaskParams,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      ERROR_DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
      ERROR_DOWNLOAD_SLOW: 'DOWNLOAD_SLOW',
      createPushyError: (code: string, message: string) =>
        Object.assign(new Error(message), { code }),
      toPushyError: (error: any, code: string) =>
        Object.assign(error, { code: error.code ?? code }),
      getErrorMessage: String,
      unlinkIfExists: async (path: string) => {
        if (path in files) {
          await unlink(path);
        }
      },
      NativePatchCore: {
        resumePlanRequest: (sidecar: string, url: string, size: number) =>
          JSON.stringify({
            action: size > 0 && sidecar === sidecarOf(url) ? 'resume' : 'fresh',
          }),
      },
      fileIo: {
        accessSync: (path: string) => path in files,
        stat: async (path: string) => ({ size: files[path].length }),
        utimes: (path: string) => touched.push(path),
        unlink,
        rename: async (from: string, to: string) =>
          change(() => {
            files[to] = files[from];
            delete files[from];
          }),
      },
    }) as any;
    const task = Object.create(DownloadTask.prototype);
    const policies: string[] = [];
    let outcomes: string[] = [];
    Object.assign(task, {
      readSidecarText: async (file: string) => files[`${file}.resume`] ?? '',
      writeSidecarText: async (file: string, text: string) => {
        try {
          change(() => {
            files[`${file}.resume`] = text;
          });
          return true;
        } catch {
          return false;
        }
      },
      transferArchive: async (_params: any, _resume: boolean, slow: string) => {
        policies.push(slow);
        const outcome = outcomes.shift();
        if (outcome) {
          throw Object.assign(new Error(outcome), { code: outcome });
        }
        return 'done';
      },
    });
    return {
      policies,
      touched,
      task,
      download: (url: string, ...results: string[]) => {
        outcomes = results;
        const params = Object.assign(new DownloadTaskParams(), {
          url,
          hash: 'h',
          targetFile: 'f',
          slowSwitch: '{}',
        });
        return task.downloadFile(params).then(
          () => 'done',
          (error: any) => error.code
        );
      },
    };
  };
  const partial = (url: string, bytes: string) => ({
    f: bytes,
    'f.resume': sidecarOf(url),
  });
  const heldA = { 'f.held': 'AAA', 'f.held.resume': sidecarOf(A) };

  test('moved aside, and put back for the same URL only', async () => {
    const files: Record<string, string> = partial(A, 'AAA');
    const { download, policies, touched } = setup(files);
    expect(await download(A, 'DOWNLOAD_SLOW')).toBe('DOWNLOAD_SLOW');
    expect(files).toEqual(heldA);
    expect(touched).toEqual([]);
    Object.assign(files, partial(B, 'B'));
    // Another mirror, or A under a newly signed URL: nothing is given up, and
    // the held bytes stay.
    for (const url of [B, `${A}?sign=2`]) {
      expect(await download(url, 'DOWNLOAD_FAILED')).toBe('DOWNLOAD_FAILED');
      expect(files).toEqual({ ...partial(B, 'B'), ...heldA });
    }
    expect(await download(A, 'DOWNLOAD_FAILED')).toBe('DOWNLOAD_FAILED');
    expect(files).toEqual({
      ...partial(A, 'AAA'),
      'f.held.resume': sidecarOf(A),
    });
    // The record outlives the restore.
    await download(A);
    expect(policies).toEqual(['{}', '', '', '', '']);
    // Each of them kept the record from expiring.
    expect(touched).toEqual(Array(4).fill('f.held.resume'));
  });

  test('a mirror that delivered nothing leaves only the record', async () => {
    const files: Record<string, string> = {};
    const { download, policies } = setup(files);
    await download(A, 'DOWNLOAD_SLOW');
    expect(files).toEqual({ 'f.held.resume': '' });
    await download(A);
    expect(policies).toEqual(['{}', '']);
  });

  test('without a switch no file appears', async () => {
    for (const outcome of ['', 'DOWNLOAD_FAILED']) {
      const files: Record<string, string> = partial(A, 'AAA');
      await setup(files).download(A, outcome);
      expect(files).toEqual(partial(A, 'AAA'));
    }
  });

  test('dying anywhere in the move loses neither the bytes nor, once written, the record', async () => {
    for (let dieAt = 1; dieAt <= 3; dieAt++) {
      const files: Record<string, string> = partial(A, 'AAA');
      await setup(files, dieAt).download(A, 'DOWNLOAD_SLOW');
      expect('f.held.resume' in files).toBe(dieAt > 1);
      const { download, policies } = setup(files);
      await download(A, 'DOWNLOAD_FAILED');
      expect(files).toMatchObject(partial(A, 'AAA'));
      expect(policies).toEqual([dieAt > 1 ? '' : '{}']);
    }
  });

  test('dying anywhere in the restore: done again next time, bytes never mixed', async () => {
    for (let dieAt = 1; dieAt <= 5; dieAt++) {
      for (const next of [A, B]) {
        const files: Record<string, string> = { ...partial(B, 'B'), ...heldA };
        await setup(files, dieAt).download(A, 'DOWNLOAD_FAILED');
        await setup(files).download(next, 'DOWNLOAD_FAILED');
        if (next === A) {
          expect(files).toMatchObject(partial(A, 'AAA'));
        } else if (files.f && files['f.resume']) {
          expect(files['f.resume']).toBe(sidecarOf(files.f === 'B' ? B : A));
        }
      }
    }
  });

  test('when nothing can be moved the download stays with its mirror', async () => {
    // 1: the record cannot be written, 2: the rename fails.
    for (const dieAt of [1, 2]) {
      const files: Record<string, string> = partial(A, 'AAA');
      const { download, policies } = setup(files, dieAt);
      expect(await download(A, 'DOWNLOAD_SLOW')).toBe('done');
      expect(policies).toEqual(['{}', '']);
      expect(files).toMatchObject(partial(A, 'AAA'));
    }
  });

  test('the record never vouches for bytes left there earlier', async () => {
    // 1: they cannot be deleted, 2: the record not written, 3: no rename.
    for (const dieAt of [1, 2, 3, Infinity]) {
      const files: Record<string, string> = {
        ...partial(A, 'AAA'),
        'f.held': 'stray',
      };
      await setup(files, dieAt).download(A, 'DOWNLOAD_SLOW');
      await setup(files).download(A, 'DOWNLOAD_FAILED');
      expect(files).toMatchObject(partial(A, 'AAA'));
    }
  });

  test('an install drops the held files, a failed one keeps them', async () => {
    for (const fails of [false, true]) {
      const files: Record<string, string> = { ...heldA };
      const { task } = setup(files);
      Object.assign(task, {
        doFullPatch: async () => {
          if (fails) {
            throw new Error('unzip');
          }
        },
        promoteStaging: async () => {},
        removeDirectory: async () => {},
      });
      const params = Object.assign(new DownloadTaskParams(), {
        hash: 'h',
        targetFile: 'f',
      });
      await task.execute(params).catch(() => {});
      expect(files).toEqual(fails ? heldA : {});
    }
  });
});
