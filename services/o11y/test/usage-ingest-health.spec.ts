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
import {
  MAX_QUEUE_ID_CACHE_ENTRIES,
  QUEUE_ID_CACHE_TTL_MS,
  USAGE_QUEUE_NAME,
  clearUsageQueueIdCache,
  queryUsageQueueBacklog,
} from '../src/alerting/usage-queue-backlog-query';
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

afterEach(() => {
  clearUsageQueueIdCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const QUEUE_ID = 'a'.repeat(32);

function queueEnv(accountId: string): Parameters<typeof queryUsageQueueBacklog>[0] {
  return {
    O11Y_CF_ACCOUNT_ID: accountId,
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBundle({ O11Y_CF_CONTAINERS_API_TOKEN: 'fixture' }),
  };
}

function queueResponse(queueId: string, name = USAGE_QUEUE_NAME) {
  return Response.json({
    success: true,
    result: [{ queue_id: queueId, queue_name: name }],
    result_info: { total_pages: 1 },
  });
}

function metricsResponse(backlog: number) {
  return Response.json({
    success: true,
    result: { backlog_count: backlog, backlog_bytes: 100, oldest_message_timestamp_ms: 0 },
  });
}

function urlOf(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : input.toString();
}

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

it('reuses one queue ID lookup across repeated polls while fetching live metrics', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    calls.push(url);
    if (url.includes('queues?name=')) return queueResponse(QUEUE_ID);
    if (url.endsWith(`/queues/${QUEUE_ID}/metrics`)) return metricsResponse(10);
    throw new Error('Unexpected request');
  });

  const queryEnv = queueEnv('account-repeat');
  for (let i = 0; i < 3; i++) {
    const result = await queryUsageQueueBacklog(queryEnv);
    expect(result.queueId).toBe(QUEUE_ID);
    expect(result.backlogCount).toBe(10);
  }

  expect(calls.filter(url => url.includes('queues?name='))).toHaveLength(1);
  expect(calls.filter(url => url.endsWith('/metrics'))).toHaveLength(3);
});

it('coalesces concurrent cold queue ID lookups into a single upstream call', async () => {
  let lookupCalls = 0;
  let metricsCalls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.includes('queues?name=')) {
      lookupCalls++;
      return queueResponse(QUEUE_ID);
    }
    if (url.endsWith(`/queues/${QUEUE_ID}/metrics`)) {
      metricsCalls++;
      return metricsResponse(5);
    }
    throw new Error('Unexpected request');
  });

  const queryEnv = queueEnv('account-concurrent');
  const results = await Promise.all([
    queryUsageQueueBacklog(queryEnv),
    queryUsageQueueBacklog(queryEnv),
    queryUsageQueueBacklog(queryEnv),
  ]);

  expect(results.map(result => result.queueId)).toEqual([QUEUE_ID, QUEUE_ID, QUEUE_ID]);
  expect(lookupCalls).toBe(1);
  expect(metricsCalls).toBe(3);
});

it('evicts a failed queue ID lookup so the next poll retries', async () => {
  let lookupCalls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.includes('queues?name=')) {
      lookupCalls++;
      if (lookupCalls === 1) return new Response('unavailable', { status: 503 });
      return queueResponse(QUEUE_ID);
    }
    if (url.endsWith(`/queues/${QUEUE_ID}/metrics`)) return metricsResponse(7);
    throw new Error('Unexpected request');
  });

  const queryEnv = queueEnv('account-lookup-failure');
  await expect(queryUsageQueueBacklog(queryEnv)).rejects.toThrow('Queue lookup request failed');
  const result = await queryUsageQueueBacklog(queryEnv);
  expect(result.backlogCount).toBe(7);
  expect(lookupCalls).toBe(2);
});

it('refreshes the queue ID lookup after TTL expiry and explicit invalidation', async () => {
  let lookupCalls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.includes('queues?name=')) {
      lookupCalls++;
      return queueResponse(QUEUE_ID);
    }
    if (url.endsWith(`/queues/${QUEUE_ID}/metrics`)) return metricsResponse(3);
    throw new Error('Unexpected request');
  });

  const start = 1_000_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(start);
  const queryEnv = queueEnv('account-ttl');

  await queryUsageQueueBacklog(queryEnv);
  expect(lookupCalls).toBe(1);

  now.mockReturnValue(start + QUEUE_ID_CACHE_TTL_MS - 1);
  await queryUsageQueueBacklog(queryEnv);
  expect(lookupCalls).toBe(1);

  now.mockReturnValue(start + QUEUE_ID_CACHE_TTL_MS);
  await queryUsageQueueBacklog(queryEnv);
  expect(lookupCalls).toBe(2);

  clearUsageQueueIdCache('account-ttl');
  await queryUsageQueueBacklog(queryEnv);
  expect(lookupCalls).toBe(3);

  clearUsageQueueIdCache();
  await queryUsageQueueBacklog(queryEnv);
  expect(lookupCalls).toBe(4);
});

it('evicts a stale cached queue ID when metrics fail so the next poll re-resolves', async () => {
  const oldId = 'a'.repeat(32);
  const newId = 'b'.repeat(32);
  let currentId = oldId;
  let failMetrics = false;
  let lookupCalls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.includes('queues?name=')) {
      lookupCalls++;
      return queueResponse(currentId);
    }
    if (url.endsWith(`/queues/${oldId}/metrics`)) {
      if (failMetrics) return new Response('gone', { status: 404 });
      return metricsResponse(1);
    }
    if (url.endsWith(`/queues/${newId}/metrics`)) return metricsResponse(2);
    throw new Error('Unexpected request');
  });

  const queryEnv = queueEnv('account-metrics-failure');
  expect((await queryUsageQueueBacklog(queryEnv)).queueId).toBe(oldId);
  expect(lookupCalls).toBe(1);

  currentId = newId;
  failMetrics = true;
  await expect(queryUsageQueueBacklog(queryEnv)).rejects.toThrow('Queue metrics request failed');
  const result = await queryUsageQueueBacklog(queryEnv);
  expect(result.queueId).toBe(newId);
  expect(result.backlogCount).toBe(2);
  expect(lookupCalls).toBe(2);
});

it('isolates cached queue IDs by account', async () => {
  const ids: Record<string, string> = {
    'account-a': 'a'.repeat(32),
    'account-b': 'b'.repeat(32),
  };
  const lookupCalls = new Map<string, number>();
  const metricsIds: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    const account = url.match(/\/accounts\/([^/]+)\//)?.[1] ?? '';
    if (url.includes('queues?name=')) {
      lookupCalls.set(account, (lookupCalls.get(account) ?? 0) + 1);
      return queueResponse(ids[account]);
    }
    const metricsId = url.match(/\/queues\/([^/]+)\/metrics$/)?.[1];
    if (metricsId) {
      metricsIds.push(metricsId);
      return metricsResponse(4);
    }
    throw new Error('Unexpected request');
  });

  const envA = queueEnv('account-a');
  const envB = queueEnv('account-b');
  expect((await queryUsageQueueBacklog(envA)).queueId).toBe(ids['account-a']);
  expect((await queryUsageQueueBacklog(envB)).queueId).toBe(ids['account-b']);
  expect((await queryUsageQueueBacklog(envA)).queueId).toBe(ids['account-a']);
  expect((await queryUsageQueueBacklog(envB)).queueId).toBe(ids['account-b']);

  expect(lookupCalls.get('account-a')).toBe(1);
  expect(lookupCalls.get('account-b')).toBe(1);
  expect(metricsIds).toEqual([
    ids['account-a'],
    ids['account-b'],
    ids['account-a'],
    ids['account-b'],
  ]);
});

it('evicts the least recently used queue ID entry at capacity', async () => {
  const lookupCalls = new Map<string, number>();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    const account = url.match(/\/accounts\/([^/]+)\//)?.[1] ?? '';
    if (url.includes('queues?name=')) {
      lookupCalls.set(account, (lookupCalls.get(account) ?? 0) + 1);
      return queueResponse(QUEUE_ID);
    }
    if (url.endsWith(`/queues/${QUEUE_ID}/metrics`)) return metricsResponse(6);
    throw new Error('Unexpected request');
  });

  const accounts = Array.from(
    { length: MAX_QUEUE_ID_CACHE_ENTRIES + 1 },
    (_, index) => `account-${index}`
  );
  for (const account of accounts.slice(0, MAX_QUEUE_ID_CACHE_ENTRIES)) {
    await queryUsageQueueBacklog(queueEnv(account));
  }
  // Refresh account-0 so account-1 becomes the oldest entry.
  await queryUsageQueueBacklog(queueEnv(accounts[0]));
  await queryUsageQueueBacklog(queueEnv(accounts[MAX_QUEUE_ID_CACHE_ENTRIES]));

  expect(lookupCalls.get(accounts[0])).toBe(1);
  expect(lookupCalls.get(accounts[1])).toBe(1);

  await queryUsageQueueBacklog(queueEnv(accounts[0]));
  expect(lookupCalls.get(accounts[0])).toBe(1);

  await queryUsageQueueBacklog(queueEnv(accounts[1]));
  expect(lookupCalls.get(accounts[1])).toBe(2);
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
