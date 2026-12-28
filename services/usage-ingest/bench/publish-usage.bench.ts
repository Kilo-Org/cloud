import { performance } from 'node:perf_hooks';
import {
  UsageRecordRequestSchema,
  parseUsageRecordWireBody,
  toUsageRecordWireBody,
  type LlmUsageQueueMessage,
} from '@kilocode/usage-contracts';
import { toQueueTraceCarrier, type QueueTraceCarrier, type TraceContext } from '../src/trace';
import { usage } from '../src/usage.test-fixture';

const canonicalRecord = {
  ...usage,
  metadata: {
    ...usage.metadata,
    fresh_pick_mode: 2,
    routing_mode_setting: 3,
    routing_mode_source: 1,
    routing_mode_override: 2,
    fresh_pick_model: 'vendor/fresh',
    fresh_pick_variant: 'effort:high',
    routing_candidates: [
      {
        model: 'vendor/fresh',
        variant: null,
        accuracy: 0.9,
        avgCostUsd: 0.000002,
        estimatedRequestCostUsd: null,
      },
      {
        model: 'vendor/backup',
        variant: 'effort:low',
        accuracy: 0.8,
        avgCostUsd: 0.000004,
        estimatedRequestCostUsd: 0.000005,
      },
    ],
    routing_candidate_count: 12,
    task_type: 2,
    subtask_type: 4,
    context_complexity: 3,
    reasoning_complexity: 2,
    risk_level: 1,
    execution_mode: 4,
    routing_outcome: 2,
    classification_source: 1,
    switch_reason: 3,
    model_switched: false,
    requires_tools: false,
    picked_model: 'vendor/router-pick',
    picked_variant: 'effort:high',
    routing_table_version: 'v1',
    parent_session_id: 'parent/task',
    market_cost: 1024,
    non_inference_cost: 64,
    inference_region: 'sfo1',
    client_request_id: 'req-synthetic',
    reasoning_setting: 'thinking:enabled:le64k',
    system_prompt_kind: 'default',
  },
};

const input: unknown = JSON.parse(JSON.stringify(canonicalRecord));

const traceContext = {
  traceparent: '00-synthetic-trace-synthetic-parent-01',
  tracestate: 'kilo=test',
  traceId: 'synthetic-trace',
};

function runLegacy(trace: TraceContext | undefined): LlmUsageQueueMessage {
  const parsed = UsageRecordRequestSchema.parse(input);
  return {
    ...toUsageRecordWireBody(parsed),
    ...toQueueTraceCarrier(trace),
  };
}

function runFast(trace: TraceContext | undefined): LlmUsageQueueMessage {
  const body = parseUsageRecordWireBody(input);
  if (body === null) throw new Error('Expected canonical benchmark input to use the fast path');
  const wire: LlmUsageQueueMessage & QueueTraceCarrier = body;
  if (trace) {
    wire.trace_context =
      trace.tracestate === undefined
        ? { traceparent: trace.traceparent }
        : { traceparent: trace.traceparent, tracestate: trace.tracestate };
  }
  return wire;
}

const WARMUP_ITERATIONS = 500;
const CPU_ITERATIONS = 2_000;
const CPU_ROUNDS = 4;
const HEAP_BATCH = 100;
const HEAP_ROUNDS = 5;

function measureCpu(iterations: number, fn: () => unknown): number {
  const start = performance.now();
  for (let index = 0; index < iterations; index++) fn();
  return performance.now() - start;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function measureHeapBytes(iterations: number, fn: () => unknown): number {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) gc();
  const before = process.memoryUsage().heapUsed;
  for (let index = 0; index < iterations; index++) fn();
  const after = process.memoryUsage().heapUsed;
  return after - before;
}

function bench(label: string, trace: TraceContext | undefined) {
  const legacy = () => runLegacy(trace);
  const fast = () => runFast(trace);

  for (let index = 0; index < WARMUP_ITERATIONS; index++) {
    legacy();
    fast();
  }

  const legacyCpuMs: number[] = [];
  const fastCpuMs: number[] = [];
  for (let round = 0; round < CPU_ROUNDS; round++) {
    // Alternate A/B every round to spread cache and JIT effects across both paths.
    legacyCpuMs.push(measureCpu(CPU_ITERATIONS, legacy));
    fastCpuMs.push(measureCpu(CPU_ITERATIONS, fast));
  }

  const legacyHeapBytes: number[] = [];
  const fastHeapBytes: number[] = [];
  for (let round = 0; round < HEAP_ROUNDS; round++) {
    // ABAB heap samples; positive deltas track allocations between collections.
    legacyHeapBytes.push(measureHeapBytes(HEAP_BATCH, legacy));
    fastHeapBytes.push(measureHeapBytes(HEAP_BATCH, fast));
  }

  const legacyMs = median(legacyCpuMs);
  const fastMs = median(fastCpuMs);
  const legacyPerOpUs = (legacyMs / CPU_ITERATIONS) * 1_000;
  const fastPerOpUs = (fastMs / CPU_ITERATIONS) * 1_000;
  const legacyBytes = Math.max(median(legacyHeapBytes) / HEAP_BATCH, 0);
  const fastBytes = Math.max(median(fastHeapBytes) / HEAP_BATCH, 0);
  const heapReduction =
    legacyBytes > 0 ? `${((1 - fastBytes / legacyBytes) * 100).toFixed(0)}%` : 'n/a';

  console.log(`${label}:`);
  console.log(
    `  CPU: legacy ${legacyPerOpUs.toFixed(2)} us/op, fast ${fastPerOpUs.toFixed(2)} us/op, speedup ${(
      legacyMs / fastMs
    ).toFixed(2)}x`
  );
  console.log(
    `  heap: legacy ~${Math.round(legacyBytes)} B/op, fast ~${Math.round(fastBytes)} B/op, reduction ${heapReduction}`
  );
}

bench('untraced publish', undefined);
bench('traced publish', traceContext);
