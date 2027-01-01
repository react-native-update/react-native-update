import type { UpdateErrorCode } from './error';
import type { EventType } from './type';
import { hostOf } from './updateFlowCore';

// Server-side lifecycle event intake (POST {endpoint}/report/{appKey}); the
// enum must stay in sync with the server's client_event_type. Only these
// aggregate types exist server-side — everything else stays local-only.
export type ServerEventType =
  | 'download_success'
  | 'download_fail'
  | 'patch_fail'
  | 'rollback'
  | 'mark_success'
  | 'incompatible_bundle';

// Failure detail is stored server-side in a VARCHAR(512); stay under it.
export const MAX_DETAIL_LENGTH = 500;

/**
 * Maps a local report event to the server-side aggregate type, or undefined
 * for events the server does not collect. A DOWNLOAD_FAILED whose underlying
 * native code was PATCH_FAILED counts as patch_fail (the download itself
 * worked; applying it did not), same for switch-version failures.
 */
export const resolveServerEventType = (
  type: EventType,
  code?: UpdateErrorCode
): ServerEventType | undefined => {
  switch (type) {
    case 'downloadSuccess':
      return 'download_success';
    case 'errorUpdate':
      return code === 'PATCH_FAILED' ? 'patch_fail' : 'download_fail';
    case 'errorSwitchVersion':
      // Activation failures are patch-health signals, but a throw from a
      // user hook (beforeReload) or a restart-mechanics failure is not —
      // those must not poison the stats driving the rollback safety net. A
      // refused bundle is reported as incompatibleBundle.
      return code === 'USER_HOOK_ERROR' ||
        code === 'RESTART_FAILED' ||
        code === 'INCOMPATIBLE_BUNDLE'
        ? undefined
        : 'patch_fail';
    case 'markSuccess':
      return 'mark_success';
    case 'rollback':
      return 'rollback';
    case 'incompatibleBundle':
      return 'incompatible_bundle';
    case 'downloadFallback':
      // An incremental strategy failed but a later one rescued the download.
      // When the incremental patch itself failed to apply (e.g. pdiff
      // copiesCrc mismatch on a rebuilt binary), that is still a patch-health
      // signal even though the end user got the update via full. Plain
      // download errors that full rescued stay local-only — they are network
      // noise, not patch health.
      return code === 'PATCH_FAILED' ? 'patch_fail' : undefined;
    default:
      return undefined;
  }
};

/**
 * The version hash a server event is about. Server-side rows key on it, so an
 * event without one is not reportable (returns '').
 */
export const resolveServerEventHash = ({
  serverType,
  data,
  currentVersion,
}: {
  serverType: ServerEventType;
  data: Record<string, string | number>;
  currentVersion: string;
}): string => {
  if (serverType === 'rollback') {
    return String(data.rolledBackVersion || '');
  }
  if (serverType === 'mark_success') {
    return String(data.newVersion || currentVersion || '');
  }
  return String(data.newVersion || '');
};

export const truncateDetail = (detail?: string) => {
  if (!detail) {
    return undefined;
  }
  return detail.slice(0, MAX_DETAIL_LENGTH);
};

/** One HTTP transfer in a download_speed report. */
export interface TransferLeg {
  /** The mirror's host, never the URL. */
  host: string;
  bytes: number;
  durationMs: number;
  /** Absent when no body byte arrived. */
  firstByteMs?: number;
  ok: boolean;
  /** Given up for the next mirror because it was too slow. */
  slow: boolean;
}

// An update rarely makes more transfers than this; the last ones are kept.
const MAX_TRANSFER_LEGS = 8;

/**
 * The report's legs from the native getDownloadStats text. Transfers that
 * moved nothing because the archive was already complete say nothing about a
 * mirror and are left out; anything malformed is too. `redirects` maps a
 * probed URL back to the mirror it came from: a CDN that redirects to its
 * nodes is reported under the host the server knows it by.
 */
export const parseTransferLegs = (
  stats: unknown,
  redirects?: ReadonlyMap<string, string>
): TransferLeg[] => {
  let transfers: unknown;
  try {
    transfers = JSON.parse(String(stats));
  } catch {
    return [];
  }
  if (!Array.isArray(transfers)) {
    return [];
  }
  const legs: TransferLeg[] = [];
  for (const transfer of transfers) {
    const { url, bytes, durationMs, firstByteMs, ok, slow } = transfer ?? {};
    if (
      typeof url !== 'string' ||
      typeof bytes !== 'number' ||
      typeof durationMs !== 'number' ||
      (ok && bytes <= 0)
    ) {
      continue;
    }
    legs.push({
      host: hostOf((redirects?.get(url) ?? url).replace(/[?#].*$/, '')),
      bytes,
      durationMs,
      ...(typeof firstByteMs === 'number' ? { firstByteMs } : {}),
      ok: !!ok,
      slow: !!slow,
    });
  }
  return legs.slice(-MAX_TRANSFER_LEGS);
};
