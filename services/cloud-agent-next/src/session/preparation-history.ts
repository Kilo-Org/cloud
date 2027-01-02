import {
  PREPARATION_OUTPUT_TAIL_MAX_BYTES,
  PREPARATION_SNAPSHOT_TIMESTAMP_MAX,
} from '@kilocode/cloud-agent-sdk/limits';
import { PREPARING_STEPS } from '../shared/protocol.js';
import type {
  PreparationAttempt,
  PreparationStepSnapshot,
  PreparingEventDataV2,
  PreparingStep,
} from '../shared/protocol.js';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type { UpsertEventParams } from './queries/events.js';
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

/** Bound on snapshot summary rows read for the preparation attempts list. */
export const MAX_PREPARATION_SUMMARY_ROWS = 1024;

const PREPARATION_ATTEMPT_PREFIX = 'preparation/attempt/';
const PREPARATION_OUTPUT_PREFIX = 'preparation/output/';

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

type PreparationOutputSnapshot = {
  stepId: string;
  step: PreparingStep;
  outputTail: string;
  outputTruncated: boolean;
  revision: number;
  timestamp: number;
};

type PreparationSnapshot =
  | {
      action: 'attempt_snapshot';
      attempt: Omit<PreparationAttempt, 'steps'>;
      stepOutputRevisions?: Record<string, number>;
    }
  | { action: 'step_snapshot'; stepSnapshot: PreparationStepSnapshot }
  | { action: 'step_output_snapshot'; outputSnapshot: PreparationOutputSnapshot };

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
      const stepOutputRevisions: Record<string, number> = {};
      if (isRecord(data.stepOutputRevisions)) {
        for (const [stepId, revision] of Object.entries(data.stepOutputRevisions)) {
          if (typeof revision === 'number' && Number.isFinite(revision)) {
            stepOutputRevisions[stepId] = revision;
          }
        }
      }
      return {
        attemptId,
        snapshot: {
          action: data.action,
          attempt: data.attempt as Omit<PreparationAttempt, 'steps'>,
          ...(Object.keys(stepOutputRevisions).length === 0 ? {} : { stepOutputRevisions }),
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
    if (data.action === 'step_output_snapshot' && isRecord(data.outputSnapshot)) {
      const output = data.outputSnapshot;
      if (
        typeof output.stepId !== 'string' ||
        typeof output.step !== 'string' ||
        !(PREPARING_STEPS as readonly string[]).includes(output.step) ||
        typeof output.outputTail !== 'string' ||
        typeof output.outputTruncated !== 'boolean' ||
        typeof output.revision !== 'number' ||
        !Number.isFinite(output.revision) ||
        typeof output.timestamp !== 'number' ||
        !Number.isFinite(output.timestamp)
      ) {
        return null;
      }
      return {
        attemptId,
        snapshot: {
          action: data.action,
          outputSnapshot: {
            stepId: output.stepId,
            step: output.step as PreparingStep,
            outputTail: output.outputTail,
            outputTruncated: output.outputTruncated,
            revision: output.revision,
            timestamp: output.timestamp,
          },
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
  return `${PREPARATION_ATTEMPT_PREFIX}${attemptId}`;
}

function stepEntityId(attemptId: string, stepId: string): string {
  return `${attemptEntityId(attemptId)}/step/${stepId}`;
}

function outputEntityId(attemptId: string, stepId: string): string {
  return `${PREPARATION_OUTPUT_PREFIX}${attemptId}/step/${stepId}`;
}

function isCurrentStepOutput(
  step: Pick<PreparationStepSnapshot, 'startedRevision'>,
  output: PreparationOutputSnapshot
): boolean {
  // A restarted step starts at a higher revision than any output from its
  // previous run, so older output rows belong to the superseded run.
  return step.startedRevision === undefined || output.revision > step.startedRevision;
}

function currentStepOutput(
  step: Pick<PreparationStepSnapshot, 'startedRevision'>,
  output: PreparationOutputSnapshot | undefined
): PreparationOutputSnapshot | undefined {
  if (output === undefined) return undefined;
  return isCurrentStepOutput(step, output) ? output : undefined;
}

function priorStepOutput(
  step: Pick<PreparationStepSnapshot, 'startedRevision' | 'outputTail' | 'outputTruncated'>,
  output: PreparationOutputSnapshot | undefined
): { outputTail: string; outputTruncated: boolean } {
  const current = currentStepOutput(step, output);
  if (current !== undefined) {
    return {
      outputTail: current.outputTail,
      outputTruncated: current.outputTruncated,
    };
  }
  if (output !== undefined) {
    // A separate output row exists but belongs to a superseded step run.
    return { outputTail: '', outputTruncated: false };
  }
  // No separate output row yet: keep legacy inline output persisted on the
  // step snapshot until the first new output rewrites it.
  return {
    outputTail: step.outputTail ?? '',
    outputTruncated: step.outputTruncated === true,
  };
}

function mergeStepOutput(
  step: PreparationStepSnapshot,
  output: PreparationOutputSnapshot | undefined
): PreparationStepSnapshot {
  const current = currentStepOutput(step, output);
  if (current === undefined) return step;
  return {
    ...step,
    outputTail: current.outputTail,
    outputTruncated: current.outputTruncated,
    revision: Math.max(step.revision, current.revision),
  };
}

function snapshotUpsert(
  event: Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'>,
  entityId: string,
  attempt: Omit<PreparationAttempt, 'steps'>,
  snapshot: PreparationSnapshot
): UpsertEventParams {
  const step =
    snapshot.action === 'step_snapshot'
      ? snapshot.stepSnapshot.key
      : snapshot.action === 'step_output_snapshot'
        ? snapshot.outputSnapshot.step
        : 'workspace_setup';
  const revision =
    snapshot.action === 'step_snapshot'
      ? snapshot.stepSnapshot.revision
      : snapshot.action === 'step_output_snapshot'
        ? snapshot.outputSnapshot.revision
        : snapshot.attempt.revision;
  const stepId =
    snapshot.action === 'step_snapshot'
      ? snapshot.stepSnapshot.id
      : snapshot.action === 'step_output_snapshot'
        ? snapshot.outputSnapshot.stepId
        : undefined;
  return {
    executionId: event.execution_id,
    sessionId: event.session_id,
    streamEventType: 'preparing',
    payload: JSON.stringify({
      version: 2,
      attemptId: attempt.id,
      triggerMessageId: attempt.triggerMessageId,
      revision,
      timestamp: event.timestamp,
      step,
      message: 'Preparation snapshot',
      ...(stepId === undefined ? {} : { stepId }),
      ...snapshot,
    }),
    timestamp: event.timestamp,
    entityId,
  };
}

function buildAttemptSnapshot(
  attempt: Omit<PreparationAttempt, 'steps'>,
  stepOutputRevisions: Record<string, number> | undefined,
  update?: { stepId: string; revision: number }
): PreparationSnapshot {
  let revisions = stepOutputRevisions;
  if (update !== undefined) {
    revisions = { ...stepOutputRevisions, [update.stepId]: update.revision };
  }
  return {
    action: 'attempt_snapshot',
    attempt,
    ...(revisions !== undefined && Object.keys(revisions).length > 0
      ? { stepOutputRevisions: revisions }
      : {}),
  };
}

function stepOutputRevisionsOf(
  snapshot: PreparationSnapshot | null | undefined
): Record<string, number> | undefined {
  return snapshot?.action === 'attempt_snapshot' ? snapshot.stepOutputRevisions : undefined;
}

function writeSnapshots(
  eventQueries: SessionEventQueries,
  snapshots: readonly UpsertEventParams[]
): void {
  eventQueries.upsertMany(snapshots);
}

function writeSnapshot(
  eventQueries: SessionEventQueries,
  event: Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'>,
  entityId: string,
  attempt: Omit<PreparationAttempt, 'steps'>,
  snapshot: PreparationSnapshot
): void {
  writeSnapshots(eventQueries, [snapshotUpsert(event, entityId, attempt, snapshot)]);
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
      const outputRow = eventQueries.findByEntityId(outputEntityId(entry.attemptId, entry.stepId));
      const outputSnapshot = outputRow ? parseSnapshot(outputRow.payload) : null;
      const existingOutput =
        outputSnapshot?.action === 'step_output_snapshot'
          ? outputSnapshot.outputSnapshot
          : undefined;
      const attempt = attemptSnapshot.attempt;
      const step = stepSnapshot.stepSnapshot;
      const baseRevision = Math.max(step.revision, existingOutput?.revision ?? 0);
      if (entry.lastRevision > baseRevision) {
        const prior = priorStepOutput(step, existingOutput);
        const tail = utf8Tail(
          `${prior.outputTail}${entry.pendingTail}`,
          PREPARATION_OUTPUT_TAIL_MAX_BYTES
        );
        const output: PreparationOutputSnapshot = {
          stepId: step.id,
          step: step.key,
          outputTail: tail.text,
          outputTruncated: prior.outputTruncated || entry.pendingTruncated || tail.truncated,
          revision: entry.lastRevision,
          timestamp: entry.timestamp,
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
        writeSnapshots(eventQueries, [
          snapshotUpsert(event, outputEntityId(entry.attemptId, entry.stepId), updatedAttempt, {
            action: 'step_output_snapshot',
            outputSnapshot: output,
          }),
          snapshotUpsert(
            event,
            attemptEntityId(entry.attemptId),
            updatedAttempt,
            buildAttemptSnapshot(updatedAttempt, attemptSnapshot.stepOutputRevisions, {
              stepId: entry.stepId,
              revision: entry.lastRevision,
            })
          ),
        ]);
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
      const outputRow = eventQueries.findByEntityId(outputEntityId(input.attemptId, input.stepId));
      const outputSnapshot = outputRow ? parseSnapshot(outputRow.payload) : null;
      const outputRevision =
        outputSnapshot?.action === 'step_output_snapshot'
          ? outputSnapshot.outputSnapshot.revision
          : 0;
      let baseRevision = Math.max(
        attemptSnapshot.attempt.revision,
        stepSnapshot.stepSnapshot.revision,
        outputRevision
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
  registered.add({ flush, invalidateAll });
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
    const outputRow = eventQueries.findByEntityId(outputEntityId(attempt.id, step.id));
    const outputSnapshot = outputRow ? parseSnapshot(outputRow.payload) : null;
    const existingOutput =
      outputSnapshot?.action === 'step_output_snapshot' ? outputSnapshot.outputSnapshot : undefined;
    const settled: PreparationStepSnapshot = mergeStepOutput(
      {
        ...step,
        status: outcome.status,
        completedAt: data.timestamp,
        ...(outcome.status === 'failed' ? { safeError: outcome.safeError } : {}),
        revision: data.revision,
      },
      existingOutput
    );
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
  const existingStepOutputRevisions = stepOutputRevisionsOf(existingAttemptSnapshot);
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
    writeSnapshot(
      eventQueries,
      event,
      attemptIdKey,
      attempt,
      buildAttemptSnapshot(attempt, existingStepOutputRevisions)
    );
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
    writeSnapshot(
      eventQueries,
      event,
      attemptIdKey,
      attempt,
      buildAttemptSnapshot(attempt, existingStepOutputRevisions)
    );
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
  const existingOutputRow = eventQueries.findByEntityId(outputEntityId(attemptId, data.stepId));
  const existingOutputSnapshot = existingOutputRow
    ? parseSnapshot(existingOutputRow.payload)
    : null;
  const existingOutput =
    existingOutputSnapshot?.action === 'step_output_snapshot'
      ? existingOutputSnapshot.outputSnapshot
      : undefined;
  const stepRevision = Math.max(
    step?.revision ?? 0,
    existingOutput?.revision ?? existingStepOutputRevisions?.[data.stepId] ?? 0
  );

  let resetOutputRow = false;
  if (data.action === 'step_started') {
    if (step && stepRevision >= data.revision) return false;
    resetOutputRow = existingOutputRow !== null;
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
    if (!step || data.revision <= stepRevision || isTerminal(step.status)) return false;
    if (data.action === 'step_output') {
      const prior = priorStepOutput(step, existingOutput);
      const tail = utf8Tail(`${prior.outputTail}${data.output}`, PREPARATION_OUTPUT_TAIL_MAX_BYTES);
      const outputSnapshot: PreparationOutputSnapshot = {
        stepId: data.stepId,
        step: step.key,
        outputTail: tail.text,
        outputTruncated: prior.outputTruncated || tail.truncated,
        revision: data.revision,
        timestamp: data.timestamp,
      };
      const updatedAttempt = { ...attempt, revision: data.revision };
      writeSnapshots(eventQueries, [
        snapshotUpsert(event, outputEntityId(attemptId, data.stepId), updatedAttempt, {
          action: 'step_output_snapshot',
          outputSnapshot,
        }),
        snapshotUpsert(
          event,
          attemptIdKey,
          updatedAttempt,
          buildAttemptSnapshot(updatedAttempt, existingStepOutputRevisions, {
            stepId: data.stepId,
            revision: data.revision,
          })
        ),
      ]);
      return true;
    }
    if (data.action === 'step_progress') {
      step = {
        ...step,
        latestDetail: data.detail,
        ...(data.snapshotCapturedAt === undefined
          ? {}
          : { snapshotCapturedAt: data.snapshotCapturedAt }),
        revision: data.revision,
      };
    } else if (data.action === 'step_completed') {
      step = mergeStepOutput(
        {
          ...step,
          status: 'completed',
          completedAt: data.timestamp,
          ...(data.exitCode === undefined ? {} : { exitCode: data.exitCode }),
          revision: data.revision,
        },
        existingOutput
      );
    } else if (data.action === 'step_failed') {
      step = mergeStepOutput(
        {
          ...step,
          status: 'failed',
          completedAt: data.timestamp,
          safeError: data.safeError,
          ...(data.exitCode === undefined ? {} : { exitCode: data.exitCode }),
          revision: data.revision,
        },
        existingOutput
      );
    } else {
      return false;
    }
  }

  const updatedAttempt = { ...attempt, revision: data.revision };
  const snapshots = [
    snapshotUpsert(event, entityId, updatedAttempt, {
      action: 'step_snapshot',
      stepSnapshot: step,
    }),
  ];
  if (resetOutputRow) {
    snapshots.push(
      snapshotUpsert(event, outputEntityId(attemptId, data.stepId), updatedAttempt, {
        action: 'step_output_snapshot',
        outputSnapshot: {
          stepId: data.stepId,
          step: step.key,
          outputTail: '',
          outputTruncated: false,
          revision: data.revision,
          timestamp: data.timestamp,
        },
      })
    );
  }
  snapshots.push(
    snapshotUpsert(
      event,
      attemptIdKey,
      updatedAttempt,
      buildAttemptSnapshot(updatedAttempt, existingStepOutputRevisions)
    )
  );
  writeSnapshots(eventQueries, snapshots);
  return true;
}

/** Read the materialized snapshot of one attempt, without its steps. */
export function readPreparationAttempt(
  eventQueries: SessionEventQueries,
  attemptId: string
): Omit<PreparationAttempt, 'steps'> | null {
  flushOutputBuffers(eventQueries);
  const row = eventQueries.findByEntityId(attemptEntityId(attemptId));
  const snapshot = row ? parseSnapshot(row.payload) : null;
  return snapshot?.action === 'attempt_snapshot' ? snapshot.attempt : null;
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
  const outputs = new Map<string, PreparationOutputSnapshot>();
  for (const row of eventQueries.findByEntityPrefix(
    `${PREPARATION_OUTPUT_PREFIX}${attemptId}/step/`
  )) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action === 'step_output_snapshot') {
      outputs.set(snapshot.outputSnapshot.stepId, snapshot.outputSnapshot);
    }
  }
  const steps: PreparationStepSnapshot[] = [];
  for (const row of eventQueries.findByEntityPrefix(`${attemptEntityId(attemptId)}/step/`)) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action === 'step_snapshot') {
      steps.push(mergeStepOutput(snapshot.stepSnapshot, outputs.get(snapshot.stepSnapshot.id)));
    }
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
  flushOutputBuffers(eventQueries);
  const attempts: PreparationAttempt[] = [];
  const stepsByAttempt = new Map<string, PreparationStepSnapshot[]>();
  const outputRevisionsByAttempt = new Map<string, Record<string, number>>();
  // Read one extra row so an exact-size window is not mistaken for a
  // truncated one, and a boundary between complete attempts is not mistaken
  // for a mid-record cut.
  const rows = eventQueries.findPreparationSnapshotSummaries(MAX_PREPARATION_SUMMARY_ROWS + 1);
  const truncated = rows.length > MAX_PREPARATION_SUMMARY_ROWS;
  const windowRows = truncated ? rows.slice(0, MAX_PREPARATION_SUMMARY_ROWS) : rows;
  const parsed = windowRows.map(row => parseSnapshotEntry(row.payload));
  let truncatedAttemptId: string | null = null;
  if (truncated) {
    let oldestAttemptId: string | null = null;
    for (let index = parsed.length - 1; index >= 0; index--) {
      const entry = parsed[index];
      if (entry === undefined || entry === null) continue;
      oldestAttemptId =
        entry.attemptId ??
        (entry.snapshot.action === 'attempt_snapshot' ? entry.snapshot.attempt.id : null);
      break;
    }
    const nextOlderRow = rows[MAX_PREPARATION_SUMMARY_ROWS];
    const nextOlderEntry =
      nextOlderRow === undefined ? null : parseSnapshotEntry(nextOlderRow.payload);
    const nextOlderAttemptId =
      nextOlderEntry === null
        ? null
        : (nextOlderEntry.attemptId ??
          (nextOlderEntry.snapshot.action === 'attempt_snapshot'
            ? nextOlderEntry.snapshot.attempt.id
            : null));
    // Rows are newest-first; only keep the oldest attempt when the next older
    // row parses and belongs to an older attempt. An unparseable boundary row
    // is conservative: the window may have cut the oldest attempt.
    if (
      oldestAttemptId !== null &&
      (nextOlderAttemptId === null || nextOlderAttemptId === oldestAttemptId)
    ) {
      truncatedAttemptId = oldestAttemptId;
    }
  }
  for (const entry of parsed) {
    if (entry === undefined || entry === null) continue;
    const { snapshot } = entry;
    const entryAttemptId =
      entry.attemptId ?? (snapshot.action === 'attempt_snapshot' ? snapshot.attempt.id : null);
    if (truncatedAttemptId !== null && entryAttemptId === truncatedAttemptId) continue;
    if (snapshot.action === 'attempt_snapshot') {
      attempts.push({ ...snapshot.attempt, steps: [] });
      if (entryAttemptId !== null && snapshot.stepOutputRevisions !== undefined) {
        outputRevisionsByAttempt.set(entryAttemptId, snapshot.stepOutputRevisions);
      }
      continue;
    }
    if (snapshot.action !== 'step_snapshot' || entryAttemptId === null) continue;
    const steps = stepsByAttempt.get(entryAttemptId);
    if (steps) steps.push(snapshot.stepSnapshot);
    else stepsByAttempt.set(entryAttemptId, [snapshot.stepSnapshot]);
  }
  for (const attempt of attempts) {
    const outputRevisions = outputRevisionsByAttempt.get(attempt.id);
    attempt.steps = (stepsByAttempt.get(attempt.id) ?? [])
      .sort(comparePreparationSteps)
      .map(({ outputTail: _outputTail, outputTruncated: _outputTruncated, ...step }) => {
        const outputRevision = outputRevisions?.[step.id];
        return outputRevision === undefined
          ? step
          : { ...step, revision: Math.max(step.revision, outputRevision) };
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
  const outputs = new Map<string, { snapshot: PreparationOutputSnapshot; row: StoredEvent }>();
  for (const row of eventQueries.findByEntityPrefix(PREPARATION_OUTPUT_PREFIX)) {
    const entry = parseSnapshotEntry(row.payload);
    if (
      entry === null ||
      entry.attemptId === null ||
      entry.snapshot.action !== 'step_output_snapshot'
    ) {
      continue;
    }
    outputs.set(`${entry.attemptId}\u0000${entry.snapshot.outputSnapshot.stepId}`, {
      snapshot: entry.snapshot.outputSnapshot,
      row,
    });
  }
  const rows = eventQueries.findByEntityPrefix(PREPARATION_ATTEMPT_PREFIX);
  const attempts: StoredEvent[] = [];
  const steps: StoredEvent[] = [];
  for (const row of rows) {
    const entry = parseSnapshotEntry(row.payload);
    if (entry === null) continue;
    const { snapshot } = entry;
    if (snapshot.action === 'attempt_snapshot') {
      attempts.push(row);
      continue;
    }
    if (snapshot.action !== 'step_snapshot') continue;
    const output =
      entry.attemptId === null
        ? undefined
        : outputs.get(`${entry.attemptId}\u0000${snapshot.stepSnapshot.id}`);
    if (output === undefined) {
      steps.push(row);
      continue;
    }
    const mergedStep = mergeStepOutput(snapshot.stepSnapshot, output.snapshot);
    const timestamp = Math.max(row.timestamp, output.row.timestamp);
    const mutationCursor = Math.max(row.mutation_cursor ?? 0, output.row.mutation_cursor ?? 0);
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    steps.push({
      ...row,
      id: Math.max(row.id, output.row.id),
      ...(row.mutation_cursor === undefined && output.row.mutation_cursor === undefined
        ? {}
        : { mutation_cursor: mutationCursor }),
      timestamp,
      payload: JSON.stringify({
        ...payload,
        revision: mergedStep.revision,
        timestamp,
        stepSnapshot: mergedStep,
      }),
    });
  }
  return [
    ...attempts.sort((a, b) => a.timestamp - b.timestamp),
    ...steps.sort((a, b) => a.timestamp - b.timestamp),
  ];
}
