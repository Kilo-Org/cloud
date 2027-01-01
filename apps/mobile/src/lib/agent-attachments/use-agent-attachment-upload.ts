/* eslint-disable max-lines -- the upload hook owns the candidate classification, metadata strip, deferred upload or local read, send-admission state machine, and cancel-handle registration in one cohesive module */
import * as Crypto from 'expo-crypto';
import * as Sentry from '@sentry/react-native';
import { File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { cloudAgentAttachmentKey } from '@kilocode/app-shared/cloud-agent';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { announceForA11y } from '@/lib/a11y/announce';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  AGENT_ATTACHMENT_MAX_FILES,
  type AgentAttachmentExtension,
} from '@/lib/agent-attachments/constants';
import {
  attachmentKindForExtension,
  canAddAttachments,
  classifyAttachment,
  describeClassificationFailure,
  mimeForExtension,
  normalizeAttachmentExtension,
  sanitizeAttachmentFilename,
} from '@/lib/agent-attachments/validate';
import {
  type AgentAttachment,
  type AgentAttachmentSubmissionPayload,
  type AgentAttachmentWire,
  buildSubmissionPayload,
  buildWirePayload,
  classifyUploadFailure,
  hasAnyFailedAttachment,
  hasAnyUnclaimedAttachment,
  isAnyAttachmentUploading,
} from '@/lib/agent-attachments/agent-attachment-types';
import {
  type AttachmentProgressStore,
  createAttachmentProgressStore,
} from '@/lib/agent-attachments/attachment-progress';
import { stripImageMetadata } from '@/lib/agent-attachments/strip-image-metadata';
import {
  type AttachmentPresignResult,
  describeTerminalReason,
  measureLocalSize,
  normalizeFilename,
  presignAttachments,
  releasePendingUploads,
  uploadOne,
} from '@/lib/agent-attachments/upload-task';
import {
  encodeLocalImage,
  type LocalImage,
  LocalImageError,
} from '@/lib/agent-attachments/local-image';
import { registerTempFile } from '@/lib/temp-file-registry';

// Re-export only the types consumers import from this module.
export type { AgentAttachment, AgentAttachmentSubmissionPayload, AgentAttachmentWire };

/** One-step chip reorder direction for the strip's accessible Move actions. */
export type AttachmentMoveDirection = 'left' | 'right';

export type AgentAttachmentCandidate = {
  name: string;
  uri: string;
  mimeType?: string;
  size?: number;
};

/**
 * How many local images are encoded at once when a message is sent. One decode
 * is already bounded to `AGENT_ATTACHMENT_IMAGE_MAX_EDGE`, so this is what keeps
 * the peak independent of how many photos the sender attached; two keeps a
 * multi-photo send from paying every encode in series.
 */
const CONCURRENT_LOCAL_READS = 2;

/**
 * How many selected images are decoded, stripped, and measured at once. Each
 * strip holds a bounded decoded bitmap, so this matches the local-read budget:
 * two overlaps multi-photo work without letting peak heap scale with selection.
 */
const CONCURRENT_IMAGE_STRIPS = 2;

type ProgressUploadAttempt = { id: string; active: boolean };

type ScheduledFrame = { cancel: () => void };

function scheduleProgressFrame(onFrame: () => void): ScheduledFrame {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: node tests may not define requestAnimationFrame
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(onFrame);
    return {
      cancel: () => {
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- cancelAnimationFrame ships with requestAnimationFrame
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(id);
        }
      },
    };
  }
  const id = setTimeout(onFrame, 0);
  return {
    cancel: () => {
      clearTimeout(id);
    },
  };
}

/**
 * Delete a cache-owned file after its upload is cancelled or its chip is
 * removed. A picker-provided URI is not owned by the app and is never deleted.
 * Best-effort: a failed delete is reported to Sentry and never surfaces as an
 * upload error.
 */
function deleteCacheOwnedFile(localUri: string): void {
  if (!localUri.startsWith(Paths.cache.uri)) {
    return;
  }
  try {
    const file = new File(localUri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    Sentry.captureException(new Error('Attachment cache file delete failed'), {
      tags: {
        'error.subsystem': 'agent-attachments',
        'error.operation': 'delete-cache-file',
      },
      extra: { cacheOwned: true },
      fingerprint: ['agent-attachments-delete-cache-file'],
    });
  }
}

/**
 * Run an async operation and swallow its rejection. Cancellation and release
 * are best-effort and must never surface as an unhandled rejection.
 */
async function runBestEffort(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch {
    // Best-effort operation: a failure leaves the 24-hour reaper to recover.
  }
}

/**
 * Delete the app-owned cache files of additions that never reach the composer
 * — a copied document or a stripped image the loop above already created and
 * registered. Every discard path (capacity overflow, stale generation,
 * unmount) goes through this one helper so the stated invariant — a chip that
 * never reaches the composer must not keep an app-owned cache file alive —
 * holds at each of them. The delete is cache-scoped and best-effort, so it is
 * safe to call after unmount.
 */
function deleteUncommittedOwnedFiles(chips: readonly AgentAttachment[]): void {
  for (const chip of chips) {
    if (chip.localFileOwned) {
      deleteCacheOwnedFile(chip.localUri);
    }
  }
}

/**
 * Compose the name stored on a chip (display, accessibility copy, and the
 * submission's `originalName`) from a picker- or part-supplied name.
 *
 * The raw name is sanitized before the normalized extension is applied, so a
 * standalone dot segment resolves to `file.bin` instead of a dotted variant,
 * and the composed value is sanitized once more so appending the extension
 * cannot push it past the sanitizer's byte budget.
 */
function storedAttachmentFilename(raw: string, extension: AgentAttachmentExtension): string {
  return sanitizeAttachmentFilename(normalizeFilename(sanitizeAttachmentFilename(raw), extension));
}

/** Build the chip for a classified candidate after its async strip (if any). */
function buildAttachmentChip(input: {
  candidate: AgentAttachmentCandidate;
  kind: AgentAttachment['kind'];
  extension: AgentAttachmentExtension;
  size: number;
  localUri: string;
  localFileOwned: boolean;
  metadataStripFailed: boolean;
  delivery: 'upload' | 'local';
}): AgentAttachment {
  const {
    candidate,
    kind,
    extension,
    size,
    localUri,
    localFileOwned,
    metadataStripFailed,
    delivery,
  } = input;
  const filename = storedAttachmentFilename(candidate.name, extension);
  // A strip-failed image is a terminal error chip: it never uploads, hides
  // Retry, and blocks Send/Start. A local image never uploads either, so its
  // chip is 'local' rather than 'pending'.
  let status: AgentAttachment['status'] = 'pending';
  if (metadataStripFailed) {
    status = 'error';
  } else if (delivery === 'local') {
    status = 'local';
  }
  return {
    id: Crypto.randomUUID(),
    filename,
    kind,
    extension,
    mimeType: mimeForExtension(extension),
    size,
    localUri,
    localFileOwned,
    metadataStripFailed: metadataStripFailed || undefined,
    status,
    error: metadataStripFailed ? i18n.t('chat.attachment.metadataStripFailed') : undefined,
    terminal: metadataStripFailed ? true : undefined,
    // A local image never uploads, so its chip shows no upload progress.
    progress: metadataStripFailed || delivery === 'local' ? null : 0,
  };
}

/** Announce that the composer holds its full complement of attachments. */
function announceComposerFull(): void {
  announcingToast.error(
    // i18n-dup-ok: 'agentChat.attachmentPicker.maxFilesAllowed_other' is this message's plural other category — the bare key carries that copy by i18next convention, so the family is one message, not two keys for the same copy.
    i18n.t('agentChat.attachmentPicker.maxFilesAllowed', {
      count: AGENT_ATTACHMENT_MAX_FILES,
      displayCount: formatNumber(AGENT_ATTACHMENT_MAX_FILES, i18n.language),
    })
  );
}

// A cloud-agent sandbox URL encodes the R2 key of a stored attachment:
//   file:///tmp/attachments/<sessionId>/<userId>/<messageUuid>/<filename>
// whose R2 key is `<userId>/cloud-agent/<messageUuid>/<filename>` (see
// services/cloud-agent-next/src/utils/attachment-download.ts). The last
// segment is the wire's remote filename.
const RESTORED_ATTACHMENT_URL = /^file:\/\/\/tmp\/attachments\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/;

// The optimistic cloud-agent file part's `url` encodes the original upload
// path and remote filename as `cloud-agent://<messageUuid>/<filename>`. The
// SDK has the upload `attachments.path` but not the userId, so the sandbox
// form above cannot be satisfied; this form is what
// `buildOptimisticFileParts` can produce and lets a cancel-restore recover
// both the filename and the messageUuid (the re-send wire's `path`).
const CLOUD_AGENT_RESTORE_URL = /^cloud-agent:\/\/([^/]+)\/([^/]+)$/;

// A presigned R2 GET URL (remote attachment parts) carries the object key in
// its path: `<endpoint>/<bucket>/<userId>/cloud-agent/<messageUuid>/<filename>`
// (see services/cloud-agent-next/src/utils/attachment-download.ts). Recover
// the message UUID and the remote filename from that path so a cancel-restore
// re-sends under the original upload path instead of the rotated one, and so
// the admission marker never carries the signed URL's query credentials.
const SIGNED_CLOUD_AGENT_URL = /\/cloud-agent\/([^/]+)\/([^/]+)$/;

type ResolvedRestoredAttachmentReference = {
  remoteKey: string;
  remoteFilename: string;
  messageUuid?: string;
};

/**
 * Derive the R2 object reference a restored file part points at. Restored
 * parts are already uploaded and linked, so the chip must be re-admitted on
 * the next send without a false "ready" chip that sends nothing. The remote
 * key is only an admission marker for an already-linked object (a release of a
 * non-pending key is a no-op server-side), so it never needs to be the raw
 * signed URL; the message UUID and remote filename are recovered from the
 * key's `/cloud-agent/<uuid>/<filename>` path segment instead.
 */
function resolveRestoredAttachmentReference(input: {
  filename?: string;
  url: string;
}): ResolvedRestoredAttachmentReference {
  const sandbox = RESTORED_ATTACHMENT_URL.exec(input.url);
  if (sandbox) {
    const userId = sandbox[2];
    const messageUuid = sandbox[3];
    const filename = sandbox[4];
    if (userId !== undefined && messageUuid !== undefined && filename !== undefined) {
      return {
        remoteKey: cloudAgentAttachmentKey({ userId, messageUuid, filename }),
        remoteFilename: filename,
        messageUuid,
      };
    }
  }
  const cloudRestore = CLOUD_AGENT_RESTORE_URL.exec(input.url);
  if (cloudRestore) {
    const messageUuid = cloudRestore[1];
    const filename = cloudRestore[2];
    if (messageUuid !== undefined && filename !== undefined) {
      return {
        remoteKey: input.url,
        remoteFilename: filename,
        messageUuid,
      };
    }
  }
  const withoutQueryHash = input.url.split(/[?#]/)[0] ?? input.url;
  const signed = SIGNED_CLOUD_AGENT_URL.exec(withoutQueryHash);
  if (signed) {
    const messageUuid = signed[1];
    const filename = signed[2];
    if (messageUuid !== undefined && filename !== undefined) {
      return {
        remoteKey: `cloud-agent/${messageUuid}/${filename}`,
        remoteFilename: filename,
        messageUuid,
      };
    }
  }
  const basename = /[^/]+$/.exec(withoutQueryHash)?.[0];
  const rawName = basename ?? input.filename ?? 'file';
  const extension = normalizeAttachmentExtension(rawName);
  return { remoteKey: input.url, remoteFilename: storedAttachmentFilename(rawName, extension) };
}

/**
 * Reduce any restored-part reference form (full R2 key, sandbox file URL,
 * `cloud-agent://` part, or presigned HTTPS URL) to one credential-free
 * identity. Two references with the same identity denote the same object, so a
 * displaced chip pointing at an object a restored part still references is
 * never released.
 */
function restoredReferenceIdentity(value: string): string {
  const withoutQueryHash = value.split(/[?#]/)[0] ?? value;
  const sandbox = RESTORED_ATTACHMENT_URL.exec(withoutQueryHash);
  if (sandbox) {
    const messageUuid = sandbox[3];
    const filename = sandbox[4];
    if (messageUuid !== undefined && filename !== undefined) {
      return `cloud-agent/${messageUuid}/${filename}`;
    }
  }
  const cloudRestore = CLOUD_AGENT_RESTORE_URL.exec(withoutQueryHash);
  if (cloudRestore) {
    const messageUuid = cloudRestore[1];
    const filename = cloudRestore[2];
    if (messageUuid !== undefined && filename !== undefined) {
      return `cloud-agent/${messageUuid}/${filename}`;
    }
  }
  const cloudKey = /(?:^|\/)([^/]+)\/cloud-agent\/([^/]+)\/([^/]+)$/.exec(withoutQueryHash);
  if (cloudKey) {
    const messageUuid = cloudKey[2];
    const filename = cloudKey[3];
    if (messageUuid !== undefined && filename !== undefined) {
      return `cloud-agent/${messageUuid}/${filename}`;
    }
  }
  return withoutQueryHash;
}

/**
 * Turn a displaced chip's admission marker into a release key that carries no
 * signed-URL credentials. Full R2 keys are kept as-is; a presigned HTTPS URL
 * with a `/cloud-agent/<uuid>/<filename>` tail is reduced to its canonical
 * `<userId>/cloud-agent/<uuid>/<filename>` object key. Any other URL or local
 * path is not an R2 object key and is skipped rather than sent to the release
 * endpoint.
 */
function releasableObjectKey(value: string): string | undefined {
  const withoutQueryHash = value.split(/[?#]/)[0] ?? value;
  if (withoutQueryHash === '') {
    return undefined;
  }
  // A `cloud-agent://` restored marker is an admission reference, not an R2 key.
  if (CLOUD_AGENT_RESTORE_URL.test(withoutQueryHash)) {
    return undefined;
  }
  const isHttpUrl = /^https?:\/\//i.test(withoutQueryHash);
  if (
    !isHttpUrl &&
    (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(withoutQueryHash) ||
      withoutQueryHash.startsWith('/') ||
      withoutQueryHash.startsWith('cloud-agent/'))
  ) {
    return undefined;
  }
  const cloudKey = /(?:^|\/)([^/]+)\/cloud-agent\/([^/]+)\/([^/]+)$/.exec(withoutQueryHash);
  if (cloudKey) {
    const userId = cloudKey[1];
    const messageUuid = cloudKey[2];
    const filename = cloudKey[3];
    if (userId !== undefined && messageUuid !== undefined && filename !== undefined) {
      return `${userId}/cloud-agent/${messageUuid}/${filename}`;
    }
  }
  if (isHttpUrl) {
    return undefined;
  }
  // Require a full R2 object key rather than a relative restored path. Legacy
  // keys with more than four segments remain releasable.
  const segments = withoutQueryHash.split('/');
  if (
    segments.length < 4 ||
    segments.some(segment => segment === '' || segment === '.' || segment === '..')
  ) {
    return undefined;
  }
  return withoutQueryHash;
}

type UseAgentAttachmentUploadOptions = {
  organizationId?: string;
  /**
   * `upload` sends each file to Cloud Agent storage. `local` accepts images
   * only, never leaves the device, and reads them at send time as bounded
   * base64 for a model the app talks to directly.
   */
  delivery?: 'upload' | 'local';
};

export type UploadPendingResult =
  | {
      ok: true;
      wire: AgentAttachmentWire | undefined;
      submission: AgentAttachmentSubmissionPayload | undefined;
      /** The images read for `local` delivery, in chip order. */
      images?: readonly LocalImage[];
    }
  | { ok: false };

type UseAgentAttachmentUploadReturn = {
  attachments: AgentAttachment[];
  /** Per-chip intermediate upload progress channel; mount its provider around the strip. */
  attachmentProgress: AttachmentProgressStore;
  addCandidates: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
  removeAttachment: (id: string) => void;
  retryAttachment: (id: string) => void;
  /** Move a chip one position left or right. No-op at the strip edges. */
  moveAttachment: (id: string, direction: AttachmentMoveDirection) => void;
  /** Move a chip from `fromIndex` to `toIndex` (drag reorder). No-op out of range. */
  reorderAttachments: (fromIndex: number, toIndex: number) => void;
  reset: () => void;
  /** Release every admitted-but-unsent key (leave/abandon). Never blocks or throws. */
  releaseUnclaimedUploads: () => void;
  /** Re-attach recoverable canceled-message file parts as already-uploaded chips. */
  restoreFileParts: (parts: readonly { filename?: string; mime: string; url: string }[]) => void;
  /** Clear chips for an optimistic send without deleting their local files. */
  clearOptimistic: () => void;
  /** Re-add chips after a failed optimistic send. */
  restoreChips: (chips: readonly AgentAttachment[]) => void;
  /** Rotate the upload path and submission messageUuid after a successful send. */
  commitSent: () => void;
  isUploading: boolean;
  hasFailedAttachments: boolean;
  hasUnclaimedAttachments: boolean;
  /** Upload every pending/retryable chip and return the payloads, or `{ ok: false }`. */
  uploadPending: () => Promise<UploadPendingResult>;
};

type UploadRunResult =
  | { id: string; failed: false; remoteFilename: string; remoteKey: string }
  | { id: string; failed: true };

type UploadAttemptController = {
  attempt: ProgressUploadAttempt;
  isCancelled: () => boolean;
  isLive: () => boolean;
  cleanup: () => void;
  setTask: (task: { cancel: () => void }) => void;
  onAdmitted: (key: string) => void;
  succeed: (key: string) => UploadRunResult;
  fail: (error: unknown) => UploadRunResult;
};

export function useAgentAttachmentUpload(
  options: UseAgentAttachmentUploadOptions = {}
): UseAgentAttachmentUploadReturn {
  const { organizationId, delivery = 'upload' } = options;
  const [attachments, setAttachments] = useState<AgentAttachment[]>([]);
  // Live mirror of `attachments` so `uploadPending` reads the current chip list
  // without waiting on a render. Written in every commit below.
  const attachmentsRef = useRef<AgentAttachment[]>([]);
  // Capacity claimed by `addCandidates` calls that have not committed yet. Read
  // together with `attachmentsRef.current` before the first await, so two
  // selections that overlap cannot both claim the same room. A generation bump
  // retires every claim of the previous generation at once.
  const addSlotsRef = useRef(0);
  const pathRef = useRef<string>(Crypto.randomUUID());
  const messageUuidRef = useRef<string>(Crypto.randomUUID());
  const isMountedRef = useRef<boolean>(true);
  // Row 3.3 stale-outcome guard. `liveIdsRef` mirrors the current attachment
  // ids, so an in-flight upload for a removed chip — or for any chip cleared by
  // a reset — is invalidated synchronously; the async completion never observes
  // a stale `attachments` closure. `generationRef` covers only the window
  // before ids exist: a reset while candidate measurement is in flight.
  const generationRef = useRef(0);
  const liveIdsRef = useRef<Set<string>>(new Set());
  // Cancel handles for in-flight uploads, keyed by attachment id. Each handle
  // cancels the upload task and deletes a cache-owned partial file. The entry
  // is removed when the upload settles (in `startUpload`'s finally) or when a
  // cancel runs. The modern task cancels synchronously, so a handle returns void.
  const cancelHandlesRef = useRef(
    new Map<
      string,
      { attempt: ProgressUploadAttempt; cancel: () => void; cancelTask: () => void }
    >()
  );
  // The current upload attempt per attachment id. Progress queued for an older
  // attempt (removed, retried, reset, or replaced) is fenced by this map.
  const activeAttemptsRef = useRef(new Map<string, ProgressUploadAttempt>());
  // Latest unpublished progress for every live attempt, flushed once per frame.
  const pendingProgressRef = useRef(new Map<ProgressUploadAttempt, number | null>());
  const progressFrameRef = useRef<ScheduledFrame | null>(null);
  const progressStoreRef = useRef<AttachmentProgressStore | null>(null);
  const progressStore =
    progressStoreRef.current ?? (progressStoreRef.current = createAttachmentProgressStore());

  const cancelUpload = useCallback((id: string) => {
    const handle = cancelHandlesRef.current.get(id);
    if (!handle) {
      return;
    }
    cancelHandlesRef.current.delete(id);
    try {
      handle.cancel();
    } catch {
      // Best-effort: a failed cancel must not block removal.
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const handles = cancelHandlesRef.current;
    const pendingProgress = pendingProgressRef.current;
    const activeAttempts = activeAttemptsRef.current;
    const store = progressStore;
    return () => {
      isMountedRef.current = false;
      // Invalidate the live ids before cancelling so a cancel-triggered
      // rejection in `uploadOne` is suppressed by the catch's `liveIdsRef`
      // guard: unmount must emit no toast and flip no state.
      liveIdsRef.current.clear();
      for (const id of handles.keys()) {
        cancelUpload(id);
      }
      pendingProgress.clear();
      progressFrameRef.current?.cancel();
      progressFrameRef.current = null;
      activeAttempts.clear();
      store.clear();
    };
  }, [cancelUpload, progressStore]);

  // Single commit point and the synchronous source of truth: the ref advances
  // here, before React renders, so a caller that reads the live list and then
  // commits does both against the same value. Every mutation in this hook goes
  // through this function, which keeps the ref and the state in one order.
  const commitAttachments = useCallback(
    (updater: (current: AgentAttachment[]) => AgentAttachment[]) => {
      const next = updater(attachmentsRef.current);
      if (next === attachmentsRef.current) {
        return;
      }
      attachmentsRef.current = next;
      // Derive the live-id set from the committed list so every path that
      // adds, restores, replaces, or clears chips stays in exact sync.
      liveIdsRef.current = new Set(next.map(item => item.id));
      setAttachments(next);
    },
    []
  );

  const updateAttachment = useCallback(
    (id: string, patch: Partial<AgentAttachment>) => {
      if (!isMountedRef.current) {
        return;
      }
      commitAttachments(current => {
        const change = { found: false };
        const next = current.map(item => {
          if (item.id !== id) {
            return item;
          }
          const keys = Object.keys(patch) as (keyof AgentAttachment)[];
          if (!keys.some(key => !Object.is(item[key], patch[key]))) {
            // Unchanged values keep both the chip and list references so an
            // idempotent update never triggers a render.
            return item;
          }
          change.found = true;
          return { ...item, ...patch };
        });
        // Keep the same array reference when the id is gone (removed or reset)
        // or every field already matches, so a stale async update cannot
        // replace the attachment list.
        return change.found ? next : current;
      });
    },
    [commitAttachments]
  );

  const retireAttempt = useCallback((attempt: ProgressUploadAttempt) => {
    attempt.active = false;
    pendingProgressRef.current.delete(attempt);
    if (activeAttemptsRef.current.get(attempt.id) === attempt) {
      activeAttemptsRef.current.delete(attempt.id);
    }
    if (pendingProgressRef.current.size === 0 && progressFrameRef.current !== null) {
      progressFrameRef.current.cancel();
      progressFrameRef.current = null;
    }
  }, []);

  const flushPendingProgress = useCallback(() => {
    const pending = pendingProgressRef.current;
    if (pending.size === 0) {
      return;
    }
    const updates = new Map<string, number | null>();
    for (const [attempt, progress] of pending) {
      if (attempt.active && activeAttemptsRef.current.get(attempt.id) === attempt) {
        updates.set(attempt.id, progress);
      }
    }
    pending.clear();
    if (updates.size === 0 || !isMountedRef.current) {
      return;
    }
    progressStore.publishBatch(updates);
  }, [progressStore]);

  const queueProgress = useCallback(
    (attempt: ProgressUploadAttempt, progress: number | null) => {
      if (!attempt.active || !isMountedRef.current) {
        return;
      }
      pendingProgressRef.current.set(attempt, progress);
      if (progressFrameRef.current !== null) {
        return;
      }
      progressFrameRef.current = scheduleProgressFrame(() => {
        progressFrameRef.current = null;
        flushPendingProgress();
      });
    },
    [flushPendingProgress]
  );

  const beginUploadAttempt = useCallback(
    (attachment: AgentAttachment): UploadAttemptController => {
      const attempt: ProgressUploadAttempt = { id: attachment.id, active: true };
      const previousAttempt = activeAttemptsRef.current.get(attachment.id);
      const previousHandle = cancelHandlesRef.current.get(attachment.id);
      if (previousHandle) {
        // Cancel the superseded task without deleting the file the new
        // attempt is about to upload, and never orphan its task handle.
        try {
          previousHandle.cancelTask();
        } catch {
          // Best-effort: a failed cancel must not block the replacement.
        }
      }
      if (previousAttempt) {
        retireAttempt(previousAttempt);
      }
      progressStore.delete(attachment.id);
      activeAttemptsRef.current.set(attachment.id, attempt);
      updateAttachment(attachment.id, {
        status: 'uploading',
        error: undefined,
        terminal: undefined,
        progress: 0,
      });
      // Register the cancel handle BEFORE the presign `await` so a
      // remove/reset/unmount during that window still deletes the
      // cache-owned file and blocks task creation after the signed URL
      // returns.
      let cancelled = false;
      let previousKey = attachment.remoteKey;
      let task: { cancel: () => void } | undefined = undefined;
      const cancelTask = () => {
        cancelled = true;
        retireAttempt(attempt);
        progressStore.delete(attachment.id);
        task?.cancel();
      };
      cancelHandlesRef.current.set(attachment.id, {
        attempt,
        cancelTask,
        cancel: () => {
          try {
            cancelTask();
          } finally {
            deleteCacheOwnedFile(attachment.localUri);
          }
        },
      });
      const isLive = () =>
        liveIdsRef.current.has(attachment.id) &&
        activeAttemptsRef.current.get(attachment.id) === attempt;
      const cleanup = () => {
        // The upload settled (success or failure): drop the cancel handle so a
        // later remove/reset does not try to cancel a finished task, but never
        // remove a newer attempt's handle for the same id.
        const handle = cancelHandlesRef.current.get(attachment.id);
        if (handle?.attempt === attempt) {
          cancelHandlesRef.current.delete(attachment.id);
        }
        retireAttempt(attempt);
      };
      return {
        attempt,
        isCancelled: () => cancelled,
        isLive,
        cleanup,
        setTask: nextTask => {
          task = nextTask;
        },
        onAdmitted: admittedKey => {
          if (!isLive()) {
            return;
          }
          // A retry after a rotated path presigns under a new key. Release the
          // prior pending row best-effort so it stops consuming quota until the
          // reaper would otherwise clear it.
          if (previousKey !== undefined && previousKey !== admittedKey) {
            const keyToRelease = previousKey;
            void runBestEffort(async () => {
              await releasePendingUploads({ organizationId, objectKeys: [keyToRelease] });
            });
          }
          previousKey = admittedKey;
          // Record the admitted key the moment the presign returns, so a
          // remove/leave that races the PUT still releases the pending ledger
          // row. `remoteFilename` is only set on success, so this pre-PUT key
          // never leaks into the wire payload.
          updateAttachment(attachment.id, { remoteKey: admittedKey });
        },
        succeed: key => {
          // Row 3.3 stale-outcome guard: a removed or reset upload must not
          // flip state or announce for the current composer. Ids are UUIDs, so
          // a cleared id can never come back. Unmount is suppressed separately
          // via `isMountedRef`.
          if (!isLive()) {
            return { id: attachment.id, failed: true };
          }
          // Retire this attempt first: queued progress must never land after
          // the terminal success state.
          retireAttempt(attempt);
          const remoteKey = key;
          const remoteFilename = key.split('/').at(-1) ?? '';
          updateAttachment(attachment.id, {
            status: 'uploaded',
            remoteFilename,
            remoteKey,
            progress: 1,
          });
          progressStore.delete(attachment.id);
          // Hook-owned success announcement (D19): the flip to terminal
          // success announces exactly once, and only while the composer is
          // still mounted. The chip is presentational and never announces.
          // `announceForA11y` swallows native failures, so it can never enter
          // the upload catch and turn success into a failure toast.
          if (isMountedRef.current) {
            announceForA11y(i18n.t('chat.attachment.announceUploaded'));
          }
          return { id: attachment.id, failed: false, remoteFilename, remoteKey };
        },
        fail: error => {
          if (!isLive()) {
            return { id: attachment.id, failed: true };
          }
          // Retire this attempt first: queued progress must never land after
          // the terminal failure state.
          retireAttempt(attempt);
          const { retryable, reason } = classifyUploadFailure(error);
          updateAttachment(attachment.id, {
            status: 'error',
            error: retryable ? reason : describeTerminalReason(reason),
            terminal: !retryable,
            progress: null,
          });
          progressStore.delete(attachment.id);
          // Single announced toast per failed chip (D19). Terminal surfaces
          // its own chip copy so the toast only needs to echo the same intent.
          announcingToast.error(retryable ? reason : describeTerminalReason(reason));
          return { id: attachment.id, failed: true };
        },
      };
    },
    [organizationId, progressStore, retireAttempt, updateAttachment]
  );

  const runUploadTransfer = useCallback(
    async (input: {
      attachment: AgentAttachment;
      path: string;
      controller: UploadAttemptController;
      presigned?: { signedUrl: string; key: string };
    }): Promise<UploadRunResult> => {
      const { attachment, path, controller, presigned } = input;
      try {
        const { key } = await uploadOne({
          organizationId,
          attachmentId: attachment.id,
          path,
          extension: attachment.extension,
          contentType: attachment.mimeType,
          contentLength: attachment.size,
          localUri: attachment.localUri,
          ...(presigned ? { presigned } : {}),
          onProgress: progress => {
            queueProgress(controller.attempt, progress);
          },
          onTask: controller.setTask,
          onAdmitted: controller.onAdmitted,
          isCancelled: controller.isCancelled,
        });
        return controller.succeed(key);
      } catch (error) {
        return controller.fail(error);
      } finally {
        controller.cleanup();
      }
    },
    [organizationId, queueProgress]
  );

  const startUpload = useCallback(
    (attachment: AgentAttachment, path: string): Promise<UploadRunResult> => {
      const controller = beginUploadAttempt(attachment);
      return runUploadTransfer({ attachment, path, controller });
    },
    [beginUploadAttempt, runUploadTransfer]
  );

  // Uploads several chips together: registers every cancel handle and marks
  // every chip uploading before awaiting one batch presign, then runs the
  // native PUT transfers with the returned URLs. A refusal fails only its own
  // chip, and a chip cancelled during the presign round-trip releases its
  // admitted key best-effort.
  const startUploads = useCallback(
    async (chips: AgentAttachment[], path: string): Promise<UploadRunResult[]> => {
      if (chips.length === 0) {
        return [];
      }
      if (chips.length === 1) {
        const only = chips[0];
        return only ? [await startUpload(only, path)] : [];
      }
      const controllers = chips.map(chip => ({
        chip,
        controller: beginUploadAttempt(chip),
      }));
      let presigned: AttachmentPresignResult[] = [];
      try {
        presigned = await presignAttachments({
          organizationId,
          attachments: chips.map(chip => ({
            attachmentId: chip.id,
            path,
            extension: chip.extension,
            contentType: chip.mimeType,
            contentLength: chip.size,
          })),
        });
      } catch (error) {
        return controllers.map(({ controller }) => {
          const result = controller.fail(error);
          controller.cleanup();
          return result;
        });
      }

      const resultById = new Map(presigned.map(result => [result.attachmentId, result]));
      const cancelledKeys: string[] = [];
      const runs = controllers.map(({ chip, controller }, index) => {
        const result = resultById.get(chip.id) ?? presigned[index];
        if (controller.isCancelled() || !controller.isLive()) {
          if (result?.ok) {
            cancelledKeys.push(result.key);
          }
          controller.cleanup();
          return Promise.resolve<UploadRunResult>({ id: chip.id, failed: true });
        }
        if (!result) {
          const failed = controller.fail(new Error('Attachment presign failed'));
          controller.cleanup();
          return Promise.resolve(failed);
        }
        if (!result.ok) {
          const error = Object.assign(new Error(result.error.message), {
            data: { code: result.error.code, message: result.error.message },
          });
          const failed = controller.fail(error);
          controller.cleanup();
          return Promise.resolve(failed);
        }
        return runUploadTransfer({
          attachment: chip,
          path,
          controller,
          presigned: {
            signedUrl: result.signedUrl,
            key: result.key,
          },
        });
      });

      if (cancelledKeys.length > 0) {
        void runBestEffort(async () => {
          await releasePendingUploads({ organizationId, objectKeys: cancelledKeys });
        });
      }
      return Promise.all(runs);
    },
    [beginUploadAttempt, organizationId, runUploadTransfer, startUpload]
  );

  // Adds the candidates whose capacity the caller already claimed. Split from
  // `addCandidates` so the claim is released in one place whatever this work
  // does: rejected candidates, a stale generation, or a committed selection.
  const commitClaimedCandidates = useCallback(
    async (
      accepted: AgentAttachmentCandidate[],
      generation: number,
      selection: { selectedTotal: number; capacityTruncated: boolean }
    ): Promise<void> => {
      // We pre-classify synchronously; the *measured* size comes from
      // `getInfoAsync`. Candidates that the picker reports as zero-size
      // (common on iOS) are re-measured before the size/empty rule fires.
      const measured = await Promise.all(
        accepted.map(async candidate => {
          const measuredSize = await measureLocalSize(candidate.uri);
          const size = measuredSize ?? candidate.size ?? 0;
          return { candidate, size };
        })
      );

      // Row 3.3 stale-outcome guard: a reset while measurement is pending
      // invalidates the captured generation, so the continuation must not
      // classify, add, or start uploads for the previous composer session.
      if (generationRef.current !== generation || !isMountedRef.current) {
        return;
      }

      // Classify and emit rejection toasts synchronously in selection order
      // before any image strip starts. Documents already have their final
      // chip; upload-delivery images queue for the bounded strip pool below.
      // Local-delivery images never upload and are encoded to bounded JPEG at
      // send time, where the JPEG re-encode drops metadata, so they become
      // chips directly and skip the selection-time native strip pass.
      const slots: (AgentAttachment | undefined)[] = measured.map(() => undefined);
      const pendingImages: {
        index: number;
        candidate: AgentAttachmentCandidate;
        extension: AgentAttachmentExtension;
        size: number;
      }[] = [];
      for (const [index, { candidate, size }] of measured.entries()) {
        const classified = classifyAttachment({ name: candidate.name, size });
        if (!classified.ok) {
          announcingToast.error(describeClassificationFailure(classified.reason));
        } else if (delivery === 'local' && classified.kind !== 'image') {
          announcingToast.error(i18n.t('agentChat.composer.imagesOnly'));
        } else if (classified.kind === 'image') {
          if (delivery === 'local') {
            slots[index] = buildAttachmentChip({
              candidate,
              kind: 'image',
              extension: classified.extension,
              size: classified.size,
              localUri: candidate.uri,
              localFileOwned: false,
              metadataStripFailed: false,
              delivery,
            });
          } else {
            pendingImages.push({
              index,
              candidate,
              extension: classified.extension,
              size: classified.size,
            });
          }
        } else {
          // Documents come from `copyToCacheDirectory`, so the app owns the file.
          slots[index] = buildAttachmentChip({
            candidate,
            kind: classified.kind,
            extension: classified.extension,
            size: classified.size,
            localUri: candidate.uri,
            localFileOwned: true,
            metadataStripFailed: false,
            delivery,
          });
        }
      }

      const stripImage = async (item: (typeof pendingImages)[number]): Promise<void> => {
        const { index, candidate, extension, size } = item;
        // Strip EXIF/GPS/maker notes before measuring so `size` reflects
        // the stripped file. A failure marks the chip so the composer can
        // warn; the original URI is never used as an attachment.
        const stripped = await stripImageMetadata(candidate.uri, extension);
        let ext = extension;
        let localUri = candidate.uri;
        let finalSize = size;
        let localFileOwned = false;
        let metadataStripFailed = false;
        if (stripped.ok) {
          ext = stripped.extension;
          localUri = stripped.uri;
          localFileOwned = true;
          // The stripped copy is a new app-owned cache file the picker did
          // not register. Register it so logout's reapTempFiles({ all:
          // true }) deletes it; the original candidate.uri stays registered
          // separately and is also reaped (or left for the picker).
          registerTempFile(stripped.uri);
          const strippedSize = await measureLocalSize(stripped.uri);
          finalSize = strippedSize !== null && strippedSize > 0 ? strippedSize : finalSize;
        } else {
          metadataStripFailed = true;
        }
        slots[index] = buildAttachmentChip({
          candidate,
          kind: 'image',
          extension: ext,
          size: finalSize,
          localUri,
          localFileOwned,
          metadataStripFailed,
          delivery,
        });
      };

      // Bounded worker pool: at most CONCURRENT_IMAGE_STRIPS strips (and their
      // stripped-file measures) run at once. Only upload-delivery images queue
      // here; local-delivery images are encoded once at send. A reset bumps the
      // generation or unmount clears isMountedRef, so workers stop dequeuing remaining queued
      // images; already in-flight strips still finish and their app-owned
      // outputs are deleted by the stale-generation check below.
      let nextImage = 0;
      const drainImages = async (): Promise<void> => {
        while (nextImage < pendingImages.length) {
          if (generationRef.current !== generation || !isMountedRef.current) {
            return;
          }
          const item = pendingImages[nextImage];
          nextImage += 1;
          if (item !== undefined) {
            // eslint-disable-next-line no-await-in-loop -- a worker takes its next image only after this strip ends, which is the bound
            await stripImage(item);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENT_IMAGE_STRIPS, pendingImages.length) }, drainImages)
      );

      const additions = slots.filter((chip): chip is AgentAttachment => chip !== undefined);
      if (additions.length === 0) {
        return;
      }
      // Re-check the generation after the async strip pool: a reset during
      // that window must drop the additions — and delete the app-owned cache
      // copies the pool already created, exactly like a capacity drop.
      // eslint-disable-next-line typescript-eslint/no-unnecessary-condition -- isMountedRef flips to false in the unmount cleanup, which can run during the awaited strip/measure work
      if (generationRef.current !== generation || !isMountedRef.current) {
        deleteUncommittedOwnedFiles(additions);
        return;
      }
      // The room is recomputed against the live list, because a removal, a
      // restore, or a reset during the awaited work moved it. The following
      // commit runs synchronously against that same list, so only the kept
      // chips are registered and uploaded: an excess candidate never presigns.
      const room = Math.max(0, AGENT_ATTACHMENT_MAX_FILES - attachmentsRef.current.length);
      const kept = additions.slice(0, room);
      deleteUncommittedOwnedFiles(additions.slice(kept.length));
      if (kept.length === 0) {
        // The strip filled while this selection was measuring, so nothing
        // fits. Say so with the full-composer message instead of dropping the
        // selection silently.
        announceComposerFull();
        return;
      }
      commitAttachments(current => [...current, ...kept]);
      // Capacity, not classification, is what this warning reports: it fires
      // only when the selection did not fit, and names the count that did.
      // The admitted count selects the plural category, because that is the
      // numeral a catalog's own grammar inflects the warning's noun on
      // ("1 of 2 files", French "Ajout de 1 fichier …"). The total the user
      // selected is interpolated beside it, and English carries the plural
      // noun in every category, so the sentence still reads "1 of 2 files".
      // i18n-dup-ok: 'agentChat.attachmentPicker.onlyAddingFiles_one' and 'agentChat.attachmentPicker.onlyAddingFiles_other' are this counted message's plural categories, not two keys for one string — English reads the same at every count, but fr and zu inflect the one-form, so the family stays.
      if (selection.capacityTruncated || kept.length < additions.length) {
        announcingToast.warning(
          i18n.t('agentChat.attachmentPicker.onlyAddingFiles', {
            count: kept.length,
            accepted: formatNumber(kept.length, i18n.language),
            total: formatNumber(selection.selectedTotal, i18n.language),
            max: formatNumber(AGENT_ATTACHMENT_MAX_FILES, i18n.language),
          })
        );
      }
      // Upload-delivery images and documents upload at selection time. A
      // multi-file selection presigns once through the batch mutation; a
      // single file keeps the single-file mutation path. Both are
      // fire-and-forget: every chip flips to `uploading` synchronously, and
      // success/error states already exist in that path. A strip-failed or
      // local-delivery image never uploads.
      const toStart = kept.filter(
        addition => addition.metadataStripFailed !== true && delivery === 'upload'
      );
      if (toStart.length > 0) {
        void startUploads(toStart, pathRef.current);
      }
    },
    [commitAttachments, delivery, startUploads]
  );

  const addCandidates = useCallback(
    async (candidates: AgentAttachmentCandidate[]) => {
      if (candidates.length === 0) {
        return;
      }
      const generation = generationRef.current;
      // Claim capacity against the live list plus the slots adds that have not
      // committed yet still hold. The claim happens before the first await, so
      // an overlapping selection sees it; `canAddAttachments` both rejects a
      // full composer and reports how many of this selection fit.
      const limit = canAddAttachments(
        attachmentsRef.current.length + addSlotsRef.current,
        candidates.length
      );
      if (!limit.ok) {
        announceComposerFull();
        return;
      }
      const accepted = candidates.slice(0, limit.acceptedCount);
      addSlotsRef.current += accepted.length;
      try {
        // The commit reports the truncation once it knows which chips actually
        // fit, so the user never sees a count the strip does not hold.
        await commitClaimedCandidates(accepted, generation, {
          selectedTotal: candidates.length,
          capacityTruncated: limit.truncated === true,
        });
      } finally {
        // Release only this add's own claim: a generation bump already retired
        // every older claim, and a newer add's claim must stay untouched.
        if (generationRef.current === generation) {
          addSlotsRef.current -= accepted.length;
        }
      }
    },
    [commitClaimedCandidates]
  );

  const removeAttachment = useCallback(
    (id: string) => {
      cancelUpload(id);
      progressStore.delete(id);
      const chip = attachmentsRef.current.find(item => item.id === id);
      if (chip?.localFileOwned) {
        deleteCacheOwnedFile(chip.localUri);
      }
      // Release the admitted pending-ledger row (if the presign already
      // admitted one) so the removed chip stops consuming the quota.
      const remoteKey = chip?.remoteKey;
      if (remoteKey !== undefined) {
        void runBestEffort(async () => {
          await releasePendingUploads({ organizationId, objectKeys: [remoteKey] });
        });
      }
      commitAttachments(current => current.filter(item => item.id !== id));
    },
    [cancelUpload, commitAttachments, organizationId, progressStore]
  );

  const reorderAttachments = useCallback(
    (fromIndex: number, toIndex: number) => {
      commitAttachments(current => {
        if (
          fromIndex === toIndex ||
          fromIndex < 0 ||
          fromIndex >= current.length ||
          toIndex < 0 ||
          toIndex >= current.length
        ) {
          // Keep the same array reference on an out-of-range move so a stale
          // drag continuation cannot replace the attachment list.
          return current;
        }
        const next = [...current];
        const [moved] = next.splice(fromIndex, 1);
        if (moved === undefined) {
          return current;
        }
        next.splice(toIndex, 0, moved);
        return next;
      });
    },
    [commitAttachments]
  );

  const moveAttachment = useCallback(
    (id: string, direction: AttachmentMoveDirection) => {
      commitAttachments(current => {
        const fromIndex = current.findIndex(item => item.id === id);
        if (fromIndex === -1) {
          return current;
        }
        const toIndex = direction === 'left' ? fromIndex - 1 : fromIndex + 1;
        if (toIndex < 0 || toIndex >= current.length) {
          // Edge clamp: the first/last chip stays put instead of wrapping.
          return current;
        }
        const next = [...current];
        const [moved] = next.splice(fromIndex, 1);
        if (moved === undefined) {
          return current;
        }
        next.splice(toIndex, 0, moved);
        return next;
      });
    },
    [commitAttachments]
  );

  const retryAttachment = useCallback(
    (id: string) => {
      // Read the live list so a stale or repeated Retry callback sees the
      // current status instead of the render it was created in.
      const attachment = attachmentsRef.current.find(item => item.id === id);
      if (!attachment || attachment.terminal || attachment.status !== 'error') {
        // Terminal chips have no retry affordance, and only an error chip is
        // retryable: `startUpload` synchronously marks the chip uploading, so
        // a second Retry tap bails here instead of starting an overlapping
        // attempt.
        return;
      }
      // Retry in place: the pending-upload ledger refreshes a matching pending
      // row for the same user, message, attachment and extension, preserving
      // its key and exempting it from duplicate quota counts. Releasing first
      // would add an extra round trip and could create a fresh row while the
      // released row still counts against the quota. The prior key stays on
      // the chip until a new admission supplies its authoritative key.
      void startUpload(attachment, pathRef.current);
    },
    [startUpload]
  );

  const reset = useCallback(() => {
    // Invalidate the generation before clearing state so a pending
    // candidate-measurement continuation observes the new generation
    // and drops its candidates instead of adding them post-reset.
    generationRef.current += 1;
    // Every claim taken before the bump belongs to a retired add, so the
    // composer starts a new message with its full capacity.
    addSlotsRef.current = 0;
    for (const id of liveIdsRef.current) {
      cancelUpload(id);
    }
    for (const chip of attachmentsRef.current) {
      if (chip.localFileOwned) {
        deleteCacheOwnedFile(chip.localUri);
      }
    }
    progressStore.clear();
    commitAttachments(() => []);
    pathRef.current = Crypto.randomUUID();
    messageUuidRef.current = Crypto.randomUUID();
  }, [cancelUpload, commitAttachments, progressStore]);

  // Release every admitted-but-unsent key on leave/abandon. Fire-and-forget:
  // a failed release just leaves the row for the 24-hour reaper. Deliberately
  // does NOT clear state or cancel — the screen unmount cleanup owns that — so
  // a discard whose clear step fails keeps the composer intact for a retry.
  const releaseUnclaimedUploads = useCallback(() => {
    const admittedKeys = attachmentsRef.current
      .map(chip => chip.remoteKey)
      .filter((key): key is string => key !== undefined);
    if (admittedKeys.length === 0) {
      return;
    }
    void runBestEffort(async () => {
      await releasePendingUploads({ organizationId, objectKeys: admittedKeys });
    });
  }, [organizationId]);

  /**
   * Reads every chip as a bounded image. A chip that cannot be read, or stays
   * too large after scaling, becomes a terminal error chip and blocks the send.
   */
  const readLocalImages = useCallback(async (): Promise<UploadPendingResult> => {
    const chips = attachmentsRef.current;
    if (chips.some(chip => chip.status === 'error')) {
      return { ok: false };
    }
    const readOne = async (chip: AgentAttachment): Promise<LocalImage | null> => {
      try {
        return await encodeLocalImage(chip.localUri);
      } catch (error) {
        const key =
          error instanceof LocalImageError && error.reason === 'tooLarge'
            ? 'agentChat.composer.imageTooLarge'
            : 'agentChat.composer.imageUnreadable';
        updateAttachment(chip.id, {
          status: 'error',
          error: i18n.t(key),
          terminal: true,
          progress: null,
        });
        announcingToast.error(i18n.t(key));
        return null;
      }
    };
    // Each read holds a decoded image, so reading the whole strip at once made
    // the peak scale with the photo count. Every chip is still attempted and
    // results land at their chip's index, so order and failures are unchanged.
    const read: (LocalImage | null)[] = chips.map(() => null);
    let next = 0;
    const drain = async (): Promise<void> => {
      while (next < chips.length) {
        const index = next;
        next += 1;
        const chip = chips[index];
        if (chip !== undefined) {
          // eslint-disable-next-line no-await-in-loop -- a worker takes its next chip only after this read ends, which is the bound
          read[index] = await readOne(chip);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENT_LOCAL_READS, chips.length) }, drain)
    );
    const images = read.filter(image => image !== null);
    return images.length === chips.length
      ? { ok: true, wire: undefined, submission: undefined, images }
      : { ok: false };
  }, [updateAttachment]);

  const uploadPending = useCallback(async (): Promise<UploadPendingResult> => {
    if (delivery === 'local') {
      return readLocalImages();
    }
    const chips = attachmentsRef.current;
    // A failed chip (retryable or terminal) blocks the send: the user must
    // retry or remove it through the chip affordance, never re-upload at send.
    if (chips.some(chip => chip.status === 'error')) {
      return { ok: false };
    }
    // An in-flight upload (e.g. a selection-time upload still running) blocks.
    if (chips.some(chip => chip.status === 'uploading')) {
      return { ok: false };
    }
    // Documents now upload at selection time, so a still-`pending` chip is the
    // rare one whose fire-and-forget start has not begun; upload it here. A
    // multi-chip send presigns the batch in one mutation.
    const toUpload = chips.filter(chip => chip.status === 'pending');
    const results = await startUploads(toUpload, pathRef.current);
    if (results.some(result => result.failed)) {
      return { ok: false };
    }

    // Build the uploaded set in chip order from the locally collected results
    // plus already-uploaded chips (e.g. a prior retry), NOT from React state.
    const resultById = new Map(
      results
        .filter((r): r is Extract<UploadRunResult, { failed: false }> => !r.failed)
        .map(r => [r.id, r])
    );
    const uploaded: AgentAttachment[] = [];
    for (const chip of chips) {
      if (
        chip.status === 'uploaded' &&
        chip.remoteFilename !== undefined &&
        chip.remoteKey !== undefined
      ) {
        uploaded.push(chip);
      } else {
        const result = resultById.get(chip.id);
        if (result) {
          uploaded.push({
            ...chip,
            status: 'uploaded',
            remoteFilename: result.remoteFilename,
            remoteKey: result.remoteKey,
            progress: 1,
          });
        }
      }
    }

    const wire = buildWirePayload(uploaded, pathRef.current);
    const submission = buildSubmissionPayload(uploaded, pathRef.current, messageUuidRef.current);
    return { ok: true, wire, submission };
  }, [delivery, readLocalImages, startUploads]);

  const isUploading = isAnyAttachmentUploading(attachments);
  const hasFailedAttachments = hasAnyFailedAttachment(attachments);
  const hasUnclaimedAttachments = hasAnyUnclaimedAttachment(attachments);

  // Re-attach the recoverable file parts of a canceled queued message as
  // already-uploaded chips (their remote objects already exist). A file part
  // without a URL is not recoverable and is skipped.
  const restoreFileParts = useCallback(
    (parts: readonly { filename?: string; mime: string; url: string }[]) => {
      const recoverable = parts.filter(part => part.url !== '');
      if (recoverable.length === 0) {
        return;
      }
      // All restored parts come from one canceled message, so they share one
      // message UUID. Point the current upload path at that UUID so the next
      // send's wire `{path, files}` addresses the existing R2 objects instead
      // of the rotated path (`commitSent` advanced it after the prior send).
      const firstPart = recoverable[0];
      if (firstPart === undefined) {
        return;
      }
      const firstReference = resolveRestoredAttachmentReference(firstPart);
      if (firstReference.messageUuid !== undefined) {
        pathRef.current = firstReference.messageUuid;
        messageUuidRef.current = firstReference.messageUuid;
      }
      const additions: AgentAttachment[] = recoverable.map(part => {
        const rawName = part.filename ?? 'file';
        const extension = normalizeAttachmentExtension(rawName);
        const filename = storedAttachmentFilename(rawName, extension);
        const kind = attachmentKindForExtension(extension);
        const { remoteKey, remoteFilename } = resolveRestoredAttachmentReference(part);
        return {
          id: Crypto.randomUUID(),
          filename,
          remoteFilename,
          remoteKey,
          kind,
          extension,
          mimeType:
            part.mime !== ''
              ? (part.mime as AgentAttachment['mimeType'])
              : mimeForExtension(extension),
          size: 0,
          localUri: part.url,
          localFileOwned: false,
          status: 'uploaded',
          progress: null,
        };
      });
      // Snapshot the displaced chips' admitted keys before replacing the live
      // list. Uploaded, failed, and pre-PUT in-flight chips all recorded their
      // admitted key on `remoteKey`; discard any key whose object a restored
      // part still references, and never send signed-URL credentials.
      const restoredIdentities = new Set(
        additions.map(addition => restoredReferenceIdentity(addition.remoteKey ?? ''))
      );
      const discardedKeys: string[] = [];
      const seenDiscardedKeys = new Set<string>();
      for (const chip of attachmentsRef.current) {
        const releaseKey =
          chip.remoteKey === undefined ? undefined : releasableObjectKey(chip.remoteKey);
        if (
          releaseKey !== undefined &&
          !restoredIdentities.has(restoredReferenceIdentity(releaseKey)) &&
          !seenDiscardedKeys.has(releaseKey)
        ) {
          seenDiscardedKeys.add(releaseKey);
          discardedKeys.push(releaseKey);
        }
      }
      // Restore replaces the current chips: the restored set is the canceled
      // message's own file parts, so it already sits at or under the max-file
      // cap and a merge with the occupied composer's chips would both overrun
      // the cap and send the wrong file set. Replacing also discards any
      // occupied-composer chips still uploading, so invalidate them exactly
      // like `reset`/`clearOptimistic`: a stale async completion must not
      // announce/toast or re-append a chip the user no longer sees.
      generationRef.current += 1;
      // The replaced chips retire every claim taken before the bump.
      addSlotsRef.current = 0;
      for (const id of liveIdsRef.current) {
        cancelUpload(id);
      }
      progressStore.clear();
      commitAttachments(() => additions);
      // Release the displaced pending rows in one best-effort batch so they
      // stop consuming the account bound before their leases expire. A failed
      // release leaves them for the 24-hour reaper and never blocks restore.
      if (discardedKeys.length > 0) {
        void runBestEffort(async () => {
          await releasePendingUploads({ organizationId, objectKeys: discardedKeys });
        });
      }
    },
    [cancelUpload, commitAttachments, organizationId, progressStore]
  );

  // Optimistic-send chip clear: like `reset` but keeps the local cache files
  // so a transport failure can restore the same chips. Orphaned files on a
  // successful send are reclaimed by the temp-file reaper. The path is NOT
  // rotated here: the files were already uploaded under the current path, so a
  // failed-send restore must retry them under that same path. A genuinely new
  // message starts only on `reset`.
  const clearOptimistic = useCallback(() => {
    generationRef.current += 1;
    // The cleared chips retire every claim taken before the bump.
    addSlotsRef.current = 0;
    for (const id of liveIdsRef.current) {
      cancelUpload(id);
    }
    progressStore.clear();
    commitAttachments(() => []);
  }, [cancelUpload, commitAttachments, progressStore]);

  // Re-add chips after a failed optimistic send (restore recoverable attachments).
  // Clamped to the composer's capacity like `addCandidates`: the restored set
  // normally lands in the list `clearOptimistic` just emptied, and any excess is
  // dropped rather than overfilling the strip.
  const restoreChips = useCallback(
    (chips: readonly AgentAttachment[]) => {
      if (chips.length === 0) {
        return;
      }
      const room = Math.max(0, AGENT_ATTACHMENT_MAX_FILES - attachmentsRef.current.length);
      const kept = chips.slice(0, room);
      if (kept.length === 0) {
        return;
      }
      commitAttachments(current => [...current, ...kept]);
    },
    [commitAttachments]
  );

  // Rotate the upload path and submission messageUuid after a successful send.
  // `clearOptimistic` deliberately does NOT rotate (a failed-send restore must
  // retry under the original path); only a completed send starts a genuinely
  // new message, so the next upload presigns fresh UUIDs.
  const commitSent = useCallback(() => {
    pathRef.current = Crypto.randomUUID();
    messageUuidRef.current = Crypto.randomUUID();
  }, []);

  return useMemo(
    () => ({
      attachments,
      attachmentProgress: progressStore,
      addCandidates,
      removeAttachment,
      retryAttachment,
      moveAttachment,
      reorderAttachments,
      reset,
      releaseUnclaimedUploads,
      restoreFileParts,
      clearOptimistic,
      restoreChips,
      commitSent,
      isUploading,
      hasFailedAttachments,
      hasUnclaimedAttachments,
      uploadPending,
    }),
    [
      attachments,
      progressStore,
      addCandidates,
      removeAttachment,
      retryAttachment,
      moveAttachment,
      reorderAttachments,
      reset,
      releaseUnclaimedUploads,
      restoreFileParts,
      clearOptimistic,
      restoreChips,
      commitSent,
      isUploading,
      hasFailedAttachments,
      hasUnclaimedAttachments,
      uploadPending,
    ]
  );
}
