import { type CloudAgentEvent } from '@kilocode/cloud-agent-sdk';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { dateTimeFormat } from '@/lib/intl-cache';
import { parseTimestamp } from '@/lib/utils';
import { type TFunction } from 'i18next';

type GetSessionMessagesResult =
  inferRouterOutputs<MobileRouter>['codeReviews']['getSessionMessages'];
type SessionMessageEntry = Extract<GetSessionMessagesResult, { success: true }>['entries'][number];

/**
 * A flat transcript row for the spectator view. Mirrors `CodeReviewDisplayEvent`
 * from apps/web's code-review-stream-events; mobile owns its own copy because
 * it cannot import apps/web.
 */
export type SpectatorRow = {
  key?: string;
  timestamp: string;
  message: string;
  content?: string;
  eventType: string;
};

/** Decode an untrusted wire value into a record, or undefined. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the WebSocket payload is untrusted; typeof is the entry-boundary decode
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Decode an untrusted wire value into a string, or undefined. */
function asString(value: unknown): string | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the WebSocket payload is untrusted; typeof is the entry-boundary decode
  return typeof value === 'string' ? value : undefined;
}

function partStateStatus(state: unknown): string | undefined {
  const asStatus = asString(state);
  if (asStatus !== undefined) {
    return asStatus;
  }
  const record = asRecord(state);
  if (record !== undefined) {
    return asString(record.status);
  }
  return undefined;
}

function partStateInput(state: unknown): Record<string, unknown> | undefined {
  const record = asRecord(state);
  if (record === undefined) {
    return undefined;
  }
  return asRecord(record.input);
}

function toolDetail(input: Record<string, unknown> | undefined): string | undefined {
  if (input === undefined) {
    return undefined;
  }
  const filePath = input.filePath ?? input.file_path ?? input.path;
  const command = input.command;
  const query = input.query ?? input.pattern;
  const pathString = asString(filePath);
  if (pathString !== undefined) {
    return pathString;
  }
  const commandString = asString(command);
  if (commandString !== undefined) {
    return commandString;
  }
  const queryString = asString(query);
  if (queryString !== undefined) {
    return queryString;
  }
  return undefined;
}

function sessionStatusLabel(status: unknown): string | undefined {
  const asStatus = asString(status);
  if (asStatus !== undefined) {
    return asStatus;
  }
  const record = asRecord(status);
  if (record !== undefined) {
    return asString(record.type);
  }
  return undefined;
}

function partKey(part: Record<string, unknown>): string | undefined {
  const id = asString(part.id);
  return id === undefined || id === '' ? undefined : id;
}

function isCompletedStatus(status: string | undefined): boolean {
  return status === 'complete' || status === 'completed';
}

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

function toRowFromKilocode(
  timestamp: string,
  payload: Record<string, unknown>,
  t: TFunction
): SpectatorRow | null {
  const type = asString(payload.type);
  const properties = asRecord(payload.properties);
  if (type === undefined || properties === undefined) {
    return null;
  }

  if (type === 'message.part.updated') {
    const part = asRecord(properties.part);
    if (part === undefined) {
      return null;
    }
    const partType = asString(part.type);

    if (partType === 'tool') {
      const toolName = asString(part.tool) ?? asString(part.name);
      const status = partStateStatus(part.state);
      const key = partKey(part);
      if (toolName === undefined || status === undefined || status === 'pending') {
        return null;
      }
      const isRunning = status === 'running';
      const isTerminal = isCompletedStatus(status) || status === 'error';
      if (!isRunning && !isTerminal) {
        return null;
      }
      if (isRunning && key === undefined) {
        return null;
      }
      const detail = toolDetail(partStateInput(part.state) ?? asRecord(part.input));
      if (status === 'error') {
        return {
          timestamp,
          message: t('codeReviewer.reviewDetail.toolNameError', { name: toolName }),
          content: detail,
          eventType: 'error',
          key,
        };
      }
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.toolName', { name: toolName }),
        content: detail,
        eventType: 'tool',
        key,
      };
    }

    if (partType === 'text') {
      // Canonical stream text parts carry no `state` field while the review
      // runs (only `time`), so gating on a completed status dropped every
      // assistant-text row from the live transcript. Render the text and let
      // the part id replace it in place as it grows (mirrors web #5781).
      const text = asString(part.text);
      const trimmed = text?.trim();
      if (trimmed) {
        return { timestamp, message: trimmed, eventType: 'text', key: partKey(part) };
      }
      return null;
    }
    return null;
  }

  if (type === 'session.status') {
    const status = sessionStatusLabel(properties.status);
    if (status === 'idle') {
      return { timestamp, message: t('codeReviewer.reviewDetail.agentIdle'), eventType: 'status' };
    }
    if (status === 'busy') {
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.agentWorking'),
        eventType: 'status',
      };
    }
    return null;
  }

  if (type === 'session.error') {
    const error = asString(properties.error) ?? t('codeReviewer.unknownError');
    return {
      timestamp,
      message: t('codeReviewer.reviewDetail.sessionError', { error }),
      eventType: 'error',
    };
  }

  return null;
}

const streamEventMessageKeys = new Map<string, string>([
  ['started', 'codeReviewer.reviewDetail.executionStarted'],
  ['complete', 'codeReviewer.reviewDetail.reviewCompleted'],
  ['interrupted', 'codeReviewer.reviewDetail.reviewInterrupted'],
]);

/** Map a live cloud-agent stream event to a transcript row (field rules copied from apps/web's `toCodeReviewDisplayEvent`). */
export function toSpectatorRow(event: CloudAgentEvent, t: TFunction): SpectatorRow | null {
  const { streamEventType, timestamp, data } = event;
  const payload = asRecord(data);
  const fixedMessage = streamEventMessageKeys.get(streamEventType);
  if (fixedMessage !== undefined) {
    return { timestamp, message: t(fixedMessage), eventType: streamEventType };
  }
  if (streamEventType === 'error') {
    const errorMsg = asString(payload?.message) ?? t('codeReviewer.reviewDetail.anErrorOccurred');
    return {
      timestamp,
      message: t('codeReviewer.reviewDetail.errorWithMessage', { message: errorMsg }),
      eventType: streamEventType,
    };
  }
  if (streamEventType === 'kilocode' && payload !== undefined) {
    return toRowFromKilocode(timestamp, payload, t);
  }
  if (streamEventType === 'status') {
    const status = sessionStatusLabel(payload?.status);
    if (status === 'idle') {
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.agentIdle'),
        eventType: streamEventType,
      };
    }
    if (status === 'busy') {
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.agentWorking'),
        eventType: streamEventType,
      };
    }
    if (status) {
      // The frame's status token has no declared vocabulary, so the row
      // announces a localized state rather than a wire word inside translated
      // copy; `session.status` maps its own two states the same way.
      return {
        timestamp,
        message: t('codeReviewer.reviewDetail.statusWithValue', { status: t('common.unknown') }),
        eventType: streamEventType,
      };
    }
  }
  return null;
}

/**
 * Map `getSessionMessages` entries 1:1 to transcript rows, deriving a key from
 * timestamp + message + index (the entries carry no key of their own).
 */
export function spectatorRowsFromEntries(entries: readonly SessionMessageEntry[]): SpectatorRow[] {
  return entries.map((entry, index) => ({
    timestamp: entry.timestamp,
    message: entry.message,
    content: entry.content,
    eventType: entry.eventType,
    key: `${entry.timestamp}${entry.message}${index}`,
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
