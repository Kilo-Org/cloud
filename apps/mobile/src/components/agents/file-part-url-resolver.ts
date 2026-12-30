/* eslint-disable max-lines -- request admission, renewal backoff, and the shared sweeper share one module-level state machine */
import { type FilePart } from '@kilocode/cloud-agent-sdk';
import { useEffect } from 'react';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { trpcClient } from '@/lib/trpc';
import { isAllowedArtifactUrl } from '@/lib/url-authority';
import { parseTimestamp } from '@/lib/utils';

import {
  clearFilePartResolveFailed,
  FILE_PART_RENEW_THRESHOLD_MS,
  type FilePartCacheEntry,
  getEarliestRenewableExpiresAt,
  getFilePartCacheEntry,
  getFilePartCacheGeneration,
  hasActiveFilePartSubscribers,
  isUsableFilePartUrl,
  listDueFilePartCacheEntries,
  markFilePartRenewFailed,
  markFilePartRenewing,
  markFilePartResolveFailed,
  overwriteFilePartCacheEntry,
  useFilePartCache,
} from './file-part-cache';
import { type CloudAgentAttachmentRef, parseCloudAgentAttachmentUrl } from './file-part-preview';
import { useIsUntrustedTranscript } from './untrusted-transcript-context';

/** Start a renew when the presigned lifetime drops under two minutes. */
const RENEW_THRESHOLD_MS = FILE_PART_RENEW_THRESHOLD_MS;
/** Floor before the next renew sweep: an entry whose renew keeps failing is
 *  retried no more often than every thirty seconds. */
const RENEW_INTERVAL_MS = 30_000;
/** First automatic renewal retry delay after a failure; each consecutive
 *  failure doubles it up to the cap. */
const RENEW_RETRY_BASE_MS = 30_000;
const RENEW_RETRY_MAX_MS = 5 * 60_000;
/** Longest `setTimeout` delay the JS runtime accepts. A delay above 2^31 - 1 ms
 *  overflows and fires immediately, so a far-future expiry is re-checked here
 *  instead of busy-looping the sweep. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Shared cap on actual presign mutations across initial resolution, automatic
 *  renewal, and explicit refresh. */
const MAX_CONCURRENT_PRESIGNS = 4;

type PresignKind = 'initial' | 'renew' | 'refresh';
type PresignEntry = Readonly<FilePartCacheEntry & { attachmentRef: CloudAgentAttachmentRef }>;

type PresignTask = {
  resolverEpoch: number;
  partId: string;
  kind: PresignKind;
  automatic: boolean;
  entry: PresignEntry;
  generation: number;
  epoch: number;
  state: 'queued' | 'active' | 'done';
  resolve: (value: boolean) => void;
};

/** Current request per part id. An entry may be queued or active; replacing it
 *  (after a cache reset or auth epoch change) fences the old request. */
const currentRequests = new Map<string, PresignTask>();
/** FIFO admission queue so later eligible attachments drain as slots settle. */
const presignQueue: PresignTask[] = [];
let activePresignCount = 0;
let resolverEpoch = 0;

// One module-level sweeper serves every mounted subscriber across the app.
let renewSubscribers = 0;
let renewTimer: ReturnType<typeof setTimeout> | undefined = undefined;
// The earliest renewable deadline and cache generation the armed timer was
// computed from; an unchanged pair makes a repeated schedule a no-op.
let armedEarliestExpiresAt: number | undefined = undefined;
let armedGeneration: number | undefined = undefined;

export type ResolvedFilePartUrl = {
  status: 'ready' | 'resolving' | 'unavailable' | 'error';
  // set only when status === 'ready'
  url?: string;
  // set whenever a ref is known
  attachmentRef?: CloudAgentAttachmentRef;
  // true while a renew is in flight and the last-good URL is still shown
  renewing?: boolean;
  // set only when status === 'error'
  retry?: () => void;
};

function isTaskCurrent(task: PresignTask): boolean {
  return (
    task.resolverEpoch === resolverEpoch &&
    task.generation === getFilePartCacheGeneration() &&
    isCurrentAuthEpoch(task.epoch) &&
    currentRequests.get(task.partId) === task
  );
}

/** True when a task still needs to issue its presign request right now. */
function canIssueTask(task: PresignTask): boolean {
  if (!isTaskCurrent(task)) {
    return false;
  }
  const entry = getFilePartCacheEntry(task.partId);
  const ref = entry?.attachmentRef;
  if (
    ref !== undefined &&
    (ref.messageUuid !== task.entry.attachmentRef.messageUuid ||
      ref.filename !== task.entry.attachmentRef.filename)
  ) {
    return false;
  }
  if (!task.automatic) {
    return entry !== undefined && ref !== undefined;
  }
  if (!hasActiveFilePartSubscribers(task.partId)) {
    return false;
  }
  if (task.kind === 'initial') {
    // An initial resolve may be queued before the cache entry exists or after
    // it was evicted; only a resolved or failed current entry makes it stale.
    return entry?.url === undefined && entry?.resolveFailed !== true;
  }
  if (entry === undefined || ref === undefined) {
    return false;
  }
  return entry.url !== undefined && isRenewDue(entry, Date.now());
}

function finishTask(task: PresignTask, result: boolean): void {
  task.state = 'done';
  if (currentRequests.get(task.partId) === task) {
    currentRequests.delete(task.partId);
  }
  task.resolve(result);
}

function drainPresignQueue(): void {
  while (activePresignCount < MAX_CONCURRENT_PRESIGNS && presignQueue.length > 0) {
    const task = presignQueue.shift();
    if (task?.state === 'queued') {
      if (canIssueTask(task)) {
        task.state = 'active';
        activePresignCount += 1;
        void runPresignTask(task);
      } else {
        finishTask(task, false);
      }
    }
  }
}

/**
 * Enqueue one attachment presign. A duplicate request for the same current part
 * resolves false without issuing another mutation. Actual network work is
 * capped by MAX_CONCURRENT_PRESIGNS and drained in FIFO order.
 */
function enqueuePresign(partId: string, entry: PresignEntry, kind: PresignKind): Promise<boolean> {
  const automatic = kind !== 'refresh';
  const existing = currentRequests.get(partId);
  if (
    existing !== undefined &&
    (existing.state === 'queued' || existing.state === 'active') &&
    isTaskCurrent(existing)
  ) {
    if (existing.state === 'queued' && !canIssueTask(existing)) {
      // A queued task whose cache entry was evicted or whose ref went stale can
      // no longer issue; replace it instead of suppressing the new request.
      const queuedIndex = presignQueue.indexOf(existing);
      if (queuedIndex !== -1) {
        presignQueue.splice(queuedIndex, 1);
      }
      finishTask(existing, false);
    } else {
      return Promise.resolve(false);
    }
  }
  return new Promise<boolean>(resolve => {
    const task: PresignTask = {
      resolverEpoch,
      partId,
      kind,
      automatic,
      entry,
      generation: getFilePartCacheGeneration(),
      epoch: currentAuthEpoch(),
      state: 'queued',
      resolve,
    };
    currentRequests.set(partId, task);
    presignQueue.push(task);
    drainPresignQueue();
  });
}

/** Record a failed automatic or explicit renewal and arm its exponential
 *  backoff. The last-good URL stays usable while retries wait. */
function recordRenewFailure(partId: string): void {
  const entry = getFilePartCacheEntry(partId);
  if (entry === undefined) {
    return;
  }
  const failureCount = (entry.renewFailureCount ?? 0) + 1;
  const exponent = Math.min(failureCount - 1, 30);
  const delay = Math.min(RENEW_RETRY_BASE_MS * 2 ** exponent, RENEW_RETRY_MAX_MS);
  markFilePartRenewFailed(partId, failureCount, Date.now() + delay);
  scheduleRenewSweep();
}

async function performPresign(task: PresignTask): Promise<boolean> {
  const { partId, entry, kind } = task;
  const renewing = kind !== 'initial';
  const failureEntry = {
    attachmentRef: entry.attachmentRef,
    mime: entry.mime,
    ...(entry.filename ? { filename: entry.filename } : {}),
  };
  if (!isTaskCurrent(task)) {
    return false;
  }
  if (renewing) {
    markFilePartRenewing(partId);
  }
  let result: { signedUrl: string; key: string; expiresAt: string } | undefined = undefined;
  try {
    result = await trpcClient.cloudAgentNext.getAttachmentDownloadUrl.mutate({
      messageUuid: entry.attachmentRef.messageUuid,
      filename: entry.attachmentRef.filename,
    });
  } catch {
    if (isTaskCurrent(task)) {
      if (renewing) {
        recordRenewFailure(partId);
      } else {
        markFilePartResolveFailed(partId, failureEntry);
      }
    }
    return false;
  }
  if (!isTaskCurrent(task)) {
    return false;
  }
  if (!isAllowedArtifactUrl(result.signedUrl)) {
    if (renewing) {
      recordRenewFailure(partId);
    } else {
      markFilePartResolveFailed(partId, failureEntry);
    }
    return false;
  }
  overwriteFilePartCacheEntry(partId, {
    url: result.signedUrl,
    mime: entry.mime,
    ...(entry.filename ? { filename: entry.filename } : {}),
    urlExpiresAt: parseTimestamp(result.expiresAt).getTime(),
    attachmentRef: entry.attachmentRef,
  });
  // The trusted expiry moved: re-arm the sweep so the fresh URL is renewed
  // before it lapses instead of waiting on the old deadline.
  scheduleRenewSweep();
  return true;
}

async function runPresignTask(task: PresignTask): Promise<void> {
  let outcome = false;
  try {
    outcome = await performPresign(task);
  } catch {
    outcome = false;
  } finally {
    completeActiveTask(task, outcome);
  }
}

function completeActiveTask(task: PresignTask, result: boolean): void {
  if (task.resolverEpoch !== resolverEpoch) {
    task.state = 'done';
    task.resolve(result);
    return;
  }
  task.state = 'done';
  if (currentRequests.get(task.partId) === task) {
    currentRequests.delete(task.partId);
  }
  activePresignCount = Math.max(0, activePresignCount - 1);
  task.resolve(result);
  drainPresignQueue();
}

/** Drop queued implicit work when the last subscriber leaves; explicit refresh
 *  requests remain queued. In-flight requests keep their slot until settle. */
function cancelQueuedAutomaticWork(): void {
  const remaining: PresignTask[] = [];
  for (const task of presignQueue) {
    if (task.state === 'queued') {
      if (task.automatic) {
        finishTask(task, false);
      } else {
        remaining.push(task);
      }
    }
  }
  presignQueue.length = 0;
  presignQueue.push(...remaining);
}

/** Milliseconds until a presigned entry is due for a renew. A missing or
 *  non-finite `urlExpiresAt` (an unparseable server `expiresAt` stored as NaN)
 *  is due at once: its URL has no trusted deadline to wait on, so the sweep
 *  re-presigns it instead of letting a NaN poison the earliest-due reduction or
 *  stranding the entry forever. */
function renewDueInMs(entry: FilePartCacheEntry, now: number): number {
  if (entry.urlExpiresAt === undefined || !Number.isFinite(entry.urlExpiresAt)) {
    return 0;
  }
  return entry.urlExpiresAt - now - RENEW_THRESHOLD_MS;
}

/** True when a presigned entry needs an automatic renew now: a ref and URL
 *  exist, the expiry is missing, non-finite, or at/reached the renew threshold,
 *  and any failure backoff has elapsed. */
function isRenewDue(entry: FilePartCacheEntry, now: number): boolean {
  if (
    entry.attachmentRef === undefined ||
    entry.url === undefined ||
    renewDueInMs(entry, now) > 0
  ) {
    return false;
  }
  const retryAt = entry.renewRetryAt;
  return retryAt === undefined || !Number.isFinite(retryAt) || now >= retryAt;
}

/**
 * Delay until the earliest entry is due for a renew, floored at
 * RENEW_INTERVAL_MS, or null when no cached entry carries both an attachment
 * ref and a URL (nothing to renew). The indexed earliest deadline is read in
 * O(1); a missing or non-finite expiry is indexed as `-Infinity` and due at
 * once, so one malformed expiry cannot swallow a later entry's deadline or arm
 * a ~1 ms timeout that re-schedules the sweep forever.
 */
function nextRenewDelayMs(now: number): number | null {
  const earliest = getEarliestRenewableExpiresAt();
  if (earliest === undefined) {
    return null;
  }
  const dueIn = Number.isFinite(earliest) ? earliest - now - RENEW_THRESHOLD_MS : 0;
  return Math.max(RENEW_INTERVAL_MS, dueIn);
}

/** Re-presign every cached entry that is due now and return the queued
 *  renewals so the sweep can re-arm once they settle. */
function renewDueEntries(): Promise<boolean>[] {
  const now = Date.now();
  const renewals: Promise<boolean>[] = [];
  for (const { partId, entry } of listDueFilePartCacheEntries(now + RENEW_THRESHOLD_MS)) {
    const ref = entry.attachmentRef;
    if (ref !== undefined && isRenewDue(entry, now)) {
      renewals.push(enqueuePresign(partId, { ...entry, attachmentRef: ref }, 'renew'));
    }
  }
  return renewals;
}

/**
 * Run one sweep, then re-arm: a successful renew moves the deadline out to the
 * new far-future expiry, a failed one moves it to its backoff retry deadline.
 */
async function runRenewSweep(): Promise<void> {
  const renewals = renewDueEntries();
  if (renewals.length > 0) {
    await Promise.allSettled(renewals);
  }
  scheduleRenewSweep();
}

/** Disarm the shared timeout and forget the deadline it was armed for. */
function stopRenewTimer(): void {
  if (renewTimer !== undefined) {
    clearTimeout(renewTimer);
    renewTimer = undefined;
  }
  armedEarliestExpiresAt = undefined;
  armedGeneration = undefined;
}

/**
 * Arm the single shared timeout at the earliest due renew. A repeat call with
 * the same earliest deadline and cache generation keeps the armed handle and
 * does no work; an earlier deadline, an advanced deadline after renewal, a
 * cache clear, or a fired timer replaces it. No subscriber and no ref+URL
 * entry both mean no timer at all.
 */
function scheduleRenewSweep(): void {
  if (renewSubscribers === 0) {
    stopRenewTimer();
    return;
  }
  const generation = getFilePartCacheGeneration();
  const earliest = getEarliestRenewableExpiresAt();
  if (
    renewTimer !== undefined &&
    armedGeneration === generation &&
    armedEarliestExpiresAt === earliest
  ) {
    return;
  }
  stopRenewTimer();
  if (earliest === undefined) {
    return;
  }
  const delay = nextRenewDelayMs(Date.now());
  if (delay === null) {
    return;
  }
  armedGeneration = generation;
  armedEarliestExpiresAt = earliest;
  renewTimer = setTimeout(
    () => {
      renewTimer = undefined;
      armedEarliestExpiresAt = undefined;
      armedGeneration = undefined;
      void runRenewSweep();
    },
    Math.min(delay, MAX_TIMER_DELAY_MS)
  );
}

function startRenewTimer(): void {
  scheduleRenewSweep();
}

/**
 * Resolve a usable URL for a FilePart. A captured `http(s)`/`data:` URL (or a
 * cached one) is used directly. A cloud-agent sandbox `file://` attachment is
 * presigned on demand via `getAttachmentDownloadUrl`; a near-expiry signed URL
 * is re-presigned in the background so the last-good URL never flickers.
 * Failure state lives in the cache store so a remounted instance sees a failed
 * presign instead of a stuck `resolving`.
 */
export function useResolvedFilePartUrl(part: FilePart): ResolvedFilePartUrl {
  const untrusted = useIsUntrustedTranscript();
  // A public transcript may reuse viewer part ids: never subscribe to or read
  // the viewer's attachment cache, and never expose a cached attachment ref.
  const cached = useFilePartCache(part.id, !untrusted);

  // A `data:` body still being written has no URL yet: report `resolving` and
  // never fall back to the part's own inline base64 payload, which the media
  // surface would decode a second time while the file write is in flight.
  const writePending = !untrusted && cached?.writePending === true;
  const url =
    cached?.url ?? (!writePending && isUsableFilePartUrl(part.url) ? part.url : undefined);
  const ref = untrusted
    ? undefined
    : (cached?.attachmentRef ?? parseCloudAgentAttachmentUrl(part.url));
  const failed = cached?.resolveFailed === true;
  const renewing = cached?.renewing === true;

  // Start the shared sweeper with the first trusted subscriber, stop with the last.
  // Re-schedule on part changes so the timer tracks this subscriber's entry.
  useEffect(() => {
    if (untrusted) {
      return undefined;
    }
    renewSubscribers += 1;
    startRenewTimer();
    return () => {
      renewSubscribers -= 1;
      if (renewSubscribers === 0) {
        stopRenewTimer();
        cancelQueuedAutomaticWork();
      } else {
        startRenewTimer();
      }
    };
  }, [untrusted, part.id]);

  useEffect(() => {
    if (untrusted) {
      return;
    }
    const entry = getFilePartCacheEntry(part.id);
    if (entry?.resolveFailed) {
      return;
    }
    if (entry?.url !== undefined) {
      // A resolved URL already exists; the renewal sweep and the read-path
      // effect below own re-presigning, so never drop the last URL here.
      return;
    }
    const attachmentRef = entry?.attachmentRef ?? parseCloudAgentAttachmentUrl(part.url);
    if (!attachmentRef) {
      return;
    }
    void enqueuePresign(
      part.id,
      {
        attachmentRef,
        mime: part.mime,
        filename: part.filename,
      },
      'initial'
    );
  }, [part.id, part.url, part.mime, part.filename, cached, untrusted]);

  // Renew-on-read: kick a due re-presign when this subscriber first mounts.
  // Deps are deliberately scoped to the part id so a failed renew (which only
  // clears `renewing`) never re-triggers a tight retry loop; the next sweep or
  // a fresh mount retries once any failure backoff has elapsed.
  useEffect(() => {
    if (untrusted) {
      return;
    }
    const entry = getFilePartCacheEntry(part.id);
    const attachmentRef = entry?.attachmentRef;
    if (!entry || !attachmentRef || entry.url === undefined) {
      return;
    }
    if (!isRenewDue(entry, Date.now())) {
      return;
    }
    void enqueuePresign(part.id, { ...entry, attachmentRef }, 'renew');
  }, [part.id, untrusted]);

  if (url !== undefined) {
    return {
      status: 'ready',
      url,
      ...(ref ? { attachmentRef: ref } : {}),
      ...(renewing ? { renewing: true } : {}),
    };
  }
  if (writePending) {
    return { status: 'resolving' };
  }
  if (!ref) {
    return { status: 'unavailable' };
  }
  if (failed) {
    return {
      status: 'error',
      attachmentRef: ref,
      retry: () => {
        clearFilePartResolveFailed(part.id);
      },
    };
  }
  return { status: 'resolving', attachmentRef: ref };
}

/**
 * Re-presign a cached attachment ref and swap the entry's URL. Returns false
 * (never throws) when there is no entry, no ref, or the presign fails.
 */
export async function refreshFilePartUrl(partId: string): Promise<boolean> {
  const entry = getFilePartCacheEntry(partId);
  const ref = entry?.attachmentRef;
  if (!entry || !ref) {
    return false;
  }
  const refreshed = await enqueuePresign(partId, { ...entry, attachmentRef: ref }, 'refresh');
  return refreshed;
}

export function __resetFilePartUrlResolverForTests(): void {
  resolverEpoch += 1;
  const pending = new Set<PresignTask>([...presignQueue, ...currentRequests.values()]);
  for (const task of pending) {
    if (task.state === 'queued') {
      task.state = 'done';
      task.resolve(false);
    }
  }
  presignQueue.length = 0;
  currentRequests.clear();
  activePresignCount = 0;
  renewSubscribers = 0;
  stopRenewTimer();
}
