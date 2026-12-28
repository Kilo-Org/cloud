import { decodeCodeReviewStreamEvent } from '@kilocode/app-shared/code-review';
import { type CloudAgentEvent } from '@kilocode/cloud-agent-sdk';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { dateTimeFormat } from '@/lib/intl-cache';
import { parseTimestamp } from '@/lib/utils';
import { type TFunction } from 'i18next';

export type GetSessionMessagesResult =
  inferRouterOutputs<MobileRouter>['codeReviews']['getSessionMessages'];
type SessionMessageEntry = Extract<GetSessionMessagesResult, { success: true }>['entries'][number];

/**
 * A flat transcript row for the spectator view. Shares wire decoding with web
 * through `@kilocode/app-shared/code-review` and owns only its localization.
 */
export type SpectatorRow = {
  key?: string;
  timestamp: string;
  message: string;
  content?: string;
  eventType: string;
};

/**
 * Accumulate rows across batches, keeping the key-to-index map in sync so each
 * batch only touches its own rows instead of rebuilding the index over the
 * whole transcript. Each `append` returns a fresh array snapshot; the internal
 * array is mutated in place and never exposed.
 */
export type SpectatorRowAccumulator = {
  append: (batch: readonly SpectatorRow[]) => SpectatorRow[];
};

export function createSpectatorRowAccumulator(
  initial: readonly SpectatorRow[] = []
): SpectatorRowAccumulator {
  const rows = [...initial];
  const indexByKey = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (row.key !== undefined) {
      indexByKey.set(row.key, index);
    }
  }
  return {
    append: batch => {
      for (const next of batch) {
        const index = next.key === undefined ? undefined : indexByKey.get(next.key);
        if (index === undefined) {
          if (next.key !== undefined) {
            indexByKey.set(next.key, rows.length);
          }
          rows.push(next);
        } else {
          rows[index] = next;
        }
      }
      return [...rows];
    },
  };
}

/**
 * Append a batch of rows. A keyed row replaces the row with the same key; an
 * unkeyed row is always appended. One pass over the batch keeps a stream replay
 * of thousands of events linear.
 */
export function appendSpectatorRows(
  rows: readonly SpectatorRow[],
  batch: readonly SpectatorRow[]
): SpectatorRow[] {
  return createSpectatorRowAccumulator(rows).append(batch);
}

const streamEventMessageKeys = new Map<string, string>([
  ['started', 'codeReviewer.reviewDetail.executionStarted'],
  ['complete', 'codeReviewer.reviewDetail.reviewCompleted'],
  ['interrupted', 'codeReviewer.reviewDetail.reviewInterrupted'],
]);

/** Map a live cloud-agent stream event to a localized transcript row. */
export function toSpectatorRow(event: CloudAgentEvent, t: TFunction): SpectatorRow | null {
  const decoded = decodeCodeReviewStreamEvent(event);
  if (!decoded) {
    return null;
  }
  const { timestamp } = decoded;

  switch (decoded.kind) {
    case 'lifecycle': {
      const messageKey = streamEventMessageKeys.get(decoded.eventType);
      if (messageKey === undefined) {
        return null;
      }
      return { timestamp, message: t(messageKey), eventType: decoded.eventType };
    }
    case 'error': {
      const errorMsg = decoded.message ?? t('codeReviewer.reviewDetail.anErrorOccurred');
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.errorWithMessage', { message: errorMsg }),
        eventType: 'error',
      };
    }
    case 'status': {
      if (decoded.status === 'idle') {
        return {
          timestamp,
          message: t('codeReviewer.reviewDetail.agentIdle'),
          eventType: 'status',
        };
      }
      if (decoded.status === 'busy') {
        return {
          timestamp,
          message: t('codeReviewer.reviewDetail.agentWorking'),
          eventType: 'status',
        };
      }
      // The frame's status token has no declared vocabulary, so the row
      // announces a localized state rather than a wire word inside translated
      // copy; `session.status` maps its own two states the same way.
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.statusWithValue', { status: t('common.unknown') }),
        eventType: 'status',
      };
    }
    case 'tool': {
      if (decoded.failed) {
        return {
          timestamp,
          message: t('codeReviewer.reviewDetail.toolNameError', { name: decoded.toolName }),
          content: decoded.detail,
          eventType: 'error',
          key: decoded.key,
        };
      }
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.toolName', { name: decoded.toolName }),
        content: decoded.detail,
        eventType: 'tool',
        key: decoded.key,
      };
    }
    case 'text': {
      // Canonical stream text parts carry no `state` field while the review
      // runs (only `time`), so gating on a completed status dropped every
      // assistant-text row from the live transcript. Render the text and let
      // the part id replace it in place as it grows (mirrors web #5781).
      const trimmed = decoded.text.trim();
      if (!trimmed) {
        return null;
      }
      return { timestamp, message: trimmed, eventType: 'text', key: decoded.key };
    }
    case 'session-status': {
      if (decoded.status === 'idle') {
        return {
          timestamp,
          message: t('codeReviewer.reviewDetail.agentIdle'),
          eventType: 'status',
        };
      }
      if (decoded.status === 'busy') {
        return {
          timestamp,
          message: t('codeReviewer.reviewDetail.agentWorking'),
          eventType: 'status',
        };
      }
      return null;
    }
    case 'session-error': {
      const error = decoded.error ?? t('codeReviewer.unknownError');
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.sessionError', { error }),
        eventType: 'error',
      };
    }
    default: {
      return null;
    }
  }
}

/**
 * Map `getSessionMessages` entries 1:1 to transcript rows, deriving a key from
 * timestamp + message + index (the entries carry no key of their own).
 */
export function spectatorRowsFromEntries(
  entries: readonly SessionMessageEntry[],
  startIndex = 0
): SpectatorRow[] {
  return entries.map((entry, index) => ({
    ...entry,
    key: `${entry.timestamp}${entry.message}${startIndex + index}`,
  }));
}

/**
 * Format a transcript timestamp as a localized clock time. The backend emits
 * PostgreSQL/ISO strings that Hermes cannot parse with `new Date`, so the value
 * goes through `parseTimestamp` first; an unusable value falls back to the raw
 * string rather than throwing.
 */
export function formatSpectatorTime(timestamp: string): string {
  const date = parseTimestamp(timestamp);
  if (Number.isNaN(date.getTime())) {
    return timestamp;
  }
  return dateTimeFormat(i18n.language, { timeStyle: 'short' }).format(date);
}

/** Fixed coalescing window for live spectator row commits. */
export const SPECTATOR_ROW_BATCH_WINDOW_MS = 50;

/**
 * Collect live rows and commit them once per coalescing window. The server
 * replays the whole event log on connect, one event per frame; flushing on
 * every event-loop turn would still commit once per frame. A fixed window
 * bounds both replay commits and live-update latency without starving a
 * continuous stream.
 */
export function createSpectatorRowBatcher(
  commit: (batch: SpectatorRow[]) => void,
  windowMs = SPECTATOR_ROW_BATCH_WINDOW_MS
) {
  const pending: SpectatorRow[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const flush = () => {
    timer = null;
    const batch = pending.splice(0);
    if (batch.length > 0) {
      commit(batch);
    }
  };
  return {
    push: (row: SpectatorRow) => {
      if (disposed) {
        return;
      }
      pending.push(row);
      timer ??= setTimeout(flush, windowMs);
    },
    dispose: () => {
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending.length = 0;
    },
  };
}
