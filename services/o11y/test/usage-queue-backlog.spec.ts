import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { evaluateAlerts } from '../src/alerting/evaluate';
import { MONITORED_QUEUE_ID } from '../src/alerting/queue-backlog';
import { DEAD_LETTER_QUEUE_NAME, DEAD_LETTER_QUEUE_NAMES } from '../src/alerting/dead-letter-queue';
import { stsBundle } from './sts-bundle-fixture';

const NAME = 'usage-ingest-processing-eu';
const ID = 'a'.repeat(32);
const DLQ_ID = 'd'.repeat(32);
const DLQ_IDS = new Map(
  DEAD_LETTER_QUEUE_NAMES.map((name, index) => [
    name,
    name === DEAD_LETTER_QUEUE_NAME ? DLQ_ID : (index + 1).toString(16).padStart(32, '0'),
  ])
);
const KEY = `o11y:queue_backlog:${ID}`;

function harness() {
  const recordUsageHealth = vi.fn(async () => {});
  const store = new Map<string, string>();
  const sent: Array<{ url: string; body: string }> = [];
  let count = 0;
  let failure = '';
  const calls: string[] = [];
  const metrics = (backlog: number) =>
    Response.json({
      success: true,
      result: {
        backlog_count: backlog,
        backlog_bytes: 123456,
        oldest_message_timestamp_ms: 1780560000000,
      },
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      if (url.includes('axiom.co')) {
        return Response.json({
          status: { isPartial: failure === 'partial' },
          tables: [
            {
              fields: [{ name: 'rejected' }, { name: 'failed' }, { name: 'recentSuccesses' }],
              columns: [[10], [1], [100]],
            },
          ],
        });
      }
      if (url.includes(`/queues?name=${NAME}&`)) {
        if (failure === 'lookup-http') return new Response(null, { status: 403 });
        if (failure === 'lookup-api') return Response.json({ success: false });
        if (failure === 'schema') return Response.json({ success: true, result: [] });
        const page = new URL(url).searchParams.get('page');
        const queue = { queue_name: NAME, queue_id: failure === 'id' ? '../bad' : ID };
        return Response.json({
          success: true,
          result:
            failure === 'missing'
              ? []
              : failure === 'ambiguous'
                ? [queue, queue]
                : page === '1'
                  ? [{ queue_name: `${NAME}-other`, queue_id: ID }]
                  : [queue],
          result_info: {
            total_pages: failure === 'pagination' ? 21 : failure === 'fraction' ? 1.5 : 2,
          },
        });
      }
      if (url.includes(`/queues/${ID}/metrics`)) {
        if (failure === 'metrics-http') return new Response(null, { status: 503 });
        if (failure === 'metrics-api') return Response.json({ success: false });
        if (failure === 'metrics-schema') return Response.json({ success: true, result: {} });
        return metrics(count);
      }
      if (url.includes(`/queues/${MONITORED_QUEUE_ID}/metrics`)) return metrics(50000);
      if (url.includes(`/queues?name=${DEAD_LETTER_QUEUE_NAME}&`))
        return Response.json({
          success: true,
          result: [{ queue_name: DEAD_LETTER_QUEUE_NAME, queue_id: DLQ_ID }],
          result_info: { total_pages: 1 },
        });
      if (url.includes(`/queues/${DLQ_ID}/metrics`)) return metrics(1);
      const dlqLookup = /\/queues\?name=([^&]+)&page=1$/.exec(url);
      if (dlqLookup) {
        const queueName = decodeURIComponent(dlqLookup[1]);
        const queueId = DLQ_IDS.get(queueName);
        if (queueId && queueId !== DLQ_ID) {
          return Response.json({
            success: true,
            result: [{ queue_name: queueName, queue_id: queueId }],
            result_info: { total_pages: 1 },
          });
        }
      }
      const dlqMetrics = /\/queues\/([a-f0-9]{32})\/metrics$/.exec(url);
      if (dlqMetrics && [...DLQ_IDS.values()].includes(dlqMetrics[1])) return metrics(0);
      if (url.startsWith('https://hooks.slack.com/')) {
        const body = init?.body;
        if (typeof body !== 'string') throw new Error('Expected Slack JSON');
        if (failure === 'notify' && body.includes(NAME)) return new Response(null, { status: 503 });
        sent.push({ url, body });
        return new Response(null, { status: 200 });
      }
      if (url.includes('/containers/dash/applications'))
        return Response.json({
          success: true,
          result: [],
          result_info: { total_pages: 1 },
        });
      return new Response(null, { status: 503 });
    })
  );
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    SIGNAL_STATE_DO: {
      idFromName: () => 'global',
      get: () => ({ recordUsageHealth }),
    },
    ALERT_CONFIG_DO: {
      idFromName: () => 'global',
      get: () => {
        throw new Error('config unavailable');
      },
    },
    O11Y_ALERT_STATE: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    },
    O11Y_CF_ACCOUNT_ID: 'test-account',
    STS: stsBundle({
      O11Y_CF_CONTAINERS_API_TOKEN: 'synthetic-token',
      O11Y_AXIOM_QUERY_TOKEN: 'synthetic-query-token',
      O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/page',
      O11Y_SLACK_WEBHOOK_TICKET: 'https://hooks.slack.com/ticket',
    }),
  } as unknown as Env;
  return {
    store,
    sent,
    calls,
    recordUsageHealth,
    usage: () => sent.filter(item => item.body.includes(NAME)),
    tick: async (backlog: number, fail = '', ctx?: ExecutionContext) => {
      count = backlog;
      failure = fail;
      // Other infrastructure deliberately fails: the real scheduled evaluator must continue.
      return evaluateAlerts(env, ctx).then(
        () => '',
        (error: Error) => error.message
      );
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('scheduled main usage queue backlog alert', () => {
  it('joins the single native reading to one writer aggregate and fails closed on a partial query', async () => {
    const h = harness();
    for (const failure of ['', 'partial']) {
      const ctx = createExecutionContext();
      await h.tick(9_999, failure, ctx);
      await waitOnExecutionContext(ctx);
      expect(h.recordUsageHealth).toHaveBeenLastCalledWith(
        expect.objectContaining({
          backlog: 9_999,
          writer: failure ? null : { rejected: 10, failed: 1, recentSuccesses: 100 },
        })
      );
    }
    expect(h.calls.filter(url => url.includes('axiom.co'))).toHaveLength(2);
    expect(h.usage()).toHaveLength(0);
  });

  it('publishes 10k immediately without querying logs or raising a live alert', async () => {
    const h = harness();
    const ctx = createExecutionContext();
    await h.tick(10_000, '', ctx);
    await waitOnExecutionContext(ctx);
    expect(h.recordUsageHealth).toHaveBeenCalledWith(
      expect.objectContaining({ backlog: 10_000, writer: null })
    );
    expect(h.calls.some(url => url.includes('axiom.co'))).toBe(false);
    expect(h.usage()).toHaveLength(0);
  });

  it('shares the native sample even when Slack fails and never substitutes zero on lookup failure', async () => {
    const h = harness();
    const ctx = createExecutionContext();
    await h.tick(25_000, 'notify', ctx);
    await h.tick(0, 'lookup-http', ctx);
    await waitOnExecutionContext(ctx);
    expect(h.recordUsageHealth).toHaveBeenCalledWith(
      expect.objectContaining({ backlog: 25_000, writer: null })
    );
    expect(h.recordUsageHealth).toHaveBeenCalledWith(
      expect.objectContaining({ backlog: null, writer: null })
    );
    expect(h.calls.filter(url => url.includes(`/queues/${ID}/metrics`))).toHaveLength(1);
    expect(h.calls.some(url => url.includes('axiom.co'))).toBe(false);
  });

  it('polls exact paginated name without logs, crosses thresholds and pages only once while active', async () => {
    const h = harness();
    for (const n of [24999, 25000, 25000, 50000, 149999, 150000, 150000, 250000]) await h.tick(n);
    expect(h.usage().map(item => item.url)).toEqual([
      'https://hooks.slack.com/ticket',
      'https://hooks.slack.com/page',
    ]);
    const body = h.usage()[0].body;
    for (const value of [
      NAME,
      ID,
      '25,000',
      '123,456',
      '2026-06-04T08:00:00.000Z',
      'services/usage-ingest/README.md#main-queue-backlog-alert',
    ])
      expect(body).toContain(value);
    expect(h.calls.some(url => url.includes(`name=${NAME}&page=2`))).toBe(true);
    expect(h.store.has(KEY)).toBe(true);
    expect(h.store.has(`o11y:queue_backlog:${MONITORED_QUEUE_ID}`)).toBe(true);
    expect(h.sent.some(item => item.body.includes('Dead-Letter Queue Alert'))).toBe(true);
  });

  it('re-arms only after three below-threshold observations', async () => {
    const h = harness();
    for (const n of [50000, 0, 0, 50000]) await h.tick(n);
    expect(h.usage()).toHaveLength(1);
    for (const n of [0, 0, 0, 25000, 50000]) await h.tick(n);
    expect(h.usage()).toHaveLength(3);
  });

  it('pages at 50k even when the first sample is much higher, then re-arms after recovery', async () => {
    const h = harness();
    await h.tick(920000);
    expect(h.usage()).toHaveLength(1);
    expect(h.usage()[0].body).toContain('PAGE');
    expect(h.usage()[0].body).toContain('*Threshold:*\\n50,000 messages');
    for (const n of [150000, 250000, 49999, 49999, 50000, 49999, 49999]) await h.tick(n);
    expect(h.usage()).toHaveLength(1);
    await h.tick(49999);
    await h.tick(250000);
    expect(h.usage()).toHaveLength(2);
    expect(h.usage()[1].body).toContain('*Threshold:*\\n50,000 messages');
  });

  it('preserves a previously persisted active page and resets its recovery streak above 50k', async () => {
    const h = harness();
    h.store.set(
      KEY,
      JSON.stringify({
        ticket: { active: true, consecutiveBelowCount: 0 },
        page: { active: true, consecutiveBelowCount: 2, nextThresholdCount: 150000 },
      })
    );
    await h.tick(250000);
    expect(h.usage()).toHaveLength(0);
    expect(JSON.parse(h.store.get(KEY) ?? '')).toMatchObject({
      page: { consecutiveBelowCount: 0 },
    });
    for (const n of [49999, 49999]) await h.tick(n);
    expect(h.usage()).toHaveLength(0);
    await h.tick(50000);
    expect(h.usage()).toHaveLength(0);
    for (const n of [49999, 49999, 49999, 50000]) await h.tick(n);
    expect(h.usage()).toHaveLength(1);
  });

  it('retries failed first and re-armed pages without recording them as sent', async () => {
    const h = harness();
    expect(await h.tick(250000, 'notify')).toContain('usage_queue_backlog evaluation');
    expect(h.store.has(KEY)).toBe(false);
    await h.tick(250000);
    expect(h.usage()).toHaveLength(1);
    for (const n of [49999, 49999, 49999]) await h.tick(n);
    const before = h.store.get(KEY);
    expect(await h.tick(150000, 'notify')).toContain('usage_queue_backlog evaluation');
    expect(h.store.get(KEY)).toBe(before);
    await h.tick(150000);
    expect(h.usage()).toHaveLength(2);
    await h.tick(250000);
    expect(h.usage()).toHaveLength(2);
  });

  it.each([
    'lookup-http',
    'lookup-api',
    'schema',
    'missing',
    'ambiguous',
    'id',
    'pagination',
    'fraction',
    'metrics-http',
    'metrics-api',
    'metrics-schema',
  ])('surfaces %s without healthy state or blocking other queue checks', async failure => {
    const h = harness();
    expect(await h.tick(50000, failure)).toContain('usage_queue_backlog evaluation');
    expect(h.store.has(KEY)).toBe(false);
    expect(h.usage()).toHaveLength(0);
    expect(h.store.has(`o11y:queue_backlog:${MONITORED_QUEUE_ID}`)).toBe(true);
    expect(h.sent.some(item => item.body.includes('Dead-Letter Queue Alert'))).toBe(true);
  });
});
