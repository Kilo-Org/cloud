import {
  ENKRYPT_USAGE_WRITE_PATH,
  EXA_USAGE_WRITE_PATH,
  LLM_USAGE_WRITE_PATH,
  USAGE_WRITE_SOURCES,
  type EnkryptUsageWrite,
  type EnkryptUsageWriteResponse,
  type LlmUsageQueueMessage,
} from '@kilocode/usage-contracts';
import {
  recordLlmUsage,
  recordEnkryptUsage,
  recordEnkryptUsageBatch,
  recordExaUsage,
  type EnkryptUsageBatchWriteOutcome,
  type EnkryptUsageWriteOutcome,
  type ExaUsageWriteOutcome,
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
  let nextIndex = 0;
  const overloadState = { overloaded: false };
  const unexpectedErrors: unknown[] = [];
  async function runSlot(): Promise<void> {
    while (nextIndex < batch.messages.length) {
      const message = batch.messages[nextIndex++];
      let acknowledged = false;
      let retryDelaySeconds: number | undefined;
      let reason = 'unexpected_error';
      try {
        const result = await processMessage(
          message,
          env,
          writer,
          batch,
          diagnostics,
          batchId,
          lastLaunchAtMs,
          entryAtMs,
          startedAtMs,
          overloadState
        );
        acknowledged = result.acknowledged;
        retryDelaySeconds = result.retryDelaySeconds;
        reason = result.reason;
        overloadState.overloaded ||= result.overloaded;
      } catch (error) {
        unexpectedErrors.push(error);
      }
      // Keep disposition calls outside the processing catch: never retry an ACKed message.
      try {
        if (acknowledged) message.ack();
        else {
          logFinalAttemptFailure(message, batch.queue, reason);
          if (retryDelaySeconds !== undefined) message.retry({ delaySeconds: retryDelaySeconds });
          else message.retry();
        }
      } catch (error) {
        unexpectedErrors.push(error);
      }
    }
  }
  // Only the fixed number of slots runs concurrently, even for a larger delivered batch.
  await Promise.allSettled(
    Array.from({ length: Math.min(PROCESSING_SLOTS, batch.messages.length) }, () => runSlot())
  );
  // Explicit ACKs/retries survive rejection; wait for every slot before failing the invocation.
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
    LLM_USAGE_WRITE_PATH,
    canonical,
    env.STS_ENVIRONMENT
  );
  if (origin === null) return null;
  return {
    llm: `${origin}${LLM_USAGE_WRITE_PATH}`,
    enkrypt: `${origin}${ENKRYPT_USAGE_WRITE_PATH}`,
    exa: `${origin}${EXA_USAGE_WRITE_PATH}`,
  };
}

function recordQueuedUsage(
  usage: Exclude<QueuedUsage, { kind: 'invalid' }>,
  env: Env,
  writer: BatchWriter,
  credential: Exclude<WriterCredential, { unavailable: unknown }>,
  lastLaunchAtMs: number,
  isBatchOverloaded: () => boolean
): Promise<
  | LlmUsageWriteOutcome
  | EnkryptUsageWriteOutcome
  | EnkryptUsageBatchWithFallbackOutcome
  | ExaUsageWriteOutcome
> {
  const endpoints = writer.endpoints;
  const config = {
    ...credential,
    protectionBypass: env.USAGE_WRITER_PROTECTION_BYPASS,
    source: USAGE_WRITE_SOURCES.QUEUE,
  };
  if (usage.kind === 'llm') {
    return recordLlmUsage(usage.usage, { url: endpoints.llm, ...config });
  }
  if (usage.kind === 'exa_usage') {
    return recordExaUsage(usage.record, { url: endpoints.exa, ...config });
  }
  if (usage.kind === 'enkrypt_usage_batch') {
    return recordEnkryptUsageBatchWithFallback(
      usage.records,
      env,
      writer,
      credential,
      lastLaunchAtMs,
      isBatchOverloaded
    );
  }
  return recordEnkryptUsage(usage.record, { url: endpoints.enkrypt, ...config });
}

type UnavailableUsageWrite = Extract<EnkryptUsageWriteOutcome, { kind: 'unavailable' }>;

type FallbackStopReason = 'invocation_budget' | 'writer_token_unavailable' | 'batch_overloaded';

type EnkryptUsageBatchWithFallbackOutcome =
  | EnkryptUsageBatchWriteOutcome
  | { kind: 'unavailable'; reason: FallbackStopReason };

/**
 * Ranks a single-write failure so a later stronger overload or admission signal is not hidden by
 * an earlier generic error.
 */
function unavailableUsagePriority(outcome: UnavailableUsageWrite): number {
  const status = outcome.reason === 'http_error' ? outcome.status : undefined;
  if (status === 503 || (status === 429 && !outcome.classOnly)) return 2;
  if (outcome.admissionReason !== undefined) return 1;
  return 0;
}

/**
 * A writer deployed before batches rejects a batch body with 400 before writing anything, so the
 * queue consumer can replay those records as single writes without duplicating any ledger row.
 * The replay writes one record at a time so it never exceeds the two-slot writer admission, and
 * aggregates every result so the strongest unavailability signal determines the message's retry.
 */
async function recordEnkryptUsageBatchWithFallback(
  records: EnkryptUsageWrite[],
  env: Env,
  writer: BatchWriter,
  credential: Exclude<WriterCredential, { unavailable: unknown }>,
  lastLaunchAtMs: number,
  isBatchOverloaded: () => boolean
): Promise<EnkryptUsageBatchWithFallbackOutcome> {
  const config: UsageWriterConfig = {
    ...credential,
    url: writer.endpoints.enkrypt,
    protectionBypass: env.USAGE_WRITER_PROTECTION_BYPASS,
    source: USAGE_WRITE_SOURCES.QUEUE,
  };
  const outcome = await recordEnkryptUsageBatch(records, config);
  if (outcome.kind !== 'unavailable' || outcome.reason !== 'http_error' || outcome.status !== 400) {
    return outcome;
  }
  const responses: EnkryptUsageWriteResponse[] = [];
  let failure: UnavailableUsageWrite | undefined;
  let stopReason: FallbackStopReason | undefined;
  for (const record of records) {
    if (isBatchOverloaded()) {
      stopReason = 'batch_overloaded';
    } else if (performance.now() > lastLaunchAtMs) {
      stopReason = 'invocation_budget';
    }
    let credential: Exclude<WriterCredential, { unavailable: unknown }> | undefined;
    if (stopReason === undefined) {
      const read = await writer.credential();
      if ('unavailable' in read) stopReason = read.unavailable;
      else credential = read;
    }
    if (stopReason === undefined && isBatchOverloaded()) stopReason = 'batch_overloaded';
    if (stopReason === undefined && performance.now() > lastLaunchAtMs) {
      stopReason = 'invocation_budget';
    }
    if (stopReason !== undefined || credential === undefined) break;
    const result = await recordEnkryptUsage(record, {
      url: writer.endpoints.enkrypt,
      ...credential,
      protectionBypass: env.USAGE_WRITER_PROTECTION_BYPASS,
      source: USAGE_WRITE_SOURCES.QUEUE,
    });
    if (result.kind === 'unavailable') {
      if (!failure || unavailableUsagePriority(result) > unavailableUsagePriority(failure)) {
        failure = result;
      }
      continue;
    }
    responses.push(result.result);
  }
  if (failure) return failure;
  if (stopReason !== undefined) return { kind: 'unavailable', reason: stopReason };
  return {
    kind: responses.every(response => response.status === 'duplicate') ? 'duplicate' : 'recorded',
    result: { results: responses },
  };
}

/** LLM logs keep their existing fields; only tagged messages add `usage_kind`. */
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

async function processMessage(
  message: Message<unknown>,
  env: Env,
  writer: BatchWriter | null,
  batch: MessageBatch<unknown>,
  diagnostics: Diagnostics,
  batchId: string,
  lastLaunchAtMs: number,
  entryAtMs: number,
  startedAtMs: number,
  overloadState: { overloaded: boolean }
) {
  const isBatchOverloaded = () => overloadState.overloaded;
  const slotWaitMs = Math.max(0, Math.round(performance.now() - startedAtMs));
  const timestampMs = message.timestamp.getTime();
  const queueWaitMs = Math.max(0, Date.now() - timestampMs);
  const handlerEntryQueueAgeMs = Math.max(0, entryAtMs - timestampMs);
  const parsed = parseQueuedUsage(message.body);
  logSafely('info', () => ({
    event: 'usage_ingest_handler_entry',
    queue: batch.queue,
    batch_id: batchId,
    ...diagnostics,
    message_start_at_ms: Date.now(),
    queue_message_id: message.id,
    message_timestamp_ms: message.timestamp.getTime(),
    delivery_attempts: message.attempts,
    ...usageIdentity(parsed, usage => ({
      usage_id: usage.core.id,
      event_created_at_ms: Date.parse(usage.core.created_at),
    })),
    ...queueMetrics(batch),
  }));
  let outcome:
    | LlmUsageWriteOutcome
    | EnkryptUsageWriteOutcome
    | EnkryptUsageBatchWriteOutcome
    | ExaUsageWriteOutcome
    | {
        kind: 'unavailable';
        reason:
          | 'invalid_event'
          | 'unsupported_kind'
          | 'invocation_budget'
          | 'missing_config'
          | 'writer_token_unavailable'
          | 'batch_overloaded';
      };
  let writerDurationMs: number | undefined;
  if (parsed.kind === 'invalid') {
    outcome = { kind: 'unavailable', reason: parsed.reason };
  } else if (isBatchOverloaded()) {
    outcome = { kind: 'unavailable', reason: 'batch_overloaded' };
  } else if (writer === null) {
    // The batch's destination failed validation, so no credential is minted for it.
    outcome = { kind: 'unavailable', reason: 'missing_config' };
  } else if (performance.now() > lastLaunchAtMs) {
    // Leave room for the full existing HTTP timeout; never abandon an in-flight write.
    outcome = { kind: 'unavailable', reason: 'invocation_budget' };
  } else {
    const credential = await writer.credential();
    if ('unavailable' in credential) {
      outcome = { kind: 'unavailable', reason: credential.unavailable };
    } else if (isBatchOverloaded()) {
      outcome = { kind: 'unavailable', reason: 'batch_overloaded' };
    } else {
      // One clock read starts the writer duration and, after the STS mint, decides whether the
      // mint spent the launch budget.
      const writerStartedAt = performance.now();
      if (writerStartedAt > lastLaunchAtMs) {
        outcome = { kind: 'unavailable', reason: 'invocation_budget' };
      } else {
        outcome = await recordQueuedUsage(
          parsed,
          env,
          writer,
          credential,
          lastLaunchAtMs,
          isBatchOverloaded
        );
        if (outcome.kind !== 'unavailable' || outcome.reason !== 'missing_config') {
          writerDurationMs = Math.round(performance.now() - writerStartedAt);
        }
      }
    }
  }

  const writerStatus =
    outcome.kind === 'unavailable' && outcome.reason === 'http_error' ? outcome.status : undefined;
  const classOnly = outcome.kind === 'unavailable' && 'classOnly' in outcome && outcome.classOnly;
  const overloaded = (writerStatus === 429 && !classOnly) || writerStatus === 503;
  if (overloaded) overloadState.overloaded = true;
  const acknowledged =
    outcome.kind === 'recorded' || outcome.kind === 'duplicate' || outcome.kind === 'rejected';
  const admissionReason =
    outcome.kind === 'unavailable' && outcome.reason === 'http_error' && outcome.status === 429
      ? outcome.admissionReason
      : undefined;
  const retryDelaySeconds = acknowledged
    ? undefined
    : usageRetryDelaySeconds(message.attempts, admissionReason !== undefined);
  const level = acknowledged ? 'info' : 'warn';
  logSafely(level, () => ({
    event: 'usage_ingest_processing',
    queue: batch.queue,
    batch_id: batchId,
    ...diagnostics,
    outcome: outcome.kind,
    ...('reason' in outcome ? { reason: outcome.reason } : {}),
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
    ...(Math.max(handlerEntryQueueAgeMs, queueWaitMs, slotWaitMs, writerDurationMs ?? 0) >= 1000 ||
    sampleDelivery(message.id, message.attempts)
      ? { handler_entry_queue_age_ms: handlerEntryQueueAgeMs, slot_wait_ms: slotWaitMs }
      : {}),
    ...usageIdentity(parsed, usage => ({
      usage_id: usage.core.id,
      event_age_ms: Math.max(0, Date.now() - Date.parse(usage.core.created_at)),
    })),
    ...(writerDurationMs === undefined ? {} : { writer_duration_ms: writerDurationMs }),
  }));
  return {
    acknowledged,
    overloaded,
    retryDelaySeconds,
    reason: 'reason' in outcome ? outcome.reason : outcome.kind,
  };
}
