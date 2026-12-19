import type {
  CloudStatusData,
  PreparationAttempt,
  PreparationStepSnapshot,
  PreparingEventDataV2,
} from '../shared/protocol.js';
import type { EventQueries } from './queries/index.js';
import type { StoredEvent } from '../websocket/types.js';
import { logger } from '../logger.js';

const OUTPUT_TAIL_MAX_BYTES = 65_536;

/** Bounded pending setup-command output limits. */
export const PREPARATION_OUTPUT_MAX_BYTES = OUTPUT_TAIL_MAX_BYTES;
export const PREPARATION_OUTPUT_MAX_ENTRIES = 64;
export const PREPARATION_OUTPUT_FLUSH_MS = 100;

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
        data.snapshotCapturedAt <= 8_640_000_000_000_000)) &&
    typeof data.action === 'string'
  );
}

function parseSnapshotWithAttemptId(
  payload: string
): { snapshot: PreparationSnapshot; attemptId: string | undefined } | null {
  try {
    const data: unknown = JSON.parse(payload);
    if (!isRecord(data)) return null;
    const attemptId = typeof data.attemptId === 'string' ? data.attemptId : undefined;
    if (data.action === 'attempt_snapshot' && isRecord(data.attempt)) {
      return {
        snapshot: {
          action: data.action,
          attempt: data.attempt as Omit<PreparationAttempt, 'steps'>,
        },
        attemptId,
      };
    }
    if (data.action === 'step_snapshot' && isRecord(data.stepSnapshot)) {
      return {
        snapshot: {
          action: data.action,
          stepSnapshot: data.stepSnapshot as PreparationStepSnapshot,
        },
        attemptId,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function parseSnapshot(payload: string): PreparationSnapshot | null {
  return parseSnapshotWithAttemptId(payload)?.snapshot ?? null;
}

type Utf8CodePoint = { length: number; bytes: number; loneSurrogate: boolean };

function utf8CodePointAt(text: string, index: number): Utf8CodePoint {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { length: 1, bytes: 1, loneSurrogate: false };
  if (code < 0x800) return { length: 1, bytes: 2, loneSurrogate: false };
  if (code >= 0xd800 && code <= 0xdbff) {
    if (index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        return { length: 2, bytes: 4, loneSurrogate: false };
      }
    }
    return { length: 1, bytes: 3, loneSurrogate: true };
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    return { length: 1, bytes: 3, loneSurrogate: true };
  }
  return { length: 1, bytes: 3, loneSurrogate: false };
}

function scanUtf8(text: string): { bytes: number; hasLoneSurrogate: boolean } {
  let bytes = 0;
  let hasLoneSurrogate = false;
  for (let index = 0; index < text.length;) {
    const point = utf8CodePointAt(text, index);
    bytes += point.bytes;
    hasLoneSurrogate ||= point.loneSurrogate;
    index += point.length;
  }
  return { bytes, hasLoneSurrogate };
}

export function utf8Tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (text.length === 0) return { text, truncated: false };
  if (text.length <= maxBytes && isAscii(text)) return { text, truncated: false };
  // Every UTF-16 code unit encodes to at most three UTF-8 bytes.
  if (text.length * 3 <= maxBytes) return { text, truncated: false };
  const bytes = UTF8_ENCODER.encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0b1100_0000) === 0b1000_0000) start++;
  return { text: UTF8_DECODER.decode(bytes.subarray(start)), truncated: true };
}

/**
 * Apply the default `TextDecoder` normalization that `utf8Tail` performs on a
 * truncated suffix: a lone surrogate becomes U+FFFD and a leading UTF-8 BOM is
 * stripped.
 */
function normalizeTruncatedTail(text: string, hasLoneSurrogate: boolean): string {
  if (hasLoneSurrogate) return UTF8_DECODER.decode(UTF8_ENCODER.encode(text));
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Append to an already-truncated UTF-8 tail without re-encoding or decoding
 * the whole retained tail. The result is byte-for-byte the same as
 * `utf8Tail(existing + output, maxBytes)`.
 */
export function appendUtf8Tail(
  existing: string | undefined,
  output: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const base = existing ?? '';
  if (base.length === 0) return utf8Tail(output, maxBytes);
  if (output.length === 0) return utf8Tail(base, maxBytes);

  const baseLast = base.charCodeAt(base.length - 1);
  const outputFirst = output.charCodeAt(0);
  if (baseLast >= 0xd800 && baseLast <= 0xdbff && outputFirst >= 0xdc00 && outputFirst <= 0xdfff) {
    // A surrogate pair can span the join; encoding the two halves separately
    // would replace each half with U+FFFD instead of one four-byte character.
    return utf8Tail(base + output, maxBytes);
  }

  if (isAscii(base) && isAscii(output)) {
    const total = base.length + output.length;
    if (total <= maxBytes) return { text: base + output, truncated: false };
    if (output.length >= maxBytes) {
      return { text: output.slice(output.length - maxBytes), truncated: true };
    }
    return {
      text: base.slice(base.length - (maxBytes - output.length)) + output,
      truncated: true,
    };
  }

  if (output.length >= maxBytes) {
    return { text: utf8Tail(output, maxBytes).text, truncated: true };
  }

  const baseScan = scanUtf8(base);
  const outputScan = scanUtf8(output);
  if (outputScan.bytes >= maxBytes) {
    if (outputScan.bytes > maxBytes) {
      return { text: utf8Tail(output, maxBytes).text, truncated: true };
    }
    // The whole output fits exactly, but decoding its UTF-8 bytes normalizes a
    // leading BOM and replaces any lone surrogate just like the combined tail.
    return { text: normalizeTruncatedTail(output, outputScan.hasLoneSurrogate), truncated: true };
  }
  const totalBytes = baseScan.bytes + outputScan.bytes;
  if (totalBytes <= maxBytes) return { text: base + output, truncated: false };
  if (baseScan.hasLoneSurrogate || outputScan.hasLoneSurrogate) {
    return utf8Tail(base + output, maxBytes);
  }

  // Drop whole code points until the remaining suffix fits in maxBytes.
  // Skipping the code point that straddles the byte cutoff matches the
  // continuation-byte skip in utf8Tail.
  const drop = totalBytes - maxBytes;
  let index = 0;
  let dropped = 0;
  while (index < base.length && dropped < drop) {
    const point = utf8CodePointAt(base, index);
    dropped += point.bytes;
    index += point.length;
  }
  return {
    text: normalizeTruncatedTail(base.slice(index) + output, false),
    truncated: true,
  };
}

export type PreparationOutputBufferEntry = { key: string; output: string; truncated: boolean };

export type PreparationOutputBuffer = {
  append(key: string, output: string): void;
  flush(): void;
  clear(): void;
};

/**
 * Bounded coalescing buffer for streamed setup-command output. Output chunks
 * for the same step are concatenated until the caller flushes (before any
 * non-output setup event, lifecycle transition, or preparation read, and at
 * the end of each event delivery for durability, after which the timer only
 * bounds the buffer during a long delivery). Pending bytes per entry and the
 * number of pending entries are bounded, and a chunk that would exceed an
 * entry's byte cap flushes first so no buffered payload grows past the cap.
 * Each entry carries whether the buffer truncated its output so the
 * materialized step can preserve that flag. Entries are dropped as soon as
 * their flush succeeds; a failed flush keeps only the entries that did not
 * succeed so a retry never replays already-applied output.
 */
export function createPreparationOutputBuffer(input: {
  flush: (entries: PreparationOutputBufferEntry[]) => void;
  onFlushError?: (error: unknown) => void;
  maxEntries?: number;
  maxBytesPerEntry?: number;
  flushMs?: number;
}): PreparationOutputBuffer {
  const maxEntries = input.maxEntries ?? PREPARATION_OUTPUT_MAX_ENTRIES;
  const maxBytesPerEntry = input.maxBytesPerEntry ?? PREPARATION_OUTPUT_MAX_BYTES;
  const flushMs = input.flushMs ?? PREPARATION_OUTPUT_FLUSH_MS;
  const onFlushError = input.onFlushError ?? (() => {});
  // Keep chunks separate and track the UTF-8 byte total incrementally so
  // appending a chunk never rescans or flattens the accumulated entry.
  const entries = new Map<string, { chunks: string[]; bytes: number; truncated: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function joinChunks(chunks: string[]): string {
    return chunks.length === 1 ? chunks[0] : chunks.join('');
  }

  function reportFlush(entriesToFlush: PreparationOutputBufferEntry[]): boolean {
    if (entriesToFlush.length === 0) return true;
    try {
      input.flush(entriesToFlush);
      return true;
    } catch (error) {
      onFlushError(error);
      return false;
    }
  }

  function arm(): void {
    timer ??= setTimeout(() => {
      timer = undefined;
      flush();
    }, flushMs);
  }

  function flushKey(key: string): boolean {
    const entry = entries.get(key);
    if (entry === undefined) return true;
    if (!reportFlush([{ key, output: joinChunks(entry.chunks), truncated: entry.truncated }]))
      return false;
    entries.delete(key);
    if (entries.size === 0) {
      clearTimeout(timer);
      timer = undefined;
    }
    return true;
  }

  function flush(): void {
    clearTimeout(timer);
    timer = undefined;
    if (entries.size === 0) return;
    // Flush entries one at a time and drop each as soon as it succeeds, so a
    // failure partway through the batch cannot replay earlier entries and
    // duplicate their output on the next flush.
    for (const [key, entry] of entries) {
      if (reportFlush([{ key, output: joinChunks(entry.chunks), truncated: entry.truncated }])) {
        entries.delete(key);
      }
    }
    if (entries.size > 0) arm();
  }

  function setBoundedTail(
    key: string,
    existing: string | undefined,
    existingTruncated: boolean,
    output: string
  ): void {
    const { text, truncated } = appendUtf8Tail(existing, output, maxBytesPerEntry);
    entries.set(key, {
      chunks: [text],
      bytes: scanUtf8(text).bytes,
      truncated: existingTruncated || truncated,
    });
  }

  function makeRoom(): void {
    if (entries.size < maxEntries) return;
    const oldest = entries.keys().next().value;
    if (oldest === undefined) return;
    if (!flushKey(oldest)) {
      // Repeated flush failures must not grow the pending-entry set past its
      // cap: evict the oldest unflushable entry to make room for the new key.
      entries.delete(oldest);
    }
  }

  function append(key: string, output: string): void {
    if (output.length === 0) return;
    const outputBytes = scanUtf8(output).bytes;
    const oversized = outputBytes > maxBytesPerEntry;
    const existing = entries.get(key);
    if (existing === undefined) {
      if (oversized) {
        if (reportFlush([{ key, output, truncated: false }])) return;
        makeRoom();
        setBoundedTail(key, undefined, false, output);
        arm();
        return;
      }
      makeRoom();
      entries.set(key, { chunks: [output], bytes: outputBytes, truncated: false });
      arm();
      return;
    }
    if (existing.bytes + outputBytes <= maxBytesPerEntry) {
      existing.chunks.push(output);
      existing.bytes += outputBytes;
      arm();
      return;
    }
    // Keep memory bounded without splitting a chunk: flush the existing entry
    // before replacing it when appending would push it past the byte cap.
    const flushed = flushKey(key);
    if (flushed) {
      if (oversized) {
        if (reportFlush([{ key, output, truncated: false }])) return;
        setBoundedTail(key, undefined, false, output);
      } else {
        entries.set(key, { chunks: [output], bytes: outputBytes, truncated: false });
      }
      arm();
      return;
    }
    // The pending entry could not be flushed. Keep only the latest bounded
    // tail so repeated failures cannot exceed the byte cap, and avoid issuing
    // an out-of-order flush for a new oversized chunk.
    setBoundedTail(key, joinChunks(existing.chunks), existing.truncated, output);
    arm();
  }

  function clear(): void {
    clearTimeout(timer);
    timer = undefined;
    entries.clear();
  }

  return { append, flush, clear };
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
  eventQueries: EventQueries,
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
  eventQueries: EventQueries,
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
  eventQueries: EventQueries,
  event: Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'>,
  data: unknown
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
      const tail = appendUtf8Tail(step.outputTail, data.output, OUTPUT_TAIL_MAX_BYTES);
      step = {
        ...step,
        outputTail: tail.text,
        outputTruncated:
          step.outputTruncated === true || tail.truncated || data.outputTruncated === true,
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

const STALE_RUNNING_ATTEMPT_TIMEOUT_MS = 15 * 60 * 1000;

/** Read the materialized snapshot of one attempt, without its steps. */
export function readPreparationAttempt(
  eventQueries: EventQueries,
  attemptId: string
): Omit<PreparationAttempt, 'steps'> | null {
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
  eventQueries: EventQueries,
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
  eventQueries: EventQueries,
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
export function listPreparationAttempts(eventQueries: EventQueries): PreparationAttempt[] {
  const attemptsById = new Map<
    string,
    { attempt?: Omit<PreparationAttempt, 'steps'>; steps: PreparationAttempt['steps'] }
  >();
  for (const row of eventQueries.findByEntityPrefix('preparation/attempt/')) {
    const parsed = parseSnapshotWithAttemptId(row.payload);
    if (parsed === null) continue;
    if (parsed.snapshot.action === 'attempt_snapshot') {
      const existing = attemptsById.get(parsed.snapshot.attempt.id);
      if (existing === undefined) {
        attemptsById.set(parsed.snapshot.attempt.id, {
          attempt: parsed.snapshot.attempt,
          steps: [],
        });
      } else {
        existing.attempt = parsed.snapshot.attempt;
      }
      continue;
    }
    const attemptId = parsed.attemptId;
    if (attemptId === undefined) continue;
    // Step output is left out: only an opened step shows it, so strip the tail
    // as soon as the row is parsed instead of retaining discarded 64 KB strings.
    const {
      outputTail: _outputTail,
      outputTruncated: _outputTruncated,
      ...step
    } = parsed.snapshot.stepSnapshot;
    const existing = attemptsById.get(attemptId);
    if (existing === undefined) {
      // Attempt snapshots normally precede their steps in scan order; keep a
      // placeholder so out-of-order rows still attach once the attempt is seen.
      attemptsById.set(attemptId, { steps: [step] });
      continue;
    }
    existing.steps.push(step);
  }
  const attempts: PreparationAttempt[] = [];
  for (const entry of attemptsById.values()) {
    if (entry.attempt === undefined) continue;
    entry.steps.sort(comparePreparationSteps);
    attempts.push({ ...entry.attempt, steps: entry.steps });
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
  eventQueries: EventQueries,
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
  eventQueries: EventQueries,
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
  eventQueries: EventQueries,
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

export function getPreparationSnapshots(eventQueries: EventQueries): StoredEvent[] {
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
