import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateAlerts } from '../src/alerting/evaluate';
import { NATIVE_CONTAINER_APP } from '../src/alerting/container-allocations';
import { MONITORED_QUEUE_ID } from '../src/alerting/queue-backlog';
import type { AlertingConfig } from '../src/alerting/config-store';
import type { TtfbAlertingConfig } from '../src/alerting/ttfb-config-store';
import { stsBundle } from './sts-bundle-fixture';

const ERROR_EPISODE_KEY = 'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway';
const TTFB_EPISODE_KEY = 'o11y:episode:page:ttfb:openai:gpt-4:kilo-gateway';
const PAGE_WEBHOOK = 'https://hooks.slack.com/page';
const TICKET_WEBHOOK = 'https://hooks.slack.com/ticket';

const USAGE_QUEUE_ID = 'a'.repeat(32);
const DEAD_LETTER_ID = 'd'.repeat(32);
const ENKRYPT_DEAD_LETTER_ID = 'e'.repeat(32);

type SampleMode = 'above' | 'below' | 'below-min' | 'empty';

const errorConfig: AlertingConfig = {
  model: 'gpt-4',
  enabled: true,
  errorRateSlo: 0.999,
  minRequestsPerWindow: 100,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const ttfbConfig: TtfbAlertingConfig = {
  model: 'gpt-4',
  enabled: true,
  ttfbThresholdMs: 2000,
  ttfbSlo: 0.95,
  minRequestsPerWindow: 100,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeKv() {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    store,
  } as unknown as KVNamespace & { store: Map<string, string> };
}

function makeAlertConfigNamespace() {
  return {
    idFromName: () => 'global' as unknown as DurableObjectId,
    get: () => ({
      list: async () => [errorConfig],
      listTtfb: async () => [ttfbConfig],
    }),
  } as unknown as Env['ALERT_CONFIG_DO'];
}

function analyticsEngineRows(sql: string, mode: SampleMode): unknown[] {
  if (mode === 'empty') return [];
  const total = mode === 'below-min' ? 50 : 10_000;
  const isTtfb = sql.includes('double1 >');
  if (isTtfb) {
    const slow = mode === 'above' ? 9_000 : mode === 'below-min' ? 40 : 0;
    return [
      {
        provider: 'openai',
        model: 'gpt-4',
        client_name: 'kilo-gateway',
        weighted_slow: slow,
        weighted_total: total,
      },
    ];
  }
  const errors = mode === 'above' ? 1_000 : mode === 'below-min' ? 5 : 0;
  return [
    {
      provider: 'openai',
      model: 'gpt-4',
      client_name: 'kilo-gateway',
      weighted_errors: errors,
      weighted_total: total,
    },
  ];
}

function queueLookup(url: string, queueName: string, queueId: string): Response {
  if (!url.includes(`/queues?name=${queueName}&page=1`)) {
    throw new Error(`Unexpected queue lookup: ${url}`);
  }
  return Response.json({
    success: true,
    result: [{ queue_name: queueName, queue_id: queueId }],
    result_info: { total_pages: 1 },
  });
}

function requestBody(init?: RequestInit): string {
  if (typeof init?.body !== 'string') throw new Error('Expected a string request body');
  return init.body;
}

function makeFetch(state: { mode: SampleMode; backlog: number }) {
  const slackMessages: Array<{ webhook: string; body: unknown }> = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    if (url.endsWith('/analytics_engine/sql')) {
      return Response.json({ data: analyticsEngineRows(requestBody(init), state.mode) });
    }

    if (url.includes(`/queues/${MONITORED_QUEUE_ID}/metrics`)) {
      return Response.json({
        success: true,
        result: {
          backlog_count: state.backlog,
          backlog_bytes: 1,
          oldest_message_timestamp_ms: 0,
        },
      });
    }
    if (url.includes('/queues?name=usage-ingest-processing-eu&page=1')) {
      return queueLookup(url, 'usage-ingest-processing-eu', USAGE_QUEUE_ID);
    }
    if (url.includes(`/queues/${USAGE_QUEUE_ID}/metrics`)) {
      return Response.json({
        success: true,
        result: { backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 0 },
      });
    }
    if (url.includes('/queues?name=usage-ingest-processing-dlq-eu&page=1')) {
      return queueLookup(url, 'usage-ingest-processing-dlq-eu', DEAD_LETTER_ID);
    }
    if (url.includes('/queues?name=usage-ingest-enkrypt-dlq-eu&page=1')) {
      return queueLookup(url, 'usage-ingest-enkrypt-dlq-eu', ENKRYPT_DEAD_LETTER_ID);
    }
    if (
      url.includes(`/queues/${DEAD_LETTER_ID}/metrics`) ||
      url.includes(`/queues/${ENKRYPT_DEAD_LETTER_ID}/metrics`)
    ) {
      return Response.json({
        success: true,
        result: { backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 0 },
      });
    }

    if (url.includes('/containers/applications?')) {
      return Response.json({
        success: true,
        result: [
          { id: 'native-id', name: NATIVE_CONTAINER_APP, scheduling_policy: 'durable_object' },
        ],
        result_info: {},
      });
    }
    if (url.includes('/containers/applications/native-id/instances-v2')) {
      return Response.json({ success: true, result: [], result_info: {} });
    }

    if (url.startsWith('https://hooks.slack.com/')) {
      slackMessages.push({ webhook: url, body: JSON.parse(requestBody(init)) });
      return new Response(null, { status: 200 });
    }

    return new Response(null, { status: 404 });
  });
  return { fetchFn, slackMessages };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('evaluateAlerts SLO page episodes', () => {
  it('pages once per episode across sustained, empty and below-minimum samples, then reopens after three clear checks', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    const env = {
      ALERT_CONFIG_DO: makeAlertConfigNamespace(),
      O11Y_ALERT_STATE: kv,
      O11Y_CF_ACCOUNT_ID: 'test-account',
      STS: stsBundle({
        O11Y_CF_AE_API_TOKEN: 'ae-token',
        O11Y_CF_CONTAINERS_API_TOKEN: 'read-token',
        O11Y_SLACK_WEBHOOK_PAGE: PAGE_WEBHOOK,
        O11Y_SLACK_WEBHOOK_TICKET: TICKET_WEBHOOK,
      }),
    } as unknown as Env;

    const pageBodies = () =>
      slackMessages
        .filter(message => message.webhook === PAGE_WEBHOOK)
        .map(message => JSON.stringify(message.body));

    await evaluateAlerts(env);
    expect(pageBodies()).toHaveLength(2);
    expect(pageBodies().some(body => body.includes('LLM Error Rate SLO Breach'))).toBe(true);
    expect(pageBodies().some(body => body.includes('LLM TTFB Latency SLO Breach'))).toBe(true);
    expect(pageBodies().filter(body => body.includes('LLM Error Rate SLO Breach'))[0]).toContain(
      'Runbook: https://github.com/Kilo-Org/on-call/blob/main/runbooks/vercel-gateway-error-rate-slo-breach.md'
    );
    const ttfbPage = pageBodies().find(body => body.includes('LLM TTFB Latency SLO Breach'));
    expect(ttfbPage).toContain('Next step:');
    expect(ttfbPage).toContain(
      'Runbook: https://github.com/Kilo-Org/on-call/blob/main/runbooks/o11y-ttfb-latency-slo-breach.md'
    );
    expect(ttfbPage).not.toContain('vercel-gateway-error-rate-slo-breach.md');
    for (const body of pageBodies()) {
      expect(body.startsWith('{"text":"bot: ')).toBe(true);
    }
    expect(JSON.parse(kv.store.get(ERROR_EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
    });
    expect(JSON.parse(kv.store.get(TTFB_EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
    });

    for (const mode of ['above', 'above', 'empty', 'below-min', 'above'] as const) {
      state.mode = mode;
      await evaluateAlerts(env);
    }
    expect(pageBodies()).toHaveLength(2);

    state.mode = 'below';
    for (let check = 0; check < 3; check += 1) await evaluateAlerts(env);
    expect(JSON.parse(kv.store.get(ERROR_EPISODE_KEY) ?? '')).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(JSON.parse(kv.store.get(TTFB_EPISODE_KEY) ?? '')).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(pageBodies()).toHaveLength(2);

    state.mode = 'above';
    await evaluateAlerts(env);
    expect(pageBodies()).toHaveLength(4);
  });

  it('routes SLO and backlog pages to the page webhook with a next step, and tickets to the ticket webhook without one', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 50_000 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    const env = {
      ALERT_CONFIG_DO: makeAlertConfigNamespace(),
      O11Y_ALERT_STATE: kv,
      O11Y_CF_ACCOUNT_ID: 'test-account',
      STS: stsBundle({
        O11Y_CF_AE_API_TOKEN: 'ae-token',
        O11Y_CF_CONTAINERS_API_TOKEN: 'read-token',
        O11Y_SLACK_WEBHOOK_PAGE: PAGE_WEBHOOK,
        O11Y_SLACK_WEBHOOK_TICKET: TICKET_WEBHOOK,
      }),
    } as unknown as Env;

    await evaluateAlerts(env);

    const pageMessages = slackMessages.filter(message => message.webhook === PAGE_WEBHOOK);
    expect(pageMessages).toHaveLength(3);
    for (const message of pageMessages) {
      const body = JSON.stringify(message.body);
      expect(body).toContain('PAGE');
      expect(body).toContain('Next step:');
      expect(body.startsWith('{"text":"bot: ')).toBe(true);
    }
    const backlogPage = pageMessages.find(message =>
      JSON.stringify(message.body).includes('Queue Backlog Alert')
    );
    const backlogBody = JSON.stringify(backlogPage?.body);
    expect(backlogBody).toContain('session-ingest-processing');
    expect(backlogBody).toContain(
      'Runbook: https://github.com/Kilo-Org/on-call/blob/main/runbooks/session-ingest-health-and-rollout.md'
    );
    expect(slackMessages.filter(message => message.webhook === TICKET_WEBHOOK)).toHaveLength(0);
  });
});
