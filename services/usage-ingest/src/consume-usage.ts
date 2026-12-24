import {
  ENKRYPT_USAGE_WRITE_PATH,
  EXA_USAGE_WRITE_PATH,
  MAX_ENKRYPT_USAGE_BATCH_SIZE,
  MAX_EXA_USAGE_BATCH_SIZE,
  MAX_LLM_USAGE_BATCH_SIZE,
  type EnkryptUsageWrite,
  type ExaUsageRecord,
  type LlmUsageQueueMessage,
  type UsageWriterAdmissionRejectionReason,
} from '@kilocode/usage-contracts';
import {
  recordLlmUsage,
  recordLlmUsageBatch,
  recordEnkryptUsage,
  recordEnkryptUsageBatch,
  recordExaUsage,
  recordExaUsageBatch,
  type EnkryptUsageBatchWriteOutcome,
  type EnkryptUsageWriteOutcome,
  type ExaUsageBatchWriteOutcome,
  type ExaUsageWriteOutcome,
  type LlmUsageBatchWriteOutcome,
  type LlmUsageWriteOutcome,
  type UsageWriterConfig,
} from '@kilocode/worker-utils/usage-writer-client';
import type { Env } from './publish-usage';
import { logSafely, queueMetrics } from './diagnostics';
import { logFinalAttemptFailure } from './final-attempt';
import { parseQueuedUsage, type QueuedUsage } from './queued-usage';
import { usageRetryDelaySeconds } from './retry-policy';
import { CANONICAL_WEB_ORIGINS, pinnedOrigin } from './pinned-destination';
import { createWriterCredentials, type WriterCredential } from './writer-auth';

const INVOCATION_BUDGET_MS = 840_000;
const MIN_LAUNCH_REMAINING_MS = 180_000;
const PROCESSING_SLOTS = 2;

const LLM_WRITER_PATH = '/api/internal/usage/record';

/** The three writer endpoints of one batch, all siblings of the validated origin. */
type WriterEndpoints = { llm: string; enkrypt: string; exa: string };

/** One batch's validated destination and the credential reader bound to its binding. */
type BatchWriter = { endpoints: WriterEndpoints; credential: () => Promise<WriterCredential> };

// Select a stable baseline without consuming the randomness used by retry policy.
function sampleDelivery(messageId: string, attempts: number): boolean {
  let hash = 0;
  for (const char of `${messageId}:${attempts}`) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  }
  return hash % 100 === 0;
}

type Diagnostics = { batch_size: number; handler_entry_at_ms: number };

function diagnosticFields(entryAtMs: number, batch: MessageBatch<unknown>): Diagnostics {
  return { batch_size: batch.messages.length, handler_entry_at_ms: entryAtMs };
}

export function handleQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  ctx?: ExecutionContext
): Promise<void> {
  // One validation per batch, before any message can mint: an invalid destination fails every
  // delivery, and the batch never presents a credential to it.
  const endpoints = writerEndpoints(env);
  const writer: BatchWriter | null =
    endpoints === null ? null : { endpoints, credential: createWriterCredentials(env, ctx) };
  return processQueue(batch, env, writer, Date.now(), performance.now());
}

type Failure = {
  kind: 'unavailable';
  reason:
    | 'missing_config'
    | 'http_error'
    | 'invalid_response'
    | 'not_recorded'
    | 'timeout'
    | 'request_failed'
    | 'invalid_event'
    | 'unsupported_kind'
    | 'invocation_budget'
    | 'writer_token_unavailable'
    | 'batch_overloaded';
  status?: number;
  admissionReason?: UsageWriterAdmissionRejectionReason;
  classOnly?: true;
};

type SettledRecord = { kind: 'settled'; outcome: 'recorded' | 'duplicate' | 'rejected' };

type RecordSettlement = SettledRecord | Failure;

type SingleWriteOutcome =
  | LlmUsageWriteOutcome
  | EnkryptUsageWriteOutcome
  | EnkryptUsageBatchWriteOutcome
  | ExaUsageWriteOutcome;

type ChunkWriteContext = {
  overloadState: { overloaded: boolean };
  lastLaunchAtMs: number;
};

type EndpointKind = 'llm' | 'enkrypt' | 'exa';

type PreparedEntry = {
  message: Message<unknown>;
  parsed: QueuedUsage;
  timestampMs: number;
};

type ChunkRecord = {
  entry: PreparedEntry;
  record: LlmUsageQueueMessage | EnkryptUsageWrite | ExaUsageRecord;
};

type Chunk = {
  kind: EndpointKind;
  records: ChunkRecord[];
};

type EntryDisposition = {
  acknowledged: boolean;
  outcome: 'recorded' | 'duplicate' | 'rejected' | 'unavailable';
  failure?: Failure;
  writerDurationMs?: number;
  slotWaitMs: number;
};

function failureFromOutcome(outcome: Failure): Failure {
  return {
    kind: 'unavailable',
    reason: outcome.reason,
    ...(outcome.status === undefined ? {} : { status: outcome.status }),
    ...(outcome.admissionReason === undefined ? {} : { admissionReason: outcome.admissionReason }),
    ...(outcome.classOnly ? { classOnly: true as const } : {}),
  };
}

function isOverloadFailure(failure: Failure): boolean {
  const status = failure.reason === 'http_error' ? failure.status : undefined;
  return status === 503 || (status === 429 && !failure.classOnly);
}

function unavailablePriority(failure: Failure): number {
  const status = failure.reason === 'http_error' ? failure.status : undefined;
  if (status === 503 || (status === 429 && !failure.classOnly)) return 2;
  if (failure.admissionReason !== undefined) return 1;
  return 0;
}

function strongerFailure(current: Failure | undefined, candidate: Failure): Failure {
  if (!current || unavailablePriority(candidate) > unavailablePriority(current)) return candidate;
  return current;
}

function settleSingle(outcome: SingleWriteOutcome): RecordSettlement {
  if (outcome.kind === 'unavailable') return failureFromOutcome(outcome);
  return { kind: 'settled', outcome: outcome.kind };
}

/**
 * A writer predating batch support rejects a batch body before writing anything. Replay the
 * chunk sequentially, but stop once a peer or this replay reports overload or the invocation is
 * past its launch budget, so the fallback cannot outlive the batch call it replaces.
 */
async function replayChunkSequentially<T>(
  records: T[],
  write: (record: T) => Promise<SingleWriteOutcome>,
  context: ChunkWriteContext
): Promise<RecordSettlement[]> {
  const results: RecordSettlement[] = [];
  for (let index = 0; index < records.length; index++) {
    if (context.overloadState.overloaded) {
      for (; index < records.length; index++)
        results.push({ kind: 'unavailable', reason: 'batch_overloaded' });
      break;
    }
    if (performance.now() > context.lastLaunchAtMs) {
      for (; index < records.length; index++)
        results.push({ kind: 'unavailable', reason: 'invocation_budget' });
      break;
    }
    const settlement = settleSingle(await write(records[index]));
    results.push(settlement);
    if (settlement.kind === 'unavailable' && isOverloadFailure(settlement))
      context.overloadState.overloaded = true;
  }
  return results;
}

function isBatchRejectedBeforeWrites(outcome: {
  kind: string;
  reason?: string;
  status?: number;
}): boolean {
  return (
    outcome.kind === 'unavailable' && outcome.reason === 'http_error' && outcome.status === 400
  );
}

async function writeLlmChunk(
  records: LlmUsageQueueMessage[],
  config: UsageWriterConfig,
  context: ChunkWriteContext
): Promise<RecordSettlement[]> {
  if (records.length === 1) return [settleSingle(await recordLlmUsage(records[0], config))];
  const outcome: LlmUsageBatchWriteOutcome = await recordLlmUsageBatch(records, config);
  if (outcome.kind === 'unavailable') {
    if (isBatchRejectedBeforeWrites(outcome))
      return replayChunkSequentially(records, record => recordLlmUsage(record, config), context);
    const failure = failureFromOutcome(outcome);
    return records.map(() => failure);
  }
  return outcome.result.map(result =>
    result.status === 'not_recorded'
      ? { kind: 'unavailable' as const, reason: 'not_recorded' as const }
      : { kind: 'settled' as const, outcome: result.status }
  );
}

async function writeEnkryptChunk(
  records: EnkryptUsageWrite[],
  config: UsageWriterConfig,
  context: ChunkWriteContext
): Promise<RecordSettlement[]> {
  if (records.length === 1) return [settleSingle(await recordEnkryptUsage(records[0], config))];
  const outcome: EnkryptUsageBatchWriteOutcome = await recordEnkryptUsageBatch(records, config);
  if (outcome.kind === 'unavailable') {
    if (isBatchRejectedBeforeWrites(outcome))
      return replayChunkSequentially(
        records,
        record => recordEnkryptUsage(record, config),
        context
      );
    const failure = failureFromOutcome(outcome);
    return records.map(() => failure);
  }
  return outcome.result.results.map(result => ({
    kind: 'settled' as const,
    outcome: result.status,
  }));
}

async function writeExaChunk(
  records: ExaUsageRecord[],
  config: UsageWriterConfig,
  context: ChunkWriteContext
): Promise<RecordSettlement[]> {
  if (records.length === 1) return [settleSingle(await recordExaUsage(records[0], config))];
  const outcome: ExaUsageBatchWriteOutcome = await recordExaUsageBatch(records, config);
  if (outcome.kind === 'unavailable') {
    if (isBatchRejectedBeforeWrites(outcome))
      return replayChunkSequentially(records, record => recordExaUsage(record, config), context);
    const failure = failureFromOutcome(outcome);
    return records.map(() => failure);
  }
  return outcome.result.results.map(result => ({
    kind: 'settled' as const,
    outcome: result.status,
  }));
}

function writeChunk(
  chunk: Chunk,
  config: UsageWriterConfig,
  context: ChunkWriteContext
): Promise<RecordSettlement[]> {
  if (chunk.kind === 'llm')
    return writeLlmChunk(
      chunk.records.map(record => record.record as LlmUsageQueueMessage),
      config,
      context
    );
  if (chunk.kind === 'enkrypt')
    return writeEnkryptChunk(
      chunk.records.map(record => record.record as EnkryptUsageWrite),
      config,
      context
    );
  return writeExaChunk(
    chunk.records.map(record => record.record as ExaUsageRecord),
    config,
    context
  );
}

function usageIdentity(parsed: QueuedUsage, llmFields: (usage: LlmUsageQueueMessage) => object) {
  if (parsed.kind === 'llm') return llmFields(parsed.usage);
  if (parsed.kind === 'enkrypt_usage_batch') {
    return { usage_id: parsed.records[0].id, usage_kind: parsed.kind };
  }
  if (parsed.kind === 'enkrypt_usage' || parsed.kind === 'exa_usage') {
    return { usage_id: parsed.record.id, usage_kind: parsed.kind };
  }
  return parsed.usageKind === 'llm' ? {} : { usage_kind: parsed.usageKind };
}

async function processQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  writer: BatchWriter | null,
  entryAtMs: number,
  startedAtMs: number
): Promise<void> {
  const lastLaunchAtMs = startedAtMs + INVOCATION_BUDGET_MS - MIN_LAUNCH_REMAINING_MS;
  const diagnostics = diagnosticFields(entryAtMs, batch);
  const batchId = crypto.randomUUID();
  const overloadState = { overloaded: false };
  const unexpectedErrors: unknown[] = [];
  const entries: PreparedEntry[] = [];

  function tryRetryUnexpected(message: Message<unknown>, reason: string): void {
    try {
      logFinalAttemptFailure(message, batch.queue, reason);
      message.retry();
    } catch (error) {
      unexpectedErrors.push(error);
    }
  }

  for (const message of batch.messages) {
    try {
      const parsed = parseQueuedUsage(message.body);
      const timestampMs = message.timestamp.getTime();
      const entry: PreparedEntry = { message, parsed, timestampMs };
      entries.push(entry);
      logSafely('info', () => ({
        event: 'usage_ingest_handler_entry',
        queue: batch.queue,
        batch_id: batchId,
        ...diagnostics,
        message_start_at_ms: Date.now(),
        queue_message_id: message.id,
        message_timestamp_ms: timestampMs,
        delivery_attempts: message.attempts,
        ...usageIdentity(parsed, usage => ({
          usage_id: usage.core.id,
          event_created_at_ms: Date.parse(usage.core.created_at),
        })),
        ...queueMetrics(batch),
      }));
    } catch (error) {
      unexpectedErrors.push(error);
      tryRetryUnexpected(message, 'unexpected_error');
    }
  }

  function logAndDispose(entry: PreparedEntry, disposition: EntryDisposition): void {
    const { message, parsed, timestampMs } = entry;
    const acknowledged = disposition.acknowledged;
    const failure = disposition.failure;
    const writerStatus = failure?.reason === 'http_error' ? failure.status : undefined;
    const admissionReason =
      failure?.reason === 'http_error' && failure.status === 429
        ? failure.admissionReason
        : undefined;
    const overloaded = failure !== undefined && isOverloadFailure(failure);
    const retryDelaySeconds = acknowledged
      ? undefined
      : usageRetryDelaySeconds(message.attempts, admissionReason !== undefined);
    const queueWaitMs = Math.max(0, Date.now() - timestampMs);
    const handlerEntryQueueAgeMs = Math.max(0, entryAtMs - timestampMs);
    logSafely(acknowledged ? 'info' : 'warn', () => ({
      event: 'usage_ingest_processing',
      queue: batch.queue,
      batch_id: batchId,
      ...diagnostics,
      outcome: disposition.outcome,
      ...(failure === undefined ? {} : { reason: failure.reason }),
      queue_action: acknowledged ? 'ack' : 'retry',
      ...(retryDelaySeconds === undefined
        ? {}
        : {
            retry_class: admissionReason === undefined ? 'conservative' : 'admission',
            retry_delay_seconds: retryDelaySeconds,
            ...(admissionReason === undefined ? {} : { admission_reason: admissionReason }),
          }),
      ...(writerStatus === 429 || writerStatus === 503 ? { writer_status: writerStatus } : {}),
      ...(overloaded ? { invocation_failure: 'writer_overloaded' } : {}),
      queue_message_id: message.id,
      delivery_attempts: message.attempts,
      queue_wait_ms: queueWaitMs,
      ...(Math.max(
        handlerEntryQueueAgeMs,
        queueWaitMs,
        disposition.slotWaitMs,
        disposition.writerDurationMs ?? 0
      ) >= 1000 || sampleDelivery(message.id, message.attempts)
        ? {
            handler_entry_queue_age_ms: handlerEntryQueueAgeMs,
            slot_wait_ms: disposition.slotWaitMs,
          }
        : {}),
      ...usageIdentity(parsed, usage => ({
        usage_id: usage.core.id,
        event_age_ms: Math.max(0, Date.now() - Date.parse(usage.core.created_at)),
      })),
      ...(disposition.writerDurationMs === undefined
        ? {}
        : { writer_duration_ms: disposition.writerDurationMs }),
    }));
    try {
      if (acknowledged) message.ack();
      else {
        logFinalAttemptFailure(message, batch.queue, failure?.reason ?? 'unexpected_error');
        if (retryDelaySeconds === undefined) message.retry();
        else message.retry({ delaySeconds: retryDelaySeconds });
      }
    } catch (error) {
      unexpectedErrors.push(error);
    }
  }

  // Invalid messages settle immediately, without a writer call.
  for (const entry of entries) {
    if (entry.parsed.kind !== 'invalid') continue;
    const slotWaitMs = Math.max(0, Math.round(performance.now() - startedAtMs));
    logAndDispose(entry, {
      acknowledged: false,
      outcome: 'unavailable',
      failure: { kind: 'unavailable', reason: entry.parsed.reason },
      slotWaitMs,
    });
  }

  const validEntries = entries.filter(
    (entry): entry is PreparedEntry & { parsed: Exclude<QueuedUsage, { kind: 'invalid' }> } =>
      entry.parsed.kind !== 'invalid'
  );

  const chunks: Chunk[] = [];
  const currentChunk: Partial<Record<EndpointKind, Chunk>> = {};
  for (const entry of validEntries) {
    let kind: EndpointKind;
    let records: Array<LlmUsageQueueMessage | EnkryptUsageWrite | ExaUsageRecord>;
    if (entry.parsed.kind === 'llm') {
      kind = 'llm';
      records = [entry.parsed.usage];
    } else if (entry.parsed.kind === 'exa_usage') {
      kind = 'exa';
      records = [entry.parsed.record];
    } else if (entry.parsed.kind === 'enkrypt_usage_batch') {
      kind = 'enkrypt';
      records = entry.parsed.records;
    } else {
      kind = 'enkrypt';
      records = [entry.parsed.record];
    }
    const limit =
      kind === 'llm'
        ? MAX_LLM_USAGE_BATCH_SIZE
        : kind === 'enkrypt'
          ? MAX_ENKRYPT_USAGE_BATCH_SIZE
          : MAX_EXA_USAGE_BATCH_SIZE;
    let chunk = currentChunk[kind];
    if (!chunk || chunk.records.length + records.length > limit) {
      chunk = { kind, records: [] };
      chunks.push(chunk);
      currentChunk[kind] = chunk;
    }
    for (const record of records) chunk.records.push({ entry, record });
  }

  let nextChunk = 0;
  async function processChunk(chunk: Chunk): Promise<void> {
    const started = performance.now();
    const slotWaitMs = Math.max(0, Math.round(started - startedAtMs));
    const chunkEntries = [...new Set(chunk.records.map(record => record.entry))];
    const finishAll = (failure: Failure, writerDurationMs?: number) => {
      for (const entry of chunkEntries)
        logAndDispose(entry, {
          acknowledged: false,
          outcome: 'unavailable',
          failure,
          writerDurationMs,
          slotWaitMs,
        });
    };
    if (overloadState.overloaded) {
      finishAll({ kind: 'unavailable', reason: 'batch_overloaded' });
      return;
    }
    if (writer === null) {
      finishAll({ kind: 'unavailable', reason: 'missing_config' });
      return;
    }
    if (performance.now() > lastLaunchAtMs) {
      finishAll({ kind: 'unavailable', reason: 'invocation_budget' });
      return;
    }
    const credential = await writer.credential();
    if ('unavailable' in credential) {
      finishAll({ kind: 'unavailable', reason: credential.unavailable });
      return;
    }
    if (overloadState.overloaded) {
      finishAll({ kind: 'unavailable', reason: 'batch_overloaded' });
      return;
    }
    const writerStartedAt = performance.now();
    if (writerStartedAt > lastLaunchAtMs) {
      finishAll({ kind: 'unavailable', reason: 'invocation_budget' });
      return;
    }
    const endpoint =
      chunk.kind === 'llm'
        ? writer.endpoints.llm
        : chunk.kind === 'enkrypt'
          ? writer.endpoints.enkrypt
          : writer.endpoints.exa;
    const config: UsageWriterConfig = {
      ...credential,
      url: endpoint,
      protectionBypass: env.USAGE_WRITER_PROTECTION_BYPASS,
      source: 'queue',
    };
    const settlements = await writeChunk(chunk, config, { overloadState, lastLaunchAtMs });
    const writerDurationMs = Math.round(performance.now() - writerStartedAt);
    const byEntry = new Map<PreparedEntry, RecordSettlement[]>();
    chunk.records.forEach((record, index) => {
      const list = byEntry.get(record.entry) ?? [];
      list.push(settlements[index]);
      byEntry.set(record.entry, list);
    });
    if (
      settlements.some(
        settlement => settlement.kind === 'unavailable' && isOverloadFailure(settlement)
      )
    )
      overloadState.overloaded = true;
    for (const entry of chunkEntries) {
      const recordSettlements = byEntry.get(entry) ?? [];
      const failures = recordSettlements.filter(
        (settlement): settlement is Failure => settlement.kind === 'unavailable'
      );
      if (failures.length > 0) {
        const failure = failures.reduce<Failure>(
          (current, candidate) => strongerFailure(current, candidate),
          failures[0]
        );
        if (isOverloadFailure(failure)) overloadState.overloaded = true;
        logAndDispose(entry, {
          acknowledged: false,
          outcome: 'unavailable',
          failure,
          writerDurationMs,
          slotWaitMs,
        });
        continue;
      }
      const settled = recordSettlements.filter(
        (settlement): settlement is SettledRecord => settlement.kind === 'settled'
      );
      const outcome = settled.every(settlement => settlement.outcome === 'duplicate')
        ? 'duplicate'
        : settled.every(settlement => settlement.outcome === 'rejected')
          ? 'rejected'
          : 'recorded';
      logAndDispose(entry, {
        acknowledged: true,
        outcome,
        writerDurationMs,
        slotWaitMs,
      });
    }
  }

  async function runSlot(): Promise<void> {
    while (nextChunk < chunks.length) {
      const chunk = chunks[nextChunk++];
      try {
        await processChunk(chunk);
      } catch (error) {
        unexpectedErrors.push(error);
        const entriesInChunk = [...new Set(chunk.records.map(record => record.entry))];
        for (const entry of entriesInChunk) tryRetryUnexpected(entry.message, 'unexpected_error');
      }
    }
  }

  await Promise.allSettled(
    Array.from({ length: Math.min(PROCESSING_SLOTS, chunks.length) }, () => runSlot())
  );

  if (overloadState.overloaded)
    throw new Error(
      'Usage writer overloaded (HTTP 429/503)' +
        (unexpectedErrors.length > 0 ? `; unexpected errors: ${unexpectedErrors.length}` : ''),
      unexpectedErrors.length > 0 ? { cause: unexpectedErrors[0] } : undefined
    );
  if (unexpectedErrors.length > 0) throw unexpectedErrors[0];
}

/**
 * The batch's writer endpoints: `USAGE_WRITER_URL` must be the canonical LLM record URL of this
 * deployment's environment, or an explicit loopback URL for local development. Any other URL is
 * missing configuration, so no credential is minted and the record is retried, never sent
 * elsewhere. The Enkrypt and Exa writers are siblings of that validated origin.
 */
function writerEndpoints(env: Env): WriterEndpoints | null {
  const canonical =
    env.STS_ENVIRONMENT === undefined ? undefined : CANONICAL_WEB_ORIGINS[env.STS_ENVIRONMENT];
  const origin = pinnedOrigin(
    env.USAGE_WRITER_URL,
    LLM_WRITER_PATH,
    canonical,
    env.STS_ENVIRONMENT
  );
  if (origin === null) return null;
  return {
    llm: `${origin}${LLM_WRITER_PATH}`,
    enkrypt: `${origin}${ENKRYPT_USAGE_WRITE_PATH}`,
    exa: `${origin}${EXA_USAGE_WRITE_PATH}`,
  };
}
