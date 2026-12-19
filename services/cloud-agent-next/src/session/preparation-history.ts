import type {
  CloudStatusData,
  PreparationAttempt,
  PreparationStepSnapshot,
  PreparingEventDataV2,
} from '../shared/protocol.js';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type { StoredEvent } from '../websocket/types.js';
import { logger } from '../logger.js';

const OUTPUT_TAIL_MAX_BYTES = 65_536;
const OUTPUT_BUFFER_MAX_ENTRIES = 32;
const OUTPUT_BUFFER_MAX_PENDING_BYTES = OUTPUT_TAIL_MAX_BYTES;
const OUTPUT_BUFFER_FLUSH_MS = 1_000;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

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
  | { action: 'attempt_snapshot'; attemptId?: string; attempt: Omit<PreparationAttempt, 'steps'> }
  | { action: 'step_snapshot'; attemptId?: string; stepSnapshot: PreparationStepSnapshot };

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
        data.snapshotCapturedAt <= 8_640_000_000_000_000)) &&
    typeof data.action === 'string'
  );
}

function parseSnapshot(payload: string): PreparationSnapshot | null {
  try {
    const data: unknown = JSON.parse(payload);
    if (!isRecord(data)) return null;
    const attemptId = typeof data.attemptId === 'string' ? data.attemptId : undefined;
    if (data.action === 'attempt_snapshot' && isRecord(data.attempt)) {
      return {
        action: data.action,
        ...(attemptId === undefined ? {} : { attemptId }),
        attempt: data.attempt as Omit<PreparationAttempt, 'steps'>,
      };
    }
    if (data.action === 'step_snapshot' && isRecord(data.stepSnapshot)) {
      return {
        action: data.action,
        ...(attemptId === undefined ? {} : { attemptId }),
        stepSnapshot: data.stepSnapshot as PreparationStepSnapshot,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export function utf8Tail(
  text: string,
  maxBytes: number = OUTPUT_TAIL_MAX_BYTES
): { text: string; truncated: boolean } {
  return appendOutputTail(undefined, text, maxBytes);
}

export function appendOutputTail(
  existing: string | undefined,
  chunk: string,
  maxBytes: number = OUTPUT_TAIL_MAX_BYTES
): { text: string; truncated: boolean } {
  const prefix = existing ?? '';
  if (chunk.length === 0) return { text: prefix, truncated: false };
  const combined = prefix.length === 0 ? chunk : `${prefix}${chunk}`;
  // A UTF-16 code unit encodes to one to three UTF-8 bytes (a surrogate pair
  // is four bytes for two units).
  if (combined.length * 3 <= maxBytes) return { text: combined, truncated: false };
  if (isAscii(combined)) {
    return combined.length <= maxBytes
      ? { text: combined, truncated: false }
      : { text: combined.slice(combined.length - maxBytes), truncated: true };
  }
  const bytes = UTF8_ENCODER.encode(combined);
  if (bytes.length <= maxBytes) return { text: combined, truncated: false };
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0b1100_0000) === 0b1000_0000) start++;
  return { text: UTF8_DECODER.decode(bytes.subarray(start)), truncated: true };
}

function isTerminal(
  status: PreparationAttempt['status'] | PreparationStepSnapshot['status']
): boolean {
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
  data: unknown,
  outputBuffer?: PreparationOutputBuffer
): boolean {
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
  const isOutput = data.action === 'step_output';
  if (outputBuffer !== undefined && !isOutput) outputBuffer.flush();
  const attemptId = data.attemptId;
  const attemptIdKey = attemptEntityId(attemptId);
  const bufferedAttempt = isOutput ? outputBuffer?.getAttempt(attemptIdKey) : undefined;
  const existingAttempt = bufferedAttempt ? null : eventQueries.findByEntityId(attemptIdKey);
  const existingAttemptSnapshot = existingAttempt ? parseSnapshot(existingAttempt.payload) : null;
  let attempt =
    bufferedAttempt?.attempt ??
    (existingAttemptSnapshot?.action === 'attempt_snapshot'
      ? existingAttemptSnapshot.attempt
      : undefined);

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
  const bufferedStep = isOutput ? outputBuffer?.getStep(entityId) : undefined;
  const existingStep = bufferedStep ? null : eventQueries.findByEntityId(entityId);
  const existingStepSnapshot = existingStep ? parseSnapshot(existingStep.payload) : null;
  let step =
    bufferedStep?.step ??
    (existingStepSnapshot?.action === 'step_snapshot'
      ? existingStepSnapshot.stepSnapshot
      : undefined);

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
      const tail = appendOutputTail(step.outputTail, data.output, OUTPUT_TAIL_MAX_BYTES);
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
  if (isOutput && outputBuffer !== undefined) {
    outputBuffer.bufferStepOutput({
      entityId,
      attemptIdKey,
      attempt: updatedAttempt,
      step,
      appendedBytes: utf8ByteLength(data.output),
      executionId: event.execution_id,
      sessionId: event.session_id,
      timestamp: event.timestamp,
    });
    return true;
  }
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

const STALE_RUNNING_ATTEMPT_TIMEOUT_MS = 15 * 60 * 1000;

/** Read the materialized snapshot of one attempt, without its steps. */
export function readPreparationAttempt(
  eventQueries: SessionEventQueries,
  attemptId: string
): Omit<PreparationAttempt, 'steps'> | null {
  const row = eventQueries.findByEntityId(attemptEntityId(attemptId));
  const snapshot = row ? parseSnapshot(row.payload) : null;
  return snapshot?.action === 'attempt_snapshot' ? snapshot.attempt : null;
}

export function comparePreparationSteps(
  a: PreparationStepSnapshot,
  b: PreparationStepSnapshot
): number {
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
  const attemptsById = new Map<string, PreparationAttempt>();
  const stepsById = new Map<string, PreparationStepSnapshot[]>();
  for (const row of eventQueries.findByEntityPrefix('preparation/attempt/')) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action === 'attempt_snapshot') {
      attemptsById.set(snapshot.attempt.id, { ...snapshot.attempt, steps: [] });
    } else if (snapshot?.action === 'step_snapshot') {
      const attemptId = snapshot.attemptId;
      if (attemptId === undefined) continue;
      const steps = stepsById.get(attemptId);
      if (steps === undefined) stepsById.set(attemptId, [snapshot.stepSnapshot]);
      else steps.push(snapshot.stepSnapshot);
    }
  }
  const attempts: PreparationAttempt[] = [];
  for (const [attemptId, attempt] of attemptsById) {
    const steps = (stepsById.get(attemptId) ?? [])
      .sort(comparePreparationSteps)
      .map(({ outputTail: _outputTail, outputTruncated: _outputTruncated, ...step }) => step);
    attempts.push({ ...attempt, steps });
  }
  return attempts.sort((a, b) => a.startedAt - b.startedAt);
}

export type PreparationOutcome = { status: 'completed' } | { status: 'failed'; safeError: string };

type BufferedStepOutput = {
  entityId: string;
  attempt: Omit<PreparationAttempt, 'steps'>;
  step: PreparationStepSnapshot;
  pendingBytes: number;
  executionId: string;
  sessionId: string;
  timestamp: number;
};

type BufferedAttemptSnapshot = {
  attemptIdKey: string;
  attempt: Omit<PreparationAttempt, 'steps'>;
  executionId: string;
  sessionId: string;
  timestamp: number;
};

export type PreparationOutputBuffer = {
  readonly size: number;
  getStep(entityId: string): BufferedStepOutput | undefined;
  getAttempt(attemptIdKey: string): BufferedAttemptSnapshot | undefined;
  bufferStepOutput(params: {
    entityId: string;
    attemptIdKey: string;
    attempt: Omit<PreparationAttempt, 'steps'>;
    step: PreparationStepSnapshot;
    appendedBytes: number;
    executionId: string;
    sessionId: string;
    timestamp: number;
  }): void;
  pendingAttemptRevision(attemptId: string): number | undefined;
  flush(): void;
  clear(): void;
};

/**
 * Coalesces streaming step output into bounded snapshot writes. Live events
 * still broadcast immediately; SQLite receives the latest step snapshot and
 * attempt revision when a non-output event arrives, a read/finalization
 * boundary flushes, the size threshold is reached, or the TTL timer fires.
 */
export function createPreparationOutputBuffer(options: {
  eventQueries: SessionEventQueries;
  maxEntries?: number;
  maxPendingBytes?: number;
  flushIntervalMs?: number;
  onFlushError?: (error: unknown) => void;
}): PreparationOutputBuffer {
  const maxEntries = options.maxEntries ?? OUTPUT_BUFFER_MAX_ENTRIES;
  const maxPendingBytes = options.maxPendingBytes ?? OUTPUT_BUFFER_MAX_PENDING_BYTES;
  const flushIntervalMs = options.flushIntervalMs ?? OUTPUT_BUFFER_FLUSH_MS;
  const onFlushError =
    options.onFlushError ??
    ((error: unknown) => {
      logger
        .withFields({ error: error instanceof Error ? error.message : String(error) })
        .warn('Buffered preparation output flush failed');
    });
  const steps = new Map<string, BufferedStepOutput>();
  const attempts = new Map<string, BufferedAttemptSnapshot>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearTimer(): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  }

  function flush(): void {
    clearTimer();
    if (steps.size === 0 && attempts.size === 0) return;
    const bufferedSteps = [...steps.values()];
    const bufferedAttempts = [...attempts.values()];
    steps.clear();
    attempts.clear();
    for (const entry of bufferedSteps) {
      try {
        writeSnapshot(
          options.eventQueries,
          {
            execution_id: entry.executionId,
            session_id: entry.sessionId,
            timestamp: entry.timestamp,
          },
          entry.entityId,
          entry.attempt,
          { action: 'step_snapshot', stepSnapshot: entry.step }
        );
      } catch (error) {
        onFlushError(error);
      }
    }
    for (const entry of bufferedAttempts) {
      try {
        writeSnapshot(
          options.eventQueries,
          {
            execution_id: entry.executionId,
            session_id: entry.sessionId,
            timestamp: entry.timestamp,
          },
          entry.attemptIdKey,
          entry.attempt,
          { action: 'attempt_snapshot', attempt: entry.attempt }
        );
      } catch (error) {
        onFlushError(error);
      }
    }
  }

  function clear(): void {
    clearTimer();
    steps.clear();
    attempts.clear();
  }

  return {
    get size() {
      return steps.size;
    },
    getStep: entityId => steps.get(entityId),
    getAttempt: attemptIdKey => attempts.get(attemptIdKey),
    bufferStepOutput(params) {
      if (!steps.has(params.entityId) && steps.size >= maxEntries) flush();
      const existing = steps.get(params.entityId);
      const pendingBytes = (existing?.pendingBytes ?? 0) + params.appendedBytes;
      const attempt = params.attempt;
      steps.set(params.entityId, {
        entityId: params.entityId,
        attempt,
        step: params.step,
        pendingBytes,
        executionId: params.executionId,
        sessionId: params.sessionId,
        timestamp: params.timestamp,
      });
      attempts.set(params.attemptIdKey, {
        attemptIdKey: params.attemptIdKey,
        attempt,
        executionId: params.executionId,
        sessionId: params.sessionId,
        timestamp: params.timestamp,
      });
      if (pendingBytes >= maxPendingBytes) flush();
      else if (timer === undefined) {
        timer = setTimeout(flush, flushIntervalMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }
    },
    pendingAttemptRevision(attemptId) {
      return attempts.get(attemptEntityId(attemptId))?.attempt.revision;
    },
    flush,
    clear,
  };
}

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

export function finalizeOtherRunningAttemptsForMessage(
  eventQueries: SessionEventQueries,
  triggerMessageId: string,
  keepAttemptId: string,
  timestamp: number
): StoredEvent[] {
  const events: StoredEvent[] = [];
  for (const row of getPreparationSnapshots(eventQueries)) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action !== 'attempt_snapshot') continue;
    const attempt = snapshot.attempt;
    if (
      attempt.status !== 'running' ||
      attempt.triggerMessageId !== triggerMessageId ||
      attempt.id === keepAttemptId
    ) {
      continue;
    }
    events.push(
      ...finalizePreparationAttempt(eventQueries, attempt.id, {
        status: 'completed',
        timestamp,
      })
    );
  }
  return events;
}

/**
 * Repair attempts stranded in 'running'. Preparation is hard-capped well
 * below this timeout, so a running attempt whose snapshots stopped updating
 * this long ago lost its terminal event (e.g. the wrapper's progress channel
 * dropped before `attempt_completed` was delivered). Rewrites the
 * materialized snapshots so replaying clients see a terminal attempt instead
 * of a forever-running one.
 */
export function reconcileStalePreparationAttempts(
  eventQueries: SessionEventQueries,
  options: { now: number; sessionPrepared: boolean }
): void {
  for (const row of eventQueries.findByEntityPrefix('preparation/attempt/')) {
    const snapshot = parseSnapshot(row.payload);
    if (snapshot?.action !== 'attempt_snapshot') continue;
    if (snapshot.attempt.status !== 'running') continue;
    if (options.now - row.timestamp < STALE_RUNNING_ATTEMPT_TIMEOUT_MS) continue;

    finalizePreparationAttempt(eventQueries, snapshot.attempt.id, {
      ...(options.sessionPrepared
        ? { status: 'completed' as const }
        : { status: 'failed' as const, safeError: 'Preparation did not complete' }),
      timestamp: row.timestamp,
    });
  }
}

/**
 * Map a 'preparing' stream event to the `cloud.status` broadcast that should
 * accompany legacy preparation, or null when none should be sent. V2 status
 * comes from the materialized attempt in the SDK.
 */
export function cloudStatusForPreparingEvent(
  data: unknown,
  _applied: boolean
): CloudStatusData['cloudStatus'] | null {
  if (!isRecord(data)) return null;
  if (data.version === 2) return null;
  const step = typeof data.step === 'string' ? { step: data.step } : {};
  const message = typeof data.message === 'string' ? { message: data.message } : {};
  if (data.step === 'ready') return { type: 'ready' };
  if (data.step === 'failed') return { type: 'error', ...message };
  return { type: 'preparing', ...step, ...message };
}

export function getPreparationSnapshots(eventQueries: SessionEventQueries): StoredEvent[] {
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
