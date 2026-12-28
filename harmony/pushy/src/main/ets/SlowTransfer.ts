import NativePatchCore from './NativePatchCore';
import { monotonicNowMs } from './MonotonicClock';
import logger from './Logger';
import { getErrorMessage } from './ErrorCodes';

const TAG = 'SlowTransfer';
const TICK_MS = 500;

// 报给 JS 的 supportedSlowSwitchVersion 常量:下载接口认识 slowSwitch 选项。
// <generated:slow-switch> (scripts/contract.ts; bun scripts/generate-contract.ts)
export const SUPPORTED_SLOW_SWITCH_VERSION = 1;
// </generated:slow-switch>

/** 一次 HTTP 传输的测量结果;firstByteMs 缺失表示没收到任何数据。 */
export interface TransferStats {
  url: string;
  bytes: number;
  durationMs: number;
  firstByteMs?: number;
  ok: boolean;
  slow: boolean;
}

/**
 * 盯着一次 HTTP 传输:始终测量;给了 slowSwitch 策略时,由定时器(没有数据
 * 到达时也会触发)询问共享内核 cpp/patch_core/slow_transfer.h,太慢就调用
 * onSlow 一次。Harmony 没有崩溃挟持(crash hold),无需像 Android/iOS 那样
 * 在中断前再确认。
 */
export class TransferMonitor {
  private readonly startMs = monotonicNowMs();
  private firstByteMs = -1;
  private received = 0;
  private state = '';
  private slow = false;
  private timer: number | null = null;

  constructor(
    private readonly policy: string,
    private readonly onSlow: () => void,
    // 本次请求续传的起点与整个归档的大小(-1 表示未知);响应到达后由
    // setArchive 更正。
    private onDisk: number = 0,
    private total: number = -1,
  ) {
    if (policy) {
      this.tick();
      this.timer = setInterval(() => this.tick(), TICK_MS);
    }
  }

  private tick(): void {
    try {
      this.state = NativePatchCore.slowTransferStep(
        this.policy,
        this.state,
        monotonicNowMs(),
        this.onDisk,
        this.received,
        this.total,
      );
      if ((JSON.parse(this.state) as { slow?: boolean }).slow !== true) {
        return;
      }
    } catch (e) {
      // 判断不了就不判断,不能因此断送下载。
      logger.warn(TAG, `slow transfer check failed: ${getErrorMessage(e)}`);
      this.stop();
      return;
    }
    this.slow = true;
    this.stop();
    this.onSlow();
  }

  /** 响应确定下来的续传起点与总大小(0 表示未知)。 */
  setArchive(onDisk: number, total: number): void {
    this.onDisk = onDisk;
    this.total = total > 0 ? total : -1;
  }

  addReceived(bytes: number): void {
    if (this.received === 0 && bytes > 0) {
      this.firstByteMs = monotonicNowMs() - this.startMs;
    }
    this.received += bytes;
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 传输结束:停止定时器并给出测量结果。 */
  finish(url: string, ok: boolean): TransferStats {
    this.stop();
    const stats: TransferStats = {
      url,
      bytes: this.received,
      durationMs: Math.round(monotonicNowMs() - this.startMs),
      ok,
      slow: this.slow && !ok,
    };
    if (this.firstByteMs >= 0) {
      stats.firstByteMs = Math.round(this.firstByteMs);
    }
    return stats;
  }
}

// 本进程最近的传输,留在内存里等 JS 取走上报(getDownloadStats);原生不发送。
const MAX_TRANSFERS = 16;
let transfers: { hash: string; stats: TransferStats }[] = [];

export function recordTransfer(hash: string, stats: TransferStats): void {
  transfers.push({ hash, stats });
  if (transfers.length > MAX_TRANSFERS) {
    transfers.shift();
  }
}

/** 取走某个版本的传输记录(先后顺序),JSON 数组文本。 */
export function takeTransfers(hash: string): string {
  const taken = transfers.filter(entry => entry.hash === hash);
  transfers = transfers.filter(entry => entry.hash !== hash);
  return JSON.stringify(taken.map(entry => entry.stats));
}
