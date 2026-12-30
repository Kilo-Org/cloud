import {
  ENKRYPT_USAGE_WRITE_PATH,
  EXA_USAGE_WRITE_PATH,
  LLM_USAGE_WRITE_PATH,
  MAX_ENKRYPT_USAGE_BATCH_SIZE,
  MAX_EXA_USAGE_BATCH_SIZE,
  MAX_LLM_USAGE_BATCH_SIZE,
  USAGE_WRITE_SOURCES,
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
  type ExaUsageBatchWriteOutcome,
  type LlmUsageBatchWriteOutcome,
  type UsageWriterConfig,
} from '@kilocode/worker-utils/usage-writer-client';
import type { Env } from './publish-usage';
import { logSafely, queueMetrics } from './diagnostics';
import { logFinalAttemptFailure } from './final-attempt';
import { parseQueuedUsage, type QueuedUsage } from './queued-usage';
import { usageRetryDelaySeconds } from './retry-policy';
import { CANONICAL_WEB_ORIGINS, pinnedOrigin } from './pinned-destination';
import { extractQueueTraceContext, type TraceContext } from './trace';
import { createWriterCredentials, type WriterCredential } from './writer-auth';

const INVOCATION_BUDGET_MS = 840_000;
const MIN_LAUNCH_REMAINING_MS = 180_000;
const PROCESSING_SLOTS = 2;

/** The three writer endpoints of one batch, all siblings of the validated origin. */
type WriterEndpoints = { llm: string; enkrypt: string; exa: string };

/** One batch's validated destination and the credential reader bound to its binding. */
type BatchWriter = { endpoints: WriterEndpoints; credential: () => Promise<WriterCredential> };

type AvailableCredential = Exclude<WriterCredential, { unavailable: unknown }>;

type EndpointKind = 'llm' | 'enkrypt' | 'exa';

type SettlementReason =
  | 'invalid_event'
  | 'unsupported_kind'
  | 'invocation_budget'
  | 'missing_config'
  | 'writer_token_unavailable'
  | 'batch_overloaded'
  | 'http_error'
  | 'invalid_response'
  | 'not_recorded'
  | 'timeout'
  | 'request_failed'
  | 'unexpected_error';

type RecordSettlement =
  | { kind: 'recorded' | 'duplicate' | 'rejected'; durationMs?: number }
  | {
      kind: 'unavailable';
      reason: SettlementReason;
      status?: number;
      admissionReason?: UsageWriterAdmissionRejectionReason;
      classOnly?: boolean;
      durationMs?: number;
    };

type UnavailableSettlement = Extract<RecordSettlement, { kind: 'unavailable' }>;

type ResolvedOutcome =
  | { kind: 'recorded' | 'duplicate' | 'rejected' }
  | {
      kind: 'unavailable';
      reason: SettlementReason;
      status?: number;
      admissionReason?: UsageWriterAdmissionRejectionReason;
      classOnly?: boolean;
    };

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

type PendingRecord<T> = {
  planId: number;
  recordIndex: number;
  firstOrder: number;
  record: T;
  fromBatchMessage?: boolean;
  trace?: TraceContext;
};

type ChunkAssignment = { planId: number; recordIndex: number };

type BaseChunk = {
  assignments: ChunkAssignment[];
  firstOrder: number;
  batchSource: boolean;
  traces: (TraceContext | undefined)[];
};

type WriteChunk =
  | (BaseChunk & { kind: 'llm'; records: LlmUsageQueueMessage[] })
  | (BaseChunk & { kind: 'exa'; records: ExaUsageRecord[] })
  | (BaseChunk & { kind: 'enkrypt'; records: EnkryptUsageWrite[] });

type MessagePlan = {
  id: number;
  message: Message<unknown>;
  parsed: QueuedUsage;
  trace: TraceContext | undefined;
  timestampMs: number;
  queueWaitMs: number | undefined;
  handlerEntryQueueAgeMs: number;
  slotWaitMs: number | undefined;
  expectedRecords: number;
  settlements: (RecordSettlement | undefined)[];
  finished: boolean;
  immediate?: ResolvedOutcome;
};

/**
 * Groups a queue delivery's valid messages by writer endpoint and writes one bounded batch per
 * endpoint (chunked to that endpoint's cap). Per-message dispositions, logs, admission and launch
 * budget behavior are preserved, and a pre-batch writer's HTTP 400 falls back to sequential
 * single-record writes.
 */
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
  const plansByOrder = new Map<number, MessagePlan>();
  const plans: MessagePlan[] = [];

  const llmEntries: PendingRecord<LlmUsageQueueMessage>[] = [];
  const exaEntries: PendingRecord<ExaUsageRecord>[] = [];
  const enkryptEntries: PendingRecord<EnkryptUsageWrite>[] = [];

  function settleMessage(outcome: ResolvedOutcome, plan: MessagePlan, writerDurationMs?: number) {
    const message = plan.message;
    const parsed = plan.parsed;
    const queueWaitMs = plan.queueWaitMs ?? Math.max(0, Date.now() - plan.timestampMs);
    const slotWaitMs = plan.slotWaitMs ?? Math.max(0, Math.round(performance.now() - startedAtMs));
    const writerStatus =
      outcome.kind === 'unavailable' && outcome.reason === 'http_error'
        ? outcome.status
        : undefined;
    const classOnly = outcome.kind === 'unavailable' && outcome.classOnly === true;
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
      ...(plan.trace === undefined ? {} : { trace_id: plan.trace.traceId }),
      outcome: outcome.kind,
      ...(outcome.kind === 'unavailable' ? { reason: outcome.reason } : {}),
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
      ...(Math.max(plan.handlerEntryQueueAgeMs, queueWaitMs, slotWaitMs, writerDurationMs ?? 0) >=
        1000 || sampleDelivery(message.id, message.attempts)
        ? { handler_entry_queue_age_ms: plan.handlerEntryQueueAgeMs, slot_wait_ms: slotWaitMs }
        : {}),
      ...usageIdentity(parsed, usage => ({
        usage_id: usage.core.id,
        event_age_ms: Math.max(0, Date.now() - Date.parse(usage.core.created_at)),
      })),
      ...(writerDurationMs === undefined ? {} : { writer_duration_ms: writerDurationMs }),
    }));
    const reason = outcome.kind === 'unavailable' ? outcome.reason : outcome.kind;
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

  // Parse, log handler entry, and classify every delivery before grouping its records.
  for (let order = 0; order < batch.messages.length; order++) {
    const message = batch.messages[order];
    try {
      const timestampMs = message.timestamp.getTime();
      const handlerEntryQueueAgeMs = Math.max(0, entryAtMs - timestampMs);
      const extracted = extractQueueTraceContext(message.body);
      const trace = extracted.trace;
      const parsed = parseQueuedUsage(extracted.body);
      if (sampleDelivery(message.id, message.attempts)) {
        logSafely('info', () => ({
          event: 'usage_ingest_handler_entry',
          queue: batch.queue,
          batch_id: batchId,
          ...diagnostics,
          ...(trace === undefined ? {} : { trace_id: trace.traceId }),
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
      }
      const plan: MessagePlan = {
        id: order,
        message,
        parsed,
        trace,
        timestampMs,
        queueWaitMs: undefined,
        handlerEntryQueueAgeMs,
        slotWaitMs: undefined,
        expectedRecords: 0,
        settlements: [],
        finished: false,
      };
      plansByOrder.set(order, plan);
      plans.push(plan);

      if (parsed.kind === 'invalid') {
        plan.immediate = { kind: 'unavailable', reason: parsed.reason };
        plan.finished = true;
      } else if (writer === null) {
        // The batch's destination failed validation, so no credential is minted for it.
        plan.immediate = { kind: 'unavailable', reason: 'missing_config' };
        plan.finished = true;
      } else if (parsed.kind === 'llm') {
        plan.expectedRecords = 1;
        plan.settlements = [undefined];
        llmEntries.push({
          planId: order,
          recordIndex: 0,
          firstOrder: order,
          record: parsed.usage,
          trace,
        });
      } else if (parsed.kind === 'exa_usage') {
        plan.expectedRecords = 1;
        plan.settlements = [undefined];
        exaEntries.push({
          planId: order,
          recordIndex: 0,
          firstOrder: order,
          record: parsed.record,
          trace,
        });
      } else if (parsed.kind === 'enkrypt_usage') {
        plan.expectedRecords = 1;
        plan.settlements = [undefined];
        enkryptEntries.push({
          planId: order,
          recordIndex: 0,
          firstOrder: order,
          record: parsed.record,
          trace,
        });
      } else {
        plan.expectedRecords = parsed.records.length;
        plan.settlements = parsed.records.map(() => undefined);
        parsed.records.forEach((record, recordIndex) =>
          enkryptEntries.push({
            planId: order,
            recordIndex,
            firstOrder: order,
            record,
            fromBatchMessage: true,
            trace,
          })
        );
      }
    } catch (error) {
      unexpectedErrors.push(error);
      try {
        logFinalAttemptFailure(message, batch.queue, 'unexpected_error');
        message.retry();
      } catch (dispositionError) {
        unexpectedErrors.push(dispositionError);
      }
    }
  }

  for (const plan of plans) {
    if (plan.immediate) settleMessage(plan.immediate, plan);
  }

  function sliceEntries<T>(
    kind: EndpointKind,
    entries: PendingRecord<T>[],
    cap: number
  ): WriteChunk[] {
    const chunks: WriteChunk[] = [];
    for (let start = 0; start < entries.length; start += cap) {
      const slice = entries.slice(start, start + cap);
      const assignments = slice.map(entry => ({
        planId: entry.planId,
        recordIndex: entry.recordIndex,
      }));
      const base: BaseChunk = {
        assignments,
        firstOrder: Math.min(...slice.map(entry => entry.firstOrder)),
        batchSource: slice.some(entry => entry.fromBatchMessage === true),
        traces: slice.map(entry => entry.trace),
      };
      chunks.push({ kind, records: slice.map(entry => entry.record), ...base } as WriteChunk);
    }
    return chunks;
  }

  const chunks = [
    ...sliceEntries('llm', llmEntries, MAX_LLM_USAGE_BATCH_SIZE),
    ...sliceEntries('enkrypt', enkryptEntries, MAX_ENKRYPT_USAGE_BATCH_SIZE),
    ...sliceEntries('exa', exaEntries, MAX_EXA_USAGE_BATCH_SIZE),
  ].sort((left, right) => left.firstOrder - right.firstOrder);

  function unavailableSettlement(
    outcome: {
      reason: string;
      status?: number;
      admissionReason?: UsageWriterAdmissionRejectionReason;
      classOnly?: true;
    },
    durationMs?: number
  ): UnavailableSettlement {
    return {
      kind: 'unavailable',
      reason: outcome.reason as SettlementReason,
      ...(outcome.status === undefined ? {} : { status: outcome.status }),
      ...(outcome.admissionReason === undefined
        ? {}
        : { admissionReason: outcome.admissionReason }),
      ...(outcome.classOnly ? { classOnly: true } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    };
  }

  function settlementPriority(settlement: UnavailableSettlement): number {
    const status = settlement.reason === 'http_error' ? settlement.status : undefined;
    if (status === 503 || (status === 429 && !settlement.classOnly)) return 2;
    if (settlement.admissionReason !== undefined) return 1;
    return 0;
  }

  function isOverloadSettlement(settlement: RecordSettlement): boolean {
    if (settlement.kind !== 'unavailable' || settlement.reason !== 'http_error') return false;
    return (
      settlement.status === 503 || (settlement.status === 429 && settlement.classOnly !== true)
    );
  }

  function aggregateSettlements(settlements: RecordSettlement[]): {
    outcome: ResolvedOutcome;
    durationMs?: number;
  } {
    let durationMs: number | undefined;
    for (const settlement of settlements) {
      if (settlement.durationMs !== undefined) {
        durationMs =
          durationMs === undefined
            ? settlement.durationMs
            : Math.max(durationMs, settlement.durationMs);
      }
    }
    const unavailable = settlements.filter(
      (settlement): settlement is UnavailableSettlement => settlement.kind === 'unavailable'
    );
    if (unavailable.length > 0) {
      let chosen = unavailable[0];
      for (const settlement of unavailable.slice(1)) {
        if (settlementPriority(settlement) > settlementPriority(chosen)) chosen = settlement;
      }
      return {
        outcome: {
          kind: 'unavailable',
          reason: chosen.reason,
          ...(chosen.status === undefined ? {} : { status: chosen.status }),
          ...(chosen.admissionReason === undefined
            ? {}
            : { admissionReason: chosen.admissionReason }),
          ...(chosen.classOnly ? { classOnly: true } : {}),
        },
        ...(durationMs === undefined ? {} : { durationMs }),
      };
    }
    const kinds = settlements.map(settlement => settlement.kind);
    const kind = kinds.includes('recorded')
      ? 'recorded'
      : kinds.includes('rejected')
        ? 'rejected'
        : 'duplicate';
    return { outcome: { kind }, ...(durationMs === undefined ? {} : { durationMs }) };
  }

  function applySettlement(
    planId: number,
    recordIndex: number,
    settlement: RecordSettlement
  ): void {
    const plan = plansByOrder.get(planId);
    if (!plan || plan.finished || plan.settlements[recordIndex] !== undefined) return;
    plan.settlements[recordIndex] = settlement;
    if (plan.settlements.filter(entry => entry !== undefined).length < plan.expectedRecords) return;
    plan.finished = true;
    const aggregated = aggregateSettlements(plan.settlements as RecordSettlement[]);
    settleMessage(aggregated.outcome, plan, aggregated.durationMs);
  }

  function applyChunkSettlements(chunk: WriteChunk, settlements: RecordSettlement[]): void {
    for (const settlement of settlements) {
      if (isOverloadSettlement(settlement)) overloadState.overloaded = true;
    }
    chunk.assignments.forEach((assignment, index) => {
      applySettlement(assignment.planId, assignment.recordIndex, settlements[index]);
    });
  }

  function configFor(
    writer: BatchWriter,
    credential: AvailableCredential,
    endpoint: EndpointKind,
    trace: TraceContext | undefined
  ): UsageWriterConfig {
    return {
      ...credential,
      url: writer.endpoints[endpoint],
      protectionBypass: env.USAGE_WRITER_PROTECTION_BYPASS,
      source: USAGE_WRITE_SOURCES.QUEUE,
      ...(trace === undefined
        ? {}
        : {
            traceparent: trace.traceparent,
            ...(trace.tracestate === undefined ? {} : { tracestate: trace.tracestate }),
          }),
    };
  }

  function isPreBatchRejection(outcome: { kind: string; reason?: string; status?: number }) {
    return (
      outcome.kind === 'unavailable' && outcome.reason === 'http_error' && outcome.status === 400
    );
  }

  async function callSingle(
    writer: BatchWriter,
    kind: EndpointKind,
    record: LlmUsageQueueMessage | ExaUsageRecord | EnkryptUsageWrite,
    credential: AvailableCredential,
    trace: TraceContext | undefined
  ) {
    const config = configFor(writer, credential, kind, trace);
    if (kind === 'llm') return recordLlmUsage(record as LlmUsageQueueMessage, config);
    if (kind === 'exa') return recordExaUsage(record as ExaUsageRecord, config);
    return recordEnkryptUsage(record as EnkryptUsageWrite, config);
  }

  async function fallbackToSingles(
    writer: BatchWriter,
    chunk: WriteChunk
  ): Promise<RecordSettlement[]> {
    const results: (RecordSettlement | undefined)[] = Array.from(
      { length: chunk.records.length },
      () => undefined
    );
    let stopReason:
      | 'invocation_budget'
      | 'writer_token_unavailable'
      | 'batch_overloaded'
      | undefined;
    for (let index = 0; index < chunk.records.length; index++) {
      if (overloadState.overloaded) stopReason = 'batch_overloaded';
      else if (performance.now() > lastLaunchAtMs) stopReason = 'invocation_budget';
      let credential: AvailableCredential | undefined;
      if (stopReason === undefined) {
        const read = await writer.credential();
        if ('unavailable' in read) stopReason = read.unavailable;
        else credential = read;
      }
      if (stopReason === undefined && overloadState.overloaded) stopReason = 'batch_overloaded';
      if (stopReason === undefined && performance.now() > lastLaunchAtMs) {
        stopReason = 'invocation_budget';
      }
      if (stopReason !== undefined || credential === undefined) break;
      const startedAt = performance.now();
      const outcome = await callSingle(
        writer,
        chunk.kind,
        chunk.records[index],
        credential,
        chunk.traces[index]
      );
      const durationMs = Math.round(performance.now() - startedAt);
      const settlement: RecordSettlement =
        outcome.kind === 'unavailable'
          ? unavailableSettlement(outcome, durationMs)
          : { kind: outcome.kind, durationMs };
      if (isOverloadSettlement(settlement)) overloadState.overloaded = true;
      results[index] = settlement;
    }
    return Array.from(
      { length: results.length },
      (_, index) =>
        results[index] ?? {
          kind: 'unavailable' as const,
          reason: (stopReason ?? 'invocation_budget') as SettlementReason,
        }
    );
  }

  function mapBatchOutcome(
    chunk: WriteChunk,
    outcome: LlmUsageBatchWriteOutcome | ExaUsageBatchWriteOutcome | EnkryptUsageBatchWriteOutcome,
    durationMs: number
  ): RecordSettlement[] {
    if (outcome.kind === 'unavailable') {
      return chunk.records.map(() => unavailableSettlement(outcome, durationMs));
    }
    const results = (outcome.result as { results?: { status: string }[] }).results ?? [];
    return chunk.records.map((_, index) => {
      const status = results[index]?.status;
      if (status === 'not_recorded') {
        return {
          kind: 'unavailable' as const,
          reason: 'not_recorded' as const,
          durationMs,
        };
      }
      if (status === 'recorded' || status === 'duplicate' || status === 'rejected') {
        return { kind: status, durationMs };
      }
      return {
        kind: 'unavailable' as const,
        reason: 'invalid_response' as const,
        durationMs,
      };
    });
  }

  async function writeChunk(
    writer: BatchWriter,
    chunk: WriteChunk,
    credential: AvailableCredential
  ) {
    const useBatch = chunk.records.length > 1 || chunk.batchSource;
    const writerStartedAt = performance.now();
    if (chunk.kind === 'llm') {
      if (!useBatch) {
        const outcome = await recordLlmUsage(
          chunk.records[0],
          configFor(writer, credential, chunk.kind, chunk.traces[0])
        );
        const durationMs = Math.round(performance.now() - writerStartedAt);
        return [
          outcome.kind === 'unavailable'
            ? unavailableSettlement(outcome, durationMs)
            : { kind: outcome.kind, durationMs },
        ];
      }
      const outcome = await recordLlmUsageBatch(
        chunk.records,
        configFor(
          writer,
          credential,
          chunk.kind,
          chunk.traces.find(trace => trace !== undefined)
        )
      );
      if (isPreBatchRejection(outcome)) return fallbackToSingles(writer, chunk);
      return mapBatchOutcome(chunk, outcome, Math.round(performance.now() - writerStartedAt));
    }
    if (chunk.kind === 'exa') {
      if (!useBatch) {
        const outcome = await recordExaUsage(
          chunk.records[0],
          configFor(writer, credential, chunk.kind, chunk.traces[0])
        );
        const durationMs = Math.round(performance.now() - writerStartedAt);
        return [
          outcome.kind === 'unavailable'
            ? unavailableSettlement(outcome, durationMs)
            : { kind: outcome.kind, durationMs },
        ];
      }
      const outcome = await recordExaUsageBatch(
        chunk.records,
        configFor(
          writer,
          credential,
          chunk.kind,
          chunk.traces.find(trace => trace !== undefined)
        )
      );
      if (isPreBatchRejection(outcome)) return fallbackToSingles(writer, chunk);
      return mapBatchOutcome(chunk, outcome, Math.round(performance.now() - writerStartedAt));
    }
    if (!useBatch) {
      const outcome = await recordEnkryptUsage(
        chunk.records[0],
        configFor(writer, credential, chunk.kind, chunk.traces[0])
      );
      const durationMs = Math.round(performance.now() - writerStartedAt);
      return [
        outcome.kind === 'unavailable'
          ? unavailableSettlement(outcome, durationMs)
          : { kind: outcome.kind, durationMs },
      ];
    }
    const outcome = await recordEnkryptUsageBatch(
      chunk.records,
      configFor(
        writer,
        credential,
        chunk.kind,
        chunk.traces.find(trace => trace !== undefined)
      )
    );
    if (isPreBatchRejection(outcome)) return fallbackToSingles(writer, chunk);
    return mapBatchOutcome(chunk, outcome, Math.round(performance.now() - writerStartedAt));
  }

  async function runChunk(chunk: WriteChunk): Promise<void> {
    const slotWaitMs = Math.max(0, Math.round(performance.now() - startedAtMs));
    for (const assignment of chunk.assignments) {
      const plan = plansByOrder.get(assignment.planId);
      if (!plan) continue;
      if (plan.slotWaitMs === undefined) plan.slotWaitMs = slotWaitMs;
      if (plan.queueWaitMs === undefined) {
        plan.queueWaitMs = Math.max(0, Date.now() - plan.timestampMs);
      }
    }
    if (overloadState.overloaded) {
      applyChunkSettlements(
        chunk,
        chunk.records.map((): RecordSettlement => ({
          kind: 'unavailable',
          reason: 'batch_overloaded',
        }))
      );
      return;
    }
    if (performance.now() > lastLaunchAtMs) {
      applyChunkSettlements(
        chunk,
        chunk.records.map((): RecordSettlement => ({
          kind: 'unavailable',
          reason: 'invocation_budget',
        }))
      );
      return;
    }
    if (writer === null) return;
    const activeWriter = writer;
    const read = await activeWriter.credential();
    if ('unavailable' in read) {
      applyChunkSettlements(
        chunk,
        chunk.records.map((): RecordSettlement => ({
          kind: 'unavailable',
          reason: read.unavailable,
        }))
      );
      return;
    }
    if (overloadState.overloaded) {
      applyChunkSettlements(
        chunk,
        chunk.records.map((): RecordSettlement => ({
          kind: 'unavailable',
          reason: 'batch_overloaded',
        }))
      );
      return;
    }
    if (performance.now() > lastLaunchAtMs) {
      applyChunkSettlements(
        chunk,
        chunk.records.map((): RecordSettlement => ({
          kind: 'unavailable',
          reason: 'invocation_budget',
        }))
      );
      return;
    }
    const settlements = await writeChunk(activeWriter, chunk, read);
    applyChunkSettlements(chunk, settlements);
  }

  let nextChunk = 0;
  async function runSlot(): Promise<void> {
    while (nextChunk < chunks.length) {
      const chunk = chunks[nextChunk++];
      try {
        await runChunk(chunk);
      } catch (error) {
        unexpectedErrors.push(error);
        applyChunkSettlements(
          chunk,
          chunk.records.map((): RecordSettlement => ({
            kind: 'unavailable',
            reason: 'unexpected_error',
          }))
        );
      }
    }
  }
  await Promise.allSettled(
    Array.from({ length: Math.min(PROCESSING_SLOTS, chunks.length) }, () => runSlot())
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
