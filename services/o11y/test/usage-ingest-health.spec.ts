import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import {
  USAGE_QUEUE_DEPTH_PATH,
  USAGE_WRITER_COUNTS_PATH,
  UsageQueueDepthSchema,
  UsageWriterObservationSchema,
} from '@kilocode/app-shared/observability';
import { USAGE_WRITER_TELEMETRY } from '@kilocode/worker-utils';
import { registerAlertingConfigRoutes } from '../src/alerting/config-routes';
import { readUsageWriterCounts } from '../src/alerting/usage-writer-counts';
import { createAxiomClient } from '../src/signals/axiom';
import { STS_ENV, o11yBearer, stsJwks } from './sts-request-auth';
import { stsBundle } from './sts-bundle-fixture';

const writer = { rejected: 10, failed: 1, recentSuccesses: 2, estimatedSuccesses: 989 };
const table = {
  fields: ['sampleRate', 'rejected', 'failed', 'successes', 'recentSuccesses'].map(name => ({
    name,
  })),
  // 889 full-rate successes plus one observed at 1%. Keep recent evidence unweighted.
  columns: [
    [1, 0.01],
    [10, 0],
    [1, 0],
    [889, 1],
    [1, 1],
  ],
};

afterEach(() => vi.unstubAllGlobals());

it('queries one fixed minute per observation bucket and rejects partial or missing aggregates', async () => {
  const start = Date.UTC(2026, 1, 1);
  const fetcher = vi.fn<typeof fetch>();
  const client = createAxiomClient(fetcher, 'fixture');
  fetcher
    .mockResolvedValueOnce(Response.json({ status: { isPartial: false }, tables: [table] }))
    .mockResolvedValueOnce(Response.json({ status: { isPartial: true }, tables: [table] }))
    .mockResolvedValueOnce(Response.json({ status: { isPartial: false }, tables: [] }));
  expect(await readUsageWriterCounts(client, start)).toEqual(writer);
  expect(await readUsageWriterCounts(client, start + 59_999)).toBeNull();
  expect(await readUsageWriterCounts(client, start + 60_000)).toBeNull();
  const queries = fetcher.mock.calls.map(([, init]) => {
    if (typeof init?.body !== 'string') throw new Error('Expected Axiom JSON');
    const query: unknown = JSON.parse(init.body);
    return query;
  });
  expect(queries[0]).toEqual(queries[1]);
  const endTime = new Date(start - 30_000).toISOString();
  expect(queries[0]).toMatchObject({ startTime: new Date(start - 90_000).toISOString(), endTime });
  expect(queries[2]).toMatchObject({ startTime: endTime });
  const apl = (queries[0] as { apl: string }).apl;
  for (const literal of [
    USAGE_WRITER_TELEMETRY.route,
    USAGE_WRITER_TELEMETRY.events.admission,
    USAGE_WRITER_TELEMETRY.events.completion,
    USAGE_WRITER_TELEMETRY.fields.event,
    USAGE_WRITER_TELEMETRY.fields.writerCaller,
    USAGE_WRITER_TELEMETRY.fields.writerClass,
    USAGE_WRITER_TELEMETRY.fields.entrypoint,
    USAGE_WRITER_TELEMETRY.fields.outcome,
    USAGE_WRITER_TELEMETRY.fields.sampleRate,
    USAGE_WRITER_TELEMETRY.writerCaller.queue,
    USAGE_WRITER_TELEMETRY.writerClass.queue,
    USAGE_WRITER_TELEMETRY.entrypoints.writerEndpoint,
    USAGE_WRITER_TELEMETRY.outcomes.rejected,
    USAGE_WRITER_TELEMETRY.outcomes.recorded,
    USAGE_WRITER_TELEMETRY.outcomes.duplicate,
    USAGE_WRITER_TELEMETRY.outcomes.error,
    USAGE_WRITER_TELEMETRY.outcomes.notRecorded,
  ]) {
    expect(apl).toContain(literal);
  }
});

it.each([
  [0, 0, 0, 1, 1],
  [null, 0, 0, 1, 1],
  [0.5, 1, 0, 1, 1],
  [0.5, 0, 1, 1, 1],
  [1, 0, 0, 0, 1],
])('rejects incomplete sampling evidence (%s, %s, %s, %s, %s)', async (...values) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      status: { isPartial: false },
      tables: [{ ...table, columns: values.map(value => [value]) }],
    })
  );
  expect(await readUsageWriterCounts(createAxiomClient(fetcher, 'fixture'), Date.now())).toBeNull();
});

it('authenticates both live reads and returns only the requested observation', async () => {
  const app = new Hono<{ Bindings: Env }>();
  registerAlertingConfigRoutes(app);
  const ctx = createExecutionContext();
  const bindings = {
    ...env,
    ...STS_ENV,
    STS: stsBundle({
      O11Y_CF_CONTAINERS_API_TOKEN: 'fixture',
      O11Y_AXIOM_QUERY_TOKEN: 'fixture',
    }),
  };
  const calls: string[] = [];
  const id = 'a'.repeat(32);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const jwks = await stsJwks(input);
    if (jwks) return jwks;
    const url = input instanceof Request ? input.url : input.toString();
    calls.push(url);
    if (url.includes('queues?name=usage-ingest-processing-eu&'))
      return Response.json({
        success: true,
        result: [{ queue_id: id, queue_name: 'usage-ingest-processing-eu' }],
        result_info: { total_pages: 1 },
      });
    if (url.endsWith(`/queues/${id}/metrics`))
      return Response.json({
        success: true,
        result: { backlog_count: 10_000, backlog_bytes: 1000, oldest_message_timestamp_ms: 0 },
      });
    if (url.includes('axiom.co'))
      return Response.json({ status: { isPartial: false }, tables: [table] });
    throw new Error('Unexpected request');
  });
  for (const path of [USAGE_QUEUE_DEPTH_PATH, USAGE_WRITER_COUNTS_PATH]) {
    expect((await app.request(path, {}, bindings, ctx)).status).toBe(401);
  }
  expect(calls).toHaveLength(0);
  const headers = { authorization: `Bearer ${await o11yBearer('alertingRead')}` };
  const queue = await app.request(USAGE_QUEUE_DEPTH_PATH, { headers }, bindings, ctx);
  expect(queue.headers.get('cache-control')).toBe('no-store');
  expect(UsageQueueDepthSchema.parse(await queue.json()).backlog).toBe(10_000);
  expect(calls).toHaveLength(2);
  const counts = await app.request(USAGE_WRITER_COUNTS_PATH, { headers }, bindings, ctx);
  expect(counts.headers.get('cache-control')).toBe('no-store');
  expect(UsageWriterObservationSchema.parse(await counts.json()).writer).toEqual(writer);
  expect(calls).toHaveLength(3);
  await waitOnExecutionContext(ctx);
});
