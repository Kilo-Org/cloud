/**
 * Hot-path comparison for one published LLM usage record.
 *
 * Compares the schema-parse plus spread baseline with the specialized validator and direct
 * wire builder. Order alternates A/B/A/B for both CPU time and heap allocation so drift in
 * machine load affects both sides similarly.
 *
 *   pnpm exec tsx services/usage-ingest/src/publish-usage.bench.ts
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import { UsageRecordRequestSchema, toUsageRecordWireBody } from '@kilocode/usage-contracts';
import { parseUsageRecordFast } from './publish-usage';
import { toQueueTraceCarrier, type TraceContext } from './trace';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;

const raw = {
  core: {
    id: '00000000-0000-4000-8000-000000000001',
    kilo_user_id: 'user/synthetic',
    cost: 1234,
    input_tokens: 10,
    output_tokens: 20,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: '2026-08-05T10:11:12.945Z',
    provider: 'openrouter',
    model: 'synthetic-model',
    requested_model: 'synthetic-model',
    has_error: false,
    organization_id: '00000000-0000-4000-8000-000000000002',
    inference_provider: null,
    project_id: null,
  },
  metadata: {
    fresh_pick_mode: 2,
    routing_mode_setting: 1,
    routing_mode_source: 2,
    routing_mode_override: 3,
    fresh_pick_model: 'synthetic-model',
    fresh_pick_variant: 'effort:high',
    routing_candidates: [
      {
        model: 'synthetic-model',
        variant: 'effort:high',
        accuracy: 0.5,
        avgCostUsd: 0.01,
        estimatedRequestCostUsd: 0.02,
      },
    ],
    routing_candidate_count: 1,
    task_type: 2,
    subtask_type: 1,
    context_complexity: 2,
    reasoning_complexity: 1,
    risk_level: 1,
    execution_mode: 2,
    routing_outcome: 1,
    classification_source: 1,
    switch_reason: null,
    model_switched: false,
    requires_tools: true,
    picked_model: 'synthetic-model',
    picked_variant: 'effort:high',
    routing_table_version: 'v1',
    parent_session_id: null,
    id: '00000000-0000-4000-8000-000000000001',
    created_at: '2026-08-05T10:11:12.945Z',
    http_x_forwarded_for: null,
    http_x_vercel_ip_city: null,
    http_x_vercel_ip_country: null,
    http_x_vercel_ja4_digest: null,
    http_user_agent: 'synthetic-agent',
    status_code: 200,
    finish_reason: 'stop',
    latency: 120.5,
    generation_time: 80.25,
    is_byok: null,
    is_user_byok: false,
    streamed: true,
    cancelled: false,
    editor_name: null,
    api_kind: 'chat_completions',
    has_tools: true,
    machine_id: null,
    feature: null,
    session_id: null,
    client_request_id: 'request-synthetic',
    mode: null,
    auto_model: null,
    reasoning_setting: 'high',
    inference_region: 'eu',
    market_cost: 100,
    non_inference_cost: null,
    is_free: false,
    system_prompt_kind: 'default',
  },
  prior_microdollar_usage: 10,
  posthog_distinct_id: 'synthetic-distinct-id',
} as const;

const trace: TraceContext = {
  traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  tracestate: 'synthetic=test',
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
};

function baseline(): unknown {
  const result = UsageRecordRequestSchema.safeParse(raw);
  if (!result.success) throw new Error('Benchmark fixture must satisfy the schema');
  return { ...toUsageRecordWireBody(result.data), ...toQueueTraceCarrier(trace) };
}

function fast(): unknown {
  const parsed = parseUsageRecordFast(raw, true, trace);
  if (parsed === null) throw new Error('Benchmark fixture must pass the specialized validator');
  return parsed;
}

assert.deepStrictEqual(fast(), baseline());

const cpuIterations = Number(process.argv[2] ?? 2000);
const allocationIterations = Number(process.argv[3] ?? 200);

for (let index = 0; index < 100; index++) {
  baseline();
  fast();
}

let retained: unknown;
function measureCpu(run: () => unknown, iterations: number): number {
  const cpuBefore = process.cpuUsage();
  const start = performance.now();
  for (let index = 0; index < iterations; index++) retained = run();
  const elapsed = performance.now() - start;
  const cpu = process.cpuUsage(cpuBefore);
  assert.ok(retained !== undefined);
  return Math.min(elapsed, (cpu.user + cpu.system) / 1000);
}

function measureAllocation(run: () => unknown, iterations: number): number {
  let total = 0;
  for (let index = 0; index < iterations; index++) {
    gc();
    const before = process.memoryUsage().heapUsed;
    retained = run();
    total += process.memoryUsage().heapUsed - before;
  }
  assert.ok(retained !== undefined);
  return total / iterations;
}

const cpu = { baseline: [] as number[], fast: [] as number[] };
const allocation = { baseline: [] as number[], fast: [] as number[] };

for (let round = 0; round < 2; round++) {
  for (const name of ['baseline', 'fast'] as const) {
    const run = name === 'baseline' ? baseline : fast;
    cpu[name].push(measureCpu(run, cpuIterations));
    allocation[name].push(measureAllocation(run, allocationIterations));
  }
}

const mean = (values: number[]) =>
  values.reduce((total, value) => total + value, 0) / values.length;
const baselineCpu = mean(cpu.baseline);
const fastCpu = mean(cpu.fast);
const baselineAllocation = mean(allocation.baseline);
const fastAllocation = mean(allocation.fast);

const summary = {
  cpuIterations,
  allocationIterations,
  cpuMsPerRecord: {
    baseline: Number((baselineCpu / cpuIterations).toFixed(4)),
    fast: Number((fastCpu / cpuIterations).toFixed(4)),
    reductionPercent: Number((((baselineCpu - fastCpu) / baselineCpu) * 100).toFixed(1)),
  },
  allocatedBytesPerRecord: {
    baseline: Math.round(baselineAllocation),
    fast: Math.round(fastAllocation),
    reductionPercent: Number(
      (((baselineAllocation - fastAllocation) / baselineAllocation) * 100).toFixed(1)
    ),
  },
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
