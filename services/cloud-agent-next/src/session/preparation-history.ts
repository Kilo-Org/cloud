import {
  PREPARATION_OUTPUT_TAIL_MAX_BYTES,
  PREPARATION_SNAPSHOT_TIMESTAMP_MAX,
} from '@kilocode/cloud-agent-sdk/limits';
import type {
  PreparationAttempt,
  PreparationStepSnapshot,
  PreparingEventDataV2,
  PreparingStep,
} from '../shared/protocol.js';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type { StoredEvent } from '../websocket/types.js';
import { logger } from '../logger.js';
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** How long streamed setup output may stay newer than its stored snapshot. */
export const PREPARATION_OUTPUT_FLUSH_MS = 100;

/** Bound on flushed output steps kept warm for the next streamed chunk. */
export const PREPARATION_OUTPUT_CACHE_MAX_ENTRIES = 64;

/** How long a warm output step stays eligible for reuse without a new chunk. */
export const PREPARATION_OUTPUT_CACHE_TTL_MS = 60_000;

// attemptId is the value embedded in the `entity_id` key and, via
// findByEntityPrefix, in a query prefix; triggerMessageId is persisted in the
// event payload. Both are short ASCII identifiers in normal operation
// (attemptId is a UUID minted server-side, triggerMessageId a message id), but
// materialize receives them from the ingest channel, so a corrupted value can
// arrive. Bound the length (an oversized attemptId previously crashed the prefix
// scan) and require ASCII, so entity_id keys stay ASCII — which the prefix-range
// scan in findByEntityPrefix relies on for correct byte-order comparison.
const MAX_PREPARATION_ID_LENGTH = 256;

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function isValidPreparationId(value: string): boolean {
  return value.length <= MAX_PREPARATION_ID_LENGTH && isAscii(value);
}

type PreparationSnapshot =
  | { action: 'attempt_snapshot'; attempt: Omit<PreparationAttempt, 'steps'> }
  | { action: 'step_snapshot'; stepSnapshot: PreparationStepSnapshot };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPreparationEvent(data: unknown): data is PreparingEventDataV2 {
  return (
    isRecord(data) &&
    data.version === 2 &&
    typeof data.attemptId === 'string' &&
    typeof data.triggerMessageId === 'string' &&
    typeof data.revision === 'number' &&
    typeof data.timestamp === 'number' &&
    typeof data.step === 'string' &&
    typeof data.message === 'string' &&
    (data.snapshotCapturedAt === undefined ||
      (typeof data.snapshotCapturedAt === 'number' &&
        Number.isInteger(data.snapshotCapturedAt) &&
        data.snapshotCapturedAt >= 0 &&
        data.snapshotCapturedAt <= PREPARATION_SNAPSHOT_TIMESTAMP_MAX)) &&
    typeof data.action === 'string'
  );
}

type ParsedSnapshot = { attemptId: string | null; snapshot: PreparationSnapshot };

function parseSnapshotEntry(payload: string): ParsedSnapshot | null {
  try {
    const data: unknown = JSON.parse(payload);
    if (!isRecord(data)) return null;
    const attemptId = typeof data.attemptId === 'string' ? data.attemptId : null;
    if (data.action === 'attempt_snapshot' && isRecord(data.attempt)) {
      return {
        attemptId,
        snapshot: {
          action: data.action,
          attempt: data.attempt as Omit<PreparationAttempt, 'steps'>,
        },
      };
    }
    if (data.action === 'step_snapshot' && isRecord(data.stepSnapshot)) {
      return {
        attemptId,
        snapshot: {
          action: data.action,
          stepSnapshot: data.stepSnapshot as PreparationStepSnapshot,
        },
      };
    }
  } catch {
    return null;
  }
  return null;
}

function parseSnapshot(payload: string): PreparationSnapshot | null {
  return parseSnapshotEntry(payload)?.snapshot ?? null;
}

function utf8Tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  // A UTF-16 code unit encodes to at most 3 UTF-8 bytes, so this string is
  // guaranteed to fit without encoding it.
  if (text.length * 3 <= maxBytes) return { text, truncated: false };
  let source = text;
  if (text.length > maxBytes) {
    // Every UTF-16 code unit encodes to at least one UTF-8 byte, so the last
    // `maxBytes` bytes cannot start earlier than `maxBytes` code units from the
    // end. Keep a whole surrogate pair when the cut lands on its low half.
    let start = text.length - maxBytes;
    const first = text.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start--;
    source = text.slice(start);
  }
  const bytes = UTF8_ENCODER.encode(source);
  if (bytes.length <= maxBytes) return { text: source, truncated: source !== text };
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0b1100_0000) === 0b1000_0000) start++;
  return { text: UTF8_DECODER.decode(bytes.subarray(start)), truncated: true };
}

function isTerminal(status: PreparationStepSnapshot['status']): boolean {
  return status === 'completed' || status === 'failed';
}

function attemptEntityId(attemptId: string): string {
  return `preparation/attempt/${attemptId}`;
}

function stepEntityId(attemptId: string, stepId: string): string {
  return `${attemptEntityId(attemptId)}/step/${stepId}`;
}

function writeSnapshot(
  eventQueries: SessionEventQueries,
  event: Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'>,
  entityId: string,
  attempt: Omit<PreparationAttempt, 'steps'>,
  snapshot: PreparationSnapshot
): void {
  const step = snapshot.action === 'step_snapshot' ? snapshot.stepSnapshot.key : 'workspace_setup';
  eventQueries.upsert({
    executionId: event.execution_id,
    sessionId: event.session_id,
    streamEventType: 'preparing',
    payload: JSON.stringify({
      version: 2,
      attemptId: attempt.id,
      triggerMessageId: attempt.triggerMessageId,
      revision:
        snapshot.action === 'step_snapshot'
          ? snapshot.stepSnapshot.revision
          : snapshot.attempt.revision,
      timestamp: event.timestamp,
      step,
      message: 'Preparation snapshot',
      ...(snapshot.action === 'step_snapshot' ? { stepId: snapshot.stepSnapshot.id } : {}),
      ...snapshot,
    }),
    timestamp: event.timestamp,
    entityId,
  });
}

type BufferedOutputEntry = {
  attemptId: string;
  stepId: string;
  timestamp: number;
  lastRevision: number;
  lastUsedAt: number;
  pendingTail: string;
  pendingTruncated: boolean;
  dirty: boolean;
};

export type PreparationOutputBuffer = {
  /**
   * Record one live setup-command output chunk. The chunk broadcasts to live
   * clients immediately with its own revision; the persisted snapshot is
   * coalesced until a flush, lifecycle transition, or snapshot read.
   */
  recordOutput(input: {
    attemptId: string;
    triggerMessageId: string;
    step: PreparingStep;
    message: string;
    stepId: string;
    output: string;
    timestamp?: number;
  }): StoredEvent | null;
  /** Persist buffered output but keep warm entries for the next chunk. */
  flush(): void;
  /** Flush and drop every cached entry for one attempt. */
  invalidateAttempt(attemptId: string): void;
  /** Drop buffered output without persisting it (session wipe). */
  cancel(): void;
  /** Number of per-step entries currently held (buffered or warm). */
  entryCount(): number;
};

type RegisteredOutputBuffer = {
  flush(): void;
  invalidateAll(): void;
  bufferedAttemptRevision(attemptId: string): number;
  collectRevisions(attemptRevisions: Map<string, number>, stepRevisions: Map<string, number>): void;
};

const outputBuffersByQueries = new WeakMap<SessionEventQueries, Set<RegisteredOutputBuffer>>();

function flushOutputBuffers(eventQueries: SessionEventQueries): void {
  const buffers = outputBuffersByQueries.get(eventQueries);
  if (buffers === undefined) return;
  for (const buffer of buffers) buffer.flush();
}

function invalidateOutputBuffers(eventQueries: SessionEventQueries): void {
  const buffers = outputBuffersByQueries.get(eventQueries);
  if (buffers === undefined) return;
  for (const buffer of buffers) buffer.invalidateAll();
}

function maxBufferedAttemptRevision(eventQueries: SessionEventQueries, attemptId: string): number {
  const buffers = outputBuffersByQueries.get(eventQueries);
  if (buffers === undefined) return 0;
  let revision = 0;
  for (const buffer of buffers) {
    const candidate = buffer.bufferedAttemptRevision(attemptId);
    if (candidate > revision) revision = candidate;
  }
  return revision;
}

type BufferedRevisions = {
  attemptRevisions: Map<string, number>;
  stepRevisions: Map<string, number>;
};

function collectBufferedRevisions(eventQueries: SessionEventQueries): BufferedRevisions | null {
  const buffers = outputBuffersByQueries.get(eventQueries);
  if (buffers === undefined || buffers.size === 0) return null;
  const attemptRevisions = new Map<string, number>();
  const stepRevisions = new Map<string, number>();
  for (const buffer of buffers) buffer.collectRevisions(attemptRevisions, stepRevisions);
  return { attemptRevisions, stepRevisions };
}

export function createPreparationOutputBuffer(options: {
  eventQueries: SessionEventQueries;
  sessionId: string;
  broadcast: (event: StoredEvent) => void;
  now?: () => number;
  flushDelayMs?: number;
  maxEntries?: number;
  entryTtlMs?: number;
  maxBufferedBytes?: number;
}): PreparationOutputBuffer {
  const {
    eventQueries,
    sessionId,
    broadcast,
    flushDelayMs = PREPARATION_OUTPUT_FLUSH_MS,
    maxEntries = PREPARATION_OUTPUT_CACHE_MAX_ENTRIES,
    entryTtlMs = PREPARATION_OUTPUT_CACHE_TTL_MS,
    maxBufferedBytes = PREPARATION_OUTPUT_TAIL_MAX_BYTES,
  } = options;
  const now = options.now ?? Date.now;
  const entries = new Map<string, BufferedOutputEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDeadline: number | undefined;

  function stopTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    timerDeadline = undefined;
  }

  function armTimer(): void {
    if (flushDelayMs <= 0 || entries.size === 0) {
      stopTimer();
      return;
    }
    const current = now();
    let deadline = Infinity;
    for (const entry of entries.values()) {
      deadline = Math.min(deadline, entry.lastUsedAt + (entry.dirty ? flushDelayMs : entryTtlMs));
    }
    if (!Number.isFinite(deadline)) return;
    if (timer !== undefined && timerDeadline !== undefined && timerDeadline <= deadline) return;
    stopTimer();
    timerDeadline = deadline;
    timer = setTimeout(
      () => {
        timer = undefined;
        timerDeadline = undefined;
        flush();
      },
      Math.max(0, deadline - current)
    );
  }

  function persistEntry(entry: BufferedOutputEntry): void {
    if (!entry.dirty) return;
    try {
      const attemptRow = eventQueries.findByEntityId(attemptEntityId(entry.attemptId));
      const attemptSnapshot = attemptRow ? parseSnapshot(attemptRow.payload) : null;
      if (attemptRow === null || attemptSnapshot?.action !== 'attempt_snapshot') return;
      const stepRow = eventQueries.findByEntityId(stepEntityId(entry.attemptId, entry.stepId));
      const stepSnapshot = stepRow ? parseSnapshot(stepRow.payload) : null;
      if (stepRow === null || stepSnapshot?.action !== 'step_snapshot') return;
      const attempt = attemptSnapshot.attempt;
      const step = stepSnapshot.stepSnapshot;
      if (entry.lastRevision > step.revision) {
        const tail = utf8Tail(
          `${step.outputTail ?? ''}${entry.pendingTail}`,
          PREPARATION_OUTPUT_TAIL_MAX_BYTES
        );
        const updatedStep: PreparationStepSnapshot = {
          ...step,
          outputTail: tail.text,
          outputTruncated:
            step.outputTruncated === true || entry.pendingTruncated || tail.truncated,
          revision: entry.lastRevision,
        };
        const updatedAttempt = {
          ...attempt,
          revision: Math.max(attempt.revision, entry.lastRevision),
        };
        const event = {
          execution_id: attemptRow.execution_id,
          session_id: attemptRow.session_id,
          timestamp: entry.timestamp,
        };
        writeSnapshot(
          eventQueries,
          event,
          stepEntityId(entry.attemptId, entry.stepId),
          updatedAttempt,
          { action: 'step_snapshot', stepSnapshot: updatedStep }
        );
        writeSnapshot(eventQueries, event, attemptEntityId(entry.attemptId), updatedAttempt, {
          action: 'attempt_snapshot',
          attempt: updatedAttempt,
        });
      }
    } catch (error) {
      logger
        .withFields({ sessionId, attemptId: entry.attemptId, error: String(error) })
        .warn('Failed to persist coalesced preparation output');
    } finally {
      entry.pendingTail = '';
      entry.pendingTruncated = false;
      entry.dirty = false;
    }
  }

  function flushEntries(list: BufferedOutputEntry[]): void {
    list.sort((a, b) => a.lastRevision - b.lastRevision);
    for (const entry of list) persistEntry(entry);
  }

  function pruneExpired(): void {
    const current = now();
    for (const [key, entry] of entries) {
      if (!entry.dirty && current - entry.lastUsedAt >= entryTtlMs) entries.delete(key);
    }
  }

  function flush(): void {
    stopTimer();
    flushEntries([...entries.values()]);
    pruneExpired();
    armTimer();
  }

  function recordOutput(
    input: Parameters<PreparationOutputBuffer['recordOutput']>[0]
  ): StoredEvent | null {
    const key = `${input.attemptId}\u0000${input.stepId}`;
    const nowMs = now();
    const timestamp = input.timestamp ?? nowMs;
    let entry = entries.get(key);
    if (entry === undefined) {
      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (oldest !== undefined) persistEntry(oldest);
      }
      const attemptRow = eventQueries.findByEntityId(attemptEntityId(input.attemptId));
      const attemptSnapshot = attemptRow ? parseSnapshot(attemptRow.payload) : null;
      if (attemptSnapshot?.action !== 'attempt_snapshot') return null;
      if (attemptSnapshot.attempt.status !== 'running') return null;
      const stepRow = eventQueries.findByEntityId(stepEntityId(input.attemptId, input.stepId));
      const stepSnapshot = stepRow ? parseSnapshot(stepRow.payload) : null;
      if (stepSnapshot?.action !== 'step_snapshot') return null;
      if (stepSnapshot.stepSnapshot.status !== 'running') return null;
      let baseRevision = Math.max(
        attemptSnapshot.attempt.revision,
        stepSnapshot.stepSnapshot.revision
      );
      for (const candidate of entries.values()) {
        if (candidate.attemptId === input.attemptId) {
          baseRevision = Math.max(baseRevision, candidate.lastRevision);
        }
      }
      entry = {
        attemptId: input.attemptId,
        stepId: input.stepId,
        timestamp,
        lastRevision: baseRevision,
        lastUsedAt: nowMs,
        pendingTail: '',
        pendingTruncated: false,
        dirty: false,
      };
    } else {
      entries.delete(key);
      let baseRevision = entry.lastRevision;
      for (const candidate of entries.values()) {
        if (candidate.attemptId === entry.attemptId) {
          baseRevision = Math.max(baseRevision, candidate.lastRevision);
        }
      }
      entry.lastRevision = baseRevision;
    }

    const revision = entry.lastRevision + 1;
    entry.lastRevision = revision;
    entry.lastUsedAt = nowMs;
    entry.timestamp = timestamp;
    const tail = utf8Tail(entry.pendingTail + input.output, maxBufferedBytes);
    entry.pendingTail = tail.text;
    entry.pendingTruncated = entry.pendingTruncated || tail.truncated;
    entry.dirty = true;
    entries.set(key, entry);
    armTimer();

    const data: PreparingEventDataV2 = {
      version: 2,
      attemptId: input.attemptId,
      triggerMessageId: input.triggerMessageId,
      revision,
      timestamp,
      step: input.step,
      message: input.message,
      action: 'step_output',
      stepId: input.stepId,
      output: input.output,
    };
    const stored: StoredEvent = {
      id: 0,
      execution_id: '',
      session_id: sessionId,
      stream_event_type: 'preparing',
      payload: JSON.stringify(data),
      timestamp,
    };
    broadcast(stored);
    return stored;
  }

  function invalidateAttempt(attemptId: string): void {
    const matching: BufferedOutputEntry[] = [];
    for (const [key, entry] of entries) {
      if (entry.attemptId !== attemptId) continue;
      entries.delete(key);
      matching.push(entry);
    }
    flushEntries(matching);
    armTimer();
  }

  function invalidateAll(): void {
    stopTimer();
    const all = [...entries.values()];
    entries.clear();
    flushEntries(all);
  }

  function bufferedAttemptRevision(attemptId: string): number {
    let revision = 0;
    for (const entry of entries.values()) {
      if (entry.attemptId === attemptId && entry.lastRevision > revision) {
        revision = entry.lastRevision;
      }
    }
    return revision;
  }

  function collectRevisions(
    attemptRevisions: Map<string, number>,
    stepRevisions: Map<string, number>
  ): void {
    for (const entry of entries.values()) {
      const attemptRevision = attemptRevisions.get(entry.attemptId) ?? 0;
      if (entry.lastRevision > attemptRevision) {
        attemptRevisions.set(entry.attemptId, entry.lastRevision);
      }
      const stepKey = `${entry.attemptId}\u0000${entry.stepId}`;
      const stepRevision = stepRevisions.get(stepKey) ?? 0;
      if (entry.lastRevision > stepRevision) {
        stepRevisions.set(stepKey, entry.lastRevision);
      }
    }
  }

  const buffer: PreparationOutputBuffer = {
    recordOutput,
    flush,
    invalidateAttempt,
    cancel(): void {
      stopTimer();
      entries.clear();
    },
    entryCount: () => entries.size,
  };

  let registered = outputBuffersByQueries.get(eventQueries);
  if (registered === undefined) {
    registered = new Set();
    outputBuffersByQueries.set(eventQueries, registered);
  }
  registered.add({ flush, invalidateAll, bufferedAttemptRevision, collectRevisions });
  return buffer;
}

/**
 * Preparation steps come from two independent emitters (the DO before the
 * wrapper boots, the wrapper after), and each only completes its own previous
 * step. Whenever the attempt changes hands or reaches a terminal state, any
 * step still marked running has lost its emitter — settle it so it does not
 * spin forever.
 */
function settleRunningSteps(
  eventQueries: SessionEventQueries,
  event: Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'>,
  attempt: Omit<PreparationAttempt, 'steps'>,
  data: { timestamp: number; revision: number },
  outcome: { status: 'completed' } | { status: 'failed'; safeError: string }
): void {
  for (const stepRow of eventQueries.findByEntityPrefix(`${attemptEntityId(attempt.id)}/step/`)) {
    const snapshot = parseSnapshot(stepRow.payload);
    if (snapshot?.action !== 'step_snapshot') continue;
    const step = snapshot.stepSnapshot;
    if (step.status !== 'running') continue;
    const settled: PreparationStepSnapshot = {
      ...step,
      status: outcome.status,
      completedAt: data.timestamp,
      ...(outcome.status === 'failed' ? { safeError: outcome.safeError } : {}),
      revision: data.revision,
    };
    writeSnapshot(eventQueries, event, stepEntityId(attempt.id, step.id), attempt, {
      action: 'step_snapshot',
      stepSnapshot: settled,
    });
  }
}

export function materializePreparationEvent(
  eventQueries: SessionEventQueries,
  event: Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'>,
  data: unknown
): boolean {
  // Any non-buffered preparation event is a lifecycle transition: persist pending
  // output first and drop warm cache entries so revisions cannot collide.
  invalidateOutputBuffers(eventQueries);
  if (!isPreparationEvent(data) || data.action.endsWith('_snapshot')) return false;
  if (!isValidPreparationId(data.attemptId) || !isValidPreparationId(data.triggerMessageId)) {
    // Drop the event before it is stored: attemptId becomes part of an
    // entity_id key and a findByEntityPrefix prefix. Log it because valid ids
    // are short and ASCII, so a rejection flags an upstream emitter bug that
    // this guard is containing rather than a routine outcome.
    logger
      .withFields({
        sessionId: event.session_id,
        action: data.action,
        attemptIdLength: data.attemptId.length,
        triggerMessageIdLength: data.triggerMessageId.length,
        attemptIdNonAscii: !isAscii(data.attemptId),
        triggerMessageIdNonAscii: !isAscii(data.triggerMessageId),
        limit: MAX_PREPARATION_ID_LENGTH,
      })
      .warn('Rejected preparation event with invalid id');
    return false;
  }
  const attemptId = data.attemptId;
  const attemptIdKey = attemptEntityId(attemptId);
  const existingAttempt = eventQueries.findByEntityId(attemptIdKey);
  const existingAttemptSnapshot = existingAttempt ? parseSnapshot(existingAttempt.payload) : null;
  let attempt =
    existingAttemptSnapshot?.action === 'attempt_snapshot'
      ? existingAttemptSnapshot.attempt
      : undefined;

  if (data.action === 'attempt_started') {
    if (attempt && (isTerminal(attempt.status) || attempt.revision >= data.revision)) return false;
    const handoff = attempt?.status === 'running';
    attempt = {
      id: attemptId,
      triggerMessageId: data.triggerMessageId,
      status: 'running',
      // The wrapper re-announces the attempt the server already started;
      // keep the original start so the duration spans the whole preparation.
      startedAt: handoff && attempt ? attempt.startedAt : data.timestamp,
      revision: data.revision,
    };
    writeSnapshot(eventQueries, event, attemptIdKey, attempt, {
      action: 'attempt_snapshot',
      attempt,
    });
    // A re-announce means a new emitter (the wrapper) took over; the previous
    // emitter's active step has no one left to complete it.
    if (handoff) {
      settleRunningSteps(eventQueries, event, attempt, data, { status: 'completed' });
    }
    return true;
  }

  if (!attempt || data.revision <= attempt.revision) return false;

  if (data.action === 'attempt_completed' || data.action === 'attempt_failed') {
    if (isTerminal(attempt.status)) return false;
    attempt = {
      ...attempt,
      status: data.action === 'attempt_completed' ? 'completed' : 'failed',
      completedAt: data.timestamp,
      ...(data.action === 'attempt_failed' ? { safeError: data.safeError } : {}),
      revision: data.revision,
    };
    writeSnapshot(eventQueries, event, attemptIdKey, attempt, {
      action: 'attempt_snapshot',
      attempt,
    });
    settleRunningSteps(
      eventQueries,
      event,
      attempt,
      data,
      data.action === 'attempt_completed'
        ? { status: 'completed' }
        : { status: 'failed', safeError: data.safeError }
    );
    return true;
  }

  if (!('stepId' in data) || typeof data.stepId !== 'string') return false;
  const entityId = stepEntityId(attemptId, data.stepId);
  const existingStep = eventQueries.findByEntityId(entityId);
  const existingStepSnapshot = existingStep ? parseSnapshot(existingStep.payload) : null;
  let step =
    existingStepSnapshot?.action === 'step_snapshot'
      ? existingStepSnapshot.stepSnapshot
      : undefined;

  if (data.action === 'step_started') {
    if (step && step.revision >= data.revision) return false;
    step = {
      id: data.stepId,
      key: data.step,
      kind: data.kind,
      label: data.label,
      status: 'running',
      startedAt: data.timestamp,
      startedRevision: data.revision,
      revision: data.revision,
      ...(data.command === undefined ? {} : { command: data.command }),
      ...(data.commandIndex === undefined ? {} : { commandIndex: data.commandIndex }),
      ...(data.commandCount === undefined ? {} : { commandCount: data.commandCount }),
      ...(data.parentStepId === undefined ? {} : { parentStepId: data.parentStepId }),
    };
  } else {
    if (!step || data.revision <= step.revision || isTerminal(step.status)) return false;
    if (data.action === 'step_progress') {
      step = {
        ...step,
        latestDetail: data.detail,
        ...(data.snapshotCapturedAt === undefined
          ? {}
          : { snapshotCapturedAt: data.snapshotCapturedAt }),
        revision: data.revision,
      };
    } else if (data.action === 'step_output') {
      const tail = utf8Tail(
        `${step.outputTail ?? ''}${data.output}`,
        PREPARATION_OUTPUT_TAIL_MAX_BYTES
      );
      step = {
        ...step,
        outputTail: tail.text,
        outputTruncated: step.outputTruncated === true || tail.truncated,
        revision: data.revision,
      };
    } else if (data.action === 'step_completed') {
      step = {
        ...step,
        status: 'completed',
        completedAt: data.timestamp,
        ...(data.exitCode === undefined ? {} : { exitCode: data.exitCode }),
        revision: data.revision,
      };
    } else if (data.action === 'step_failed') {
      step = {
        ...step,
        status: 'failed',
        completedAt: data.timestamp,
        safeError: data.safeError,
        ...(data.exitCode === undefined ? {} : { exitCode: data.exitCode }),
        revision: data.revision,
      };
    } else {
      return false;
    }
  }

  const updatedAttempt = { ...attempt, revision: data.revision };
  writeSnapshot(eventQueries, event, entityId, updatedAttempt, {
    action: 'step_snapshot',
    stepSnapshot: step,
  });
  writeSnapshot(eventQueries, event, attemptIdKey, updatedAttempt, {
    action: 'attempt_snapshot',
    attempt: updatedAttempt,
  });
  return true;
}

/** Read the materialized snapshot of one attempt, without its steps. */
export function readPreparationAttempt(
  eventQueries: SessionEventQueries,
  attemptId: string
): Omit<PreparationAttempt, 'steps'> | null {
  const row = eventQueries.findByEntityId(attemptEntityId(attemptId));
  const snapshot = row ? parseSnapshot(row.payload) : null;
  if (snapshot?.action !== 'attempt_snapshot') return null;
  const bufferedRevision = maxBufferedAttemptRevision(eventQueries, attemptId);
  return bufferedRevision > snapshot.attempt.revision
    ? { ...snapshot.attempt, revision: bufferedRevision }
    : snapshot.attempt;
}

function comparePreparationSteps(a: PreparationStepSnapshot, b: PreparationStepSnapshot): number {
  if ((a.startedRevision === undefined) !== (b.startedRevision === undefined)) {
    return a.startedRevision === undefined ? -1 : 1;
  }
  return (
    (a.startedRevision ?? 0) - (b.startedRevision ?? 0) ||
    a.startedAt - b.startedAt ||
    a.id.localeCompare(b.id)
  );
}

/** Read the materialized step snapshots of one attempt. */
export function readPreparationSteps(
  eventQueries: SessionEventQueries,
  attemptId: string
): PreparationStepSnapshot[] {
  flushOutputBuffers(eventQueries);
  const steps: PreparationStepSnapshot[] = [];
  for (const row of eventQueries.findByEntityPrefix(`${attemptEntityId(attemptId)}/step/`)) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action === 'step_snapshot') steps.push(snapshot.stepSnapshot);
  }
  return steps.sort(comparePreparationSteps);
}

export function readLatestPreparationAttemptForMessage(
  eventQueries: SessionEventQueries,
  triggerMessageId: string
): PreparationAttempt | null {
  flushOutputBuffers(eventQueries);
  const row = eventQueries.findLatestAttemptSnapshotForMessage(
    'preparation/attempt/',
    triggerMessageId
  );
  const snapshot = row ? parseSnapshot(row.payload) : null;
  if (snapshot?.action !== 'attempt_snapshot') return null;
  return { ...snapshot.attempt, steps: readPreparationSteps(eventQueries, snapshot.attempt.id) };
}

/**
 * Every materialized attempt with its steps, in the order a client that
 * replays the snapshots builds them, so a page can show them before the stream.
 * Step output is left out: only an opened step shows it, and the stream sends it.
 */
export function listPreparationAttempts(eventQueries: SessionEventQueries): PreparationAttempt[] {
  const buffered = collectBufferedRevisions(eventQueries);
  const attempts: PreparationAttempt[] = [];
  const stepsByAttempt = new Map<string, PreparationStepSnapshot[]>();
  for (const row of eventQueries.findByEntityPrefix('preparation/attempt/')) {
    const entry = parseSnapshotEntry(row.payload);
    if (!entry) continue;
    const { snapshot } = entry;
    if (snapshot.action === 'attempt_snapshot') {
      const bufferedRevision = buffered?.attemptRevisions.get(snapshot.attempt.id) ?? 0;
      const attempt =
        bufferedRevision > snapshot.attempt.revision
          ? { ...snapshot.attempt, revision: bufferedRevision }
          : snapshot.attempt;
      attempts.push({ ...attempt, steps: [] });
      continue;
    }
    if (entry.attemptId === null) continue;
    const steps = stepsByAttempt.get(entry.attemptId);
    if (steps) steps.push(snapshot.stepSnapshot);
    else stepsByAttempt.set(entry.attemptId, [snapshot.stepSnapshot]);
  }
  for (const attempt of attempts) {
    attempt.steps = (stepsByAttempt.get(attempt.id) ?? [])
      .sort(comparePreparationSteps)
      .map(({ outputTail: _outputTail, outputTruncated: _outputTruncated, ...step }) => {
        const bufferedRevision = buffered?.stepRevisions.get(`${attempt.id}\u0000${step.id}`) ?? 0;
        return bufferedRevision > step.revision ? { ...step, revision: bufferedRevision } : step;
      });
  }
  return attempts.sort((a, b) => a.startedAt - b.startedAt);
}

export type PreparationOutcome = { status: 'completed' } | { status: 'failed'; safeError: string };

/**
 * Drive a still-running attempt (and its running steps) to a terminal state
 * by synthesizing the missing v2 events through the materializer. Returns the
 * synthesized events as stored rows so callers can broadcast them to live
 * stream clients; terminal or unknown attempts yield no events.
 */
export function finalizePreparationAttempt(
  eventQueries: SessionEventQueries,
  attemptId: string,
  options: PreparationOutcome & { timestamp: number }
): StoredEvent[] {
  flushOutputBuffers(eventQueries);
  const row = eventQueries.findByEntityId(attemptEntityId(attemptId));
  if (!row) return [];
  const snapshot = parseSnapshot(row.payload);
  if (snapshot?.action !== 'attempt_snapshot' || snapshot.attempt.status !== 'running') return [];

  const attempt = snapshot.attempt;
  let revision = attempt.revision;
  const events: StoredEvent[] = [];
  const emit = (data: PreparingEventDataV2): void => {
    const stored: StoredEvent = {
      id: 0,
      execution_id: row.execution_id,
      session_id: row.session_id,
      stream_event_type: 'preparing',
      payload: JSON.stringify(data),
      timestamp: options.timestamp,
    };
    if (materializePreparationEvent(eventQueries, stored, data)) events.push(stored);
  };
  const base = {
    version: 2 as const,
    attemptId: attempt.id,
    triggerMessageId: attempt.triggerMessageId,
    timestamp: options.timestamp,
  };

  for (const stepRow of eventQueries.findByEntityPrefix(`${attemptEntityId(attemptId)}/step/`)) {
    const stepSnapshot = parseSnapshot(stepRow.payload);
    if (stepSnapshot?.action !== 'step_snapshot') continue;
    const step = stepSnapshot.stepSnapshot;
    if (step.status !== 'running') continue;
    emit(
      options.status === 'completed'
        ? {
            ...base,
            revision: ++revision,
            step: step.key,
            message: 'Preparation complete',
            action: 'step_completed',
            stepId: step.id,
          }
        : {
            ...base,
            revision: ++revision,
            step: step.key,
            message: options.safeError,
            action: 'step_failed',
            stepId: step.id,
            safeError: options.safeError,
          }
    );
  }

  emit(
    options.status === 'completed'
      ? {
          ...base,
          revision: ++revision,
          step: 'ready',
          message: 'Preparation complete',
          action: 'attempt_completed',
        }
      : {
          ...base,
          revision: ++revision,
          step: 'failed',
          message: options.safeError,
          action: 'attempt_failed',
          safeError: options.safeError,
        }
  );
  return events;
}

export function getPreparationSnapshots(eventQueries: SessionEventQueries): StoredEvent[] {
  flushOutputBuffers(eventQueries);
  const rows = eventQueries.findByEntityPrefix('preparation/attempt/');
  const attempts: StoredEvent[] = [];
  const steps: StoredEvent[] = [];
  for (const row of rows) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action === 'attempt_snapshot') attempts.push(row);
    if (snapshot?.action === 'step_snapshot') steps.push(row);
  }
  return [
    ...attempts.sort((a, b) => a.timestamp - b.timestamp),
    ...steps.sort((a, b) => a.timestamp - b.timestamp),
  ];
}
