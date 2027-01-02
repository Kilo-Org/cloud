import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateAlerts } from '../src/alerting/evaluate';
import { NATIVE_CONTAINER_APP } from '../src/alerting/container-allocations';
import { MONITORED_QUEUE_NAME } from '../src/alerting/queue-backlog';
import {
  DEAD_LETTER_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAMES,
  ENKRYPT_DEAD_LETTER_QUEUE_NAME,
} from '../src/alerting/dead-letter-queue';
import type { AlertingConfig } from '../src/alerting/config-store';
import type { TtfbAlertingConfig } from '../src/alerting/ttfb-config-store';
import { stsBundle } from './sts-bundle-fixture';

const ERROR_EPISODE_KEY = 'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway';
const TTFB_EPISODE_KEY = 'o11y:episode:page:ttfb:openai:gpt-4:kilo-gateway';
const PAGE_WEBHOOK = 'https://hooks.slack.com/page';
const TICKET_WEBHOOK = 'https://hooks.slack.com/ticket';

const USAGE_QUEUE_ID = 'a'.repeat(32);
const SESSION_QUEUE_ID = 'b'.repeat(32);
const DEAD_LETTER_ID = 'd'.repeat(32);
const ENKRYPT_DEAD_LETTER_ID = 'e'.repeat(32);
const DEAD_LETTER_IDS = new Map(
  DEAD_LETTER_QUEUE_NAMES.map((name, index) => [
    name,
    name === DEAD_LETTER_QUEUE_NAME
      ? DEAD_LETTER_ID
      : name === ENKRYPT_DEAD_LETTER_QUEUE_NAME
        ? ENKRYPT_DEAD_LETTER_ID
        : (index + 1).toString(16).padStart(32, '0'),
  ])
);

type SampleMode =
  | 'above'
  | 'below'
  | 'below-min'
  | 'empty'
  | 'invalid'
  | 'invalid-numerator'
  | 'partial'
  | 'short-below';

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
  const gets = new Map<string, number>();
  const failPuts = new Set<string>();
  const singleGetKeys: string[] = [];
  const bulkGetCalls: string[][] = [];
  return {
    get: async (keyOrKeys: string | string[]) => {
      if (Array.isArray(keyOrKeys)) {
        bulkGetCalls.push(keyOrKeys);
        const result = new Map<string, string | null>();
        for (const key of keyOrKeys) {
          gets.set(key, (gets.get(key) ?? 0) + 1);
          result.set(key, store.get(key) ?? null);
        }
        return result;
      }
      singleGetKeys.push(keyOrKeys);
      gets.set(keyOrKeys, (gets.get(keyOrKeys) ?? 0) + 1);
      return store.get(keyOrKeys) ?? null;
    },
    put: async (key: string, value: string) => {
      if (failPuts.has(key)) throw new Error('kv put failed');
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    store,
    gets,
    failPuts,
    singleGetKeys,
    bulkGetCalls,
  } as unknown as KVNamespace & {
    store: Map<string, string>;
    gets: Map<string, number>;
    failPuts: Set<string>;
    singleGetKeys: string[];
    bulkGetCalls: string[][];
  };
}

function makeConfigNamespace(errors: AlertingConfig[], ttfb: TtfbAlertingConfig[]) {
  return {
    idFromName: () => 'global' as unknown as DurableObjectId,
    get: () => ({
      list: async () => errors,
      listTtfb: async () => ttfb,
    }),
  } as unknown as Env['ALERT_CONFIG_DO'];
}

function makeEnv(
  kv: KVNamespace,
  configNamespace = makeConfigNamespace([errorConfig], [ttfbConfig])
): Env {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ALERT_CONFIG_DO: configNamespace,
    O11Y_ALERT_STATE: kv,
    O11Y_CF_ACCOUNT_ID: 'test-account',
    STS: stsBundle({
      CF_ANALYTICS_ENGINE_TOKEN: 'ae-token',
      O11Y_CF_CONTAINERS_API_TOKEN: 'read-token',
      O11Y_SLACK_WEBHOOK_PAGE: PAGE_WEBHOOK,
      O11Y_SLACK_WEBHOOK_TICKET: TICKET_WEBHOOK,
    }),
  } as unknown as Env;
}

function analyticsEngineRows(sql: string, mode: SampleMode): unknown[] {
  if (mode === 'empty') return [];
  const isTtfb = sql.includes('double1 >');
  if (mode === 'partial') {
    // Only the 5m page window reports a healthy sample; the 30m window has
    // no row, so the dimension is observed once and must not close.
    return !isTtfb && sql.includes("INTERVAL '5' MINUTE")
      ? [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_errors: 0,
            weighted_total: 10_000,
          },
        ]
      : [];
  }
  if (mode === 'invalid-numerator') {
    // The volume qualifies, but the numerator is missing or larger than the
    // total: unusable, so the episode must not advance either way.
    return isTtfb
      ? [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_slow: 20_000,
            weighted_total: 10_000,
          },
        ]
      : [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_errors: null,
            weighted_total: 10_000,
          },
        ];
  }
  if (mode === 'invalid') {
    // Zero volume makes the burn rate NaN; it must not read as healthy.
    return isTtfb
      ? [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_slow: 0,
            weighted_total: 0,
          },
        ]
      : [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_errors: 0,
            weighted_total: 0,
          },
        ];
  }
  if (mode === 'short-below') {
    // The long window burned, the short window did not: the configured
    // multiwindow predicate is observed false, not missing.
    const inShortWindow = /INTERVAL '[13]' MINUTE/.test(sql);
    return isTtfb
      ? [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_slow: inShortWindow ? 0 : 9_000,
            weighted_total: 10_000,
          },
        ]
      : [
          {
            provider: 'openai',
            model: 'gpt-4',
            client_name: 'kilo-gateway',
            weighted_errors: inShortWindow ? 0 : 1_000,
            weighted_total: 10_000,
          },
        ];
  }
  const total = mode === 'below-min' ? 50 : 10_000;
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

function requestBody(init?: RequestInit): string {
  if (typeof init?.body !== 'string') throw new Error('Expected a string request body');
  return init.body;
}

function makeFetch(state: {
  mode: SampleMode;
  backlog: number;
  fail?: (sql: string) => boolean;
  failBody?: string;
  rows?: (sql: string) => unknown[];
  failSlack?: (body: string) => boolean;
  failSlackBody?: string;
  hold?: { match: (sql: string) => boolean; gate: Promise<void>; skip?: number };
}) {
  const slackMessages: Array<{ webhook: string; body: unknown }> = [];
  const sqlCalls: string[] = [];
  let heldMatches = 0;
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    if (url.endsWith('/analytics_engine/sql')) {
      const sql = requestBody(init);
      sqlCalls.push(sql);
      if (state.hold?.match(sql)) {
        if (heldMatches < (state.hold.skip ?? 0)) heldMatches += 1;
        else await state.hold.gate;
      }
      if (state.fail?.(sql)) {
        return new Response(state.failBody ?? 'upstream failed', { status: 500 });
      }
      return Response.json({ data: state.rows?.(sql) ?? analyticsEngineRows(sql, state.mode) });
    }

    if (url.includes(`/queues/${SESSION_QUEUE_ID}/metrics`)) {
      return Response.json({
        success: true,
        result: {
          backlog_count: state.backlog,
          backlog_bytes: 1,
          oldest_message_timestamp_ms: 0,
        },
      });
    }
    if (url.includes('/queues?per_page=100&page=1')) {
      return Response.json({
        success: true,
        result: [
          { queue_name: 'usage-ingest-processing-eu', queue_id: USAGE_QUEUE_ID },
          { queue_name: MONITORED_QUEUE_NAME, queue_id: SESSION_QUEUE_ID },
          ...[...DEAD_LETTER_IDS.entries()].map(([queue_name, queue_id]) => ({
            queue_name,
            queue_id,
          })),
        ],
        result_info: { total_pages: 1 },
      });
    }
    if (url.includes(`/queues/${USAGE_QUEUE_ID}/metrics`)) {
      return Response.json({
        success: true,
        result: { backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 0 },
      });
    }
    if ([...DEAD_LETTER_IDS.values()].some(queueId => url.includes(`/queues/${queueId}/metrics`))) {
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
      const body = requestBody(init);
      if (state.failSlack?.(body)) {
        return new Response(state.failSlackBody ?? 'slack failed', { status: 500 });
      }
      slackMessages.push({ webhook: url, body: JSON.parse(body) });
      return new Response(null, { status: 200 });
    }

    return new Response(null, { status: 404 });
  });
  return { fetchFn, slackMessages, sqlCalls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeConcurrencyTracker() {
  let active = 0;
  let peak = 0;
  return {
    get peak() {
      return peak;
    },
    async track<T>(fn: () => Promise<T>): Promise<T> {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        return await fn();
      } finally {
        active -= 1;
      }
    },
  };
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const CONCURRENCY_BARRIER_MS = 2_000;

async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function fetchUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function trackKvIo(kv: KVNamespace) {
  const getTracker = makeConcurrencyTracker();
  const putTracker = makeConcurrencyTracker();
  const typed = kv as unknown as {
    get: (key: string | string[]) => Promise<string | null | Map<string, string | null>>;
    put: (key: string, value: string, options?: unknown) => Promise<void>;
  };
  const baseGet = typed.get;
  const basePut = typed.put;
  typed.get = (key: string | string[]) => getTracker.track(() => baseGet(key));
  typed.put = (key: string, value: string, options?: unknown) =>
    putTracker.track(() => basePut(key, value, options));
  return { getPeak: () => getTracker.peak, putPeak: () => putTracker.peak };
}

describe('evaluateAlerts SLO page episodes', () => {
  it('filters error-rate and TTFB Analytics Engine queries by configured models in SQL', async () => {
    const kv = makeKv();
    const state = { mode: 'above' as SampleMode, backlog: 0 };
    const { fetchFn, sqlCalls } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    await evaluateAlerts(makeEnv(kv));

    const errorSql = sqlCalls.filter(sql => sql.includes("blob4 = '1'"));
    const ttfbSql = sqlCalls.filter(sql => sql.includes('double1 >'));
    expect(errorSql.length).toBeGreaterThan(0);
    expect(ttfbSql.length).toBeGreaterThan(0);
    for (const sql of errorSql) {
      expect(sql).toContain("AND blob2 = 'gpt-4'");
    }
    for (const sql of ttfbSql) {
      expect(sql).toContain("AND blob2 = 'gpt-4'");
    }
  });

  it('pages once per episode across sustained, empty and below-minimum samples, then reopens after three clear checks', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    const env = makeEnv(kv);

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

    // The page marker from the first episode is still valid; an explicitly
    // closed episode must page again anyway.
    expect(kv.store.has('o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway')).toBe(true);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: false, consecutiveBelowCount: 0 })
    );
    state.mode = 'above';
    await evaluateAlerts(env);
    expect(pageBodies()).toHaveLength(4);
  });

  it('routes SLO and backlog pages to the page webhook with a next step, and tickets to the ticket webhook without one', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 50_000 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    const env = makeEnv(kv);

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

  it('isolates a failed combined TTFB short query without paging or writing episode state', async () => {
    const kv = makeKv();
    const slowModel: TtfbAlertingConfig = { ...ttfbConfig, model: 'gpt-4', ttfbThresholdMs: 2000 };
    const fastModel: TtfbAlertingConfig = { ...ttfbConfig, model: 'gpt-4o', ttfbThresholdMs: 1000 };
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      fail: sql => sql.includes('double1 >') && /INTERVAL '[13]' MINUTE/.test(sql),
      rows: sql => {
        if (!sql.includes('double1 >') || /INTERVAL '[13]' MINUTE/.test(sql)) return [];
        return ['gpt-4', 'gpt-4o'].map(model => ({
          provider: 'openai',
          model,
          client_name: 'kilo-gateway',
          weighted_slow: 9_000,
          weighted_total: 10_000,
        }));
      },
    });
    vi.stubGlobal('fetch', fetchFn);

    const env = makeEnv(kv, makeConfigNamespace([], [slowModel, fastModel]));

    await expect(evaluateAlerts(env)).rejects.toThrow(/ttfb short window \(5m\)/);

    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(0);
    expect(kv.store.has('o11y:episode:page:ttfb:openai:gpt-4:kilo-gateway')).toBe(false);
    expect(kv.store.has('o11y:episode:page:ttfb:openai:gpt-4o:kilo-gateway')).toBe(false);
  });

  it('applies a page from the first window when the second window query fails', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch({
      ...state,
      fail: sql => sql.includes("INTERVAL '30' MINUTE"),
    });
    vi.stubGlobal('fetch', fetchFn);

    const env = makeEnv(kv);

    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate window \(30m\)/);

    const pages = slackMessages
      .filter(message => message.webhook === PAGE_WEBHOOK)
      .map(message => JSON.stringify(message.body));
    expect(pages).toHaveLength(2);
    expect(pages.some(body => body.includes('LLM Error Rate SLO Breach'))).toBe(true);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);
  });

  it('treats malformed counts as unobserved and rearms after valid clears', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv);

    await evaluateAlerts(env);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(2);

    state.mode = 'invalid';
    for (let check = 0; check < 4; check += 1) await evaluateAlerts(env);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(2);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);
    expect(kv.store.has(TTFB_EPISODE_KEY)).toBe(true);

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

    expect(kv.store.has('o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway')).toBe(true);
    state.mode = 'above';
    await evaluateAlerts(env);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(4);
  });

  it('seeds an episode from a pre-episode page marker instead of re-paging', async () => {
    const kv = makeKv();
    kv.store.set('o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway', new Date().toISOString());
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv);

    await evaluateAlerts(env);

    const pages = slackMessages
      .filter(message => message.webhook === PAGE_WEBHOOK)
      .map(message => JSON.stringify(message.body));
    expect(pages.some(body => body.includes('LLM Error Rate SLO Breach'))).toBe(false);
    expect(pages).toHaveLength(1);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 0 })
    );
  });

  it('treats a valid short window below threshold as an observed non-breach', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv);

    await evaluateAlerts(env);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);

    state.mode = 'short-below';
    for (let check = 0; check < 3; check += 1) await evaluateAlerts(env);
    expect(JSON.parse(kv.store.get(ERROR_EPISODE_KEY) ?? '')).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(JSON.parse(kv.store.get(TTFB_EPISODE_KEY) ?? '')).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
  });

  it('keeps an open episode when only one page window observed it', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv);

    await evaluateAlerts(env);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);

    state.mode = 'partial';
    for (let check = 0; check < 4; check += 1) await evaluateAlerts(env);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);
  });

  it('delivers the other dimension when one Slack page fails and retries the failed one next tick', async () => {
    const kv = makeKv();
    const secondConfig: AlertingConfig = { ...errorConfig, model: 'gpt-4o' };
    const state: {
      mode: SampleMode;
      backlog: number;
      rows: (sql: string) => unknown[];
      failSlack?: (body: string) => boolean;
    } = {
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? [
              {
                provider: 'openai',
                model: 'gpt-4',
                client_name: 'kilo-gateway',
                weighted_errors: 1_000,
                weighted_total: 10_000,
              },
              {
                provider: 'openai',
                model: 'gpt-4o',
                client_name: 'kilo-gateway',
                weighted_errors: 1_000,
                weighted_total: 10_000,
              },
            ]
          : [],
      failSlack: body => body.includes('gpt-4o'),
    };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig, secondConfig], []));

    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate page episode \(openai\/gpt-4o/);
    expect(
      slackMessages
        .filter(message => message.webhook === PAGE_WEBHOOK)
        .map(message => JSON.stringify(message.body))
    ).toHaveLength(1);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);
    expect(kv.store.has('o11y:episode:page:error_rate:openai:gpt-4o:kilo-gateway')).toBe(false);

    state.failSlack = undefined;
    await evaluateAlerts(env);
    const delivered = slackMessages
      .filter(message => message.webhook === PAGE_WEBHOOK)
      .map(message => JSON.stringify(message.body));
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain('gpt-4o');
    expect(kv.store.has('o11y:episode:page:error_rate:openai:gpt-4o:kilo-gateway')).toBe(true);
  });

  it('does not leak a Slack webhook response body into evaluation errors', async () => {
    const canary = 'CANARY_SLACK_RESPONSE_MARKER_9f3a';
    const kv = makeKv();
    const state: {
      mode: SampleMode;
      backlog: number;
      failSlack?: (body: string) => boolean;
      failSlackBody?: string;
    } = {
      mode: 'above',
      backlog: 0,
      failSlack: () => true,
      failSlackBody: canary,
    };
    const { fetchFn } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    const failure = await evaluateAlerts(makeEnv(kv)).then(
      () => expect.fail('expected a failure'),
      (caught: unknown) => caught
    );
    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.message).toContain('error_rate page episode (openai/gpt-4/kilo-gateway)');
    expect(aggregate.message).toContain('Error');
    expect(aggregate.message).not.toContain(canary);
    expect(JSON.stringify(aggregate.errors)).not.toContain(canary);
    for (const entry of aggregate.errors) {
      expect(entry).toBeInstanceOf(Error);
      expect('cause' in (entry as Error)).toBe(false);
      expect((entry as Error).message).not.toContain(canary);
    }
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(false);
  });

  it('does not leak an upstream Analytics Engine error body into evaluation errors', async () => {
    const canary = 'CANARY_AE_RESPONSE_MARKER_7b2c';
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number; fail?: () => boolean; failBody?: string } = {
      mode: 'above',
      backlog: 0,
      fail: () => true,
      failBody: canary,
    };
    const { fetchFn } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    const failure = await evaluateAlerts(makeEnv(kv)).then(
      () => expect.fail('expected a failure'),
      (caught: unknown) => caught
    );
    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.message).toContain('error_rate window (30m)');
    expect(aggregate.message).toContain('Error');
    expect(aggregate.message).not.toContain(canary);
    expect(JSON.stringify(aggregate.errors)).not.toContain(canary);
    for (const entry of aggregate.errors) {
      expect(entry).toBeInstanceOf(Error);
      expect('cause' in (entry as Error)).toBe(false);
      expect((entry as Error).message).not.toContain(canary);
    }
  });

  it('seeds an open legacy episode on the first clear, resets on an early recross, and pages only after three clears', async () => {
    const kv = makeKv();
    const markerKey = 'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway';
    kv.store.set(markerKey, new Date().toISOString());
    const state: { mode: SampleMode; backlog: number } = { mode: 'below', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));
    const pageBodies = () =>
      slackMessages
        .filter(message => message.webhook === PAGE_WEBHOOK)
        .map(message => JSON.stringify(message.body));
    await evaluateAlerts(env);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 1 })
    );
    expect(pageBodies()).toHaveLength(0);

    // A recross before three clears resets the streak without paging.
    state.mode = 'above';
    await evaluateAlerts(env);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 0 })
    );
    expect(pageBodies()).toHaveLength(0);

    // Three clears close the episode; the legacy page marker is still there.
    state.mode = 'below';
    for (let check = 0; check < 3; check += 1) await evaluateAlerts(env);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: false, consecutiveBelowCount: 0 })
    );
    expect(kv.store.has(markerKey)).toBe(true);

    state.mode = 'above';
    await evaluateAlerts(env);
    expect(pageBodies()).toHaveLength(1);
    expect(pageBodies()[0]).toContain('LLM Error Rate SLO Breach');
    expect(kv.store.has(markerKey)).toBe(true);
  });

  it('evaluates all TTFB threshold groups in one long and at most one short query per window', async () => {
    const kv = makeKv();
    const slowModel: TtfbAlertingConfig = { ...ttfbConfig, model: 'gpt-4', ttfbThresholdMs: 2000 };
    const fastModel: TtfbAlertingConfig = { ...ttfbConfig, model: 'gpt-4o', ttfbThresholdMs: 1000 };
    const { fetchFn, sqlCalls } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql => {
        if (!sql.includes('double1 >')) return [];
        return ['gpt-4', 'gpt-4o'].map(model => ({
          provider: 'openai',
          model,
          client_name: 'kilo-gateway',
          weighted_slow: 9_000,
          weighted_total: 10_000,
        }));
      },
    });
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([], [slowModel, fastModel]));

    await evaluateAlerts(env);

    const ttfbSql = sqlCalls.filter(sql => sql.includes('double1 >'));
    // Two page windows plus one ticket window, each with one combined long
    // query and one combined short query.
    expect(ttfbSql).toHaveLength(6);
    for (const sql of ttfbSql) {
      expect(sql).toContain("blob2 = 'gpt-4' AND double1 > 2000");
      expect(sql).toContain("blob2 = 'gpt-4o' AND double1 > 1000");
      expect(sql).toContain("AND blob2 IN ('gpt-4', 'gpt-4o')");
    }
  });

  it('allows a qualifying ticket after an explicitly failed page when the cooldown permits', async () => {
    const kv = makeKv();
    const state: {
      mode: SampleMode;
      backlog: number;
      rows: (sql: string) => unknown[];
      failSlack?: (body: string) => boolean;
    } = {
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? [
              {
                provider: 'openai',
                model: 'gpt-4',
                client_name: 'kilo-gateway',
                weighted_errors: 1_000,
                weighted_total: 10_000,
              },
            ]
          : [],
      failSlack: body => body.includes('PAGE') && body.includes('gpt-4'),
    };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate page episode/);
    const tickets = slackMessages.filter(message => message.webhook === TICKET_WEBHOOK);
    expect(tickets).toHaveLength(1);
    expect(JSON.stringify(tickets[0].body)).toContain('TICKET');
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(0);

    state.failSlack = undefined;
    await evaluateAlerts(env);
    const pages = slackMessages.filter(message => message.webhook === PAGE_WEBHOOK);
    expect(pages).toHaveLength(1);
    expect(slackMessages.filter(message => message.webhook === TICKET_WEBHOOK)).toHaveLength(1);
  });

  it('does not hold tickets forever when the page short window has no evidence', async () => {
    const kv = makeKv();
    const state: {
      mode: SampleMode;
      backlog: number;
      fail?: (sql: string) => boolean;
      rows?: (sql: string) => unknown[];
    } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await evaluateAlerts(env);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);
    kv.store.delete('o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway');

    state.mode = 'empty';
    state.fail = sql => /INTERVAL '[13]' MINUTE/.test(sql);
    state.rows = sql =>
      sql.includes("blob4 = '1'")
        ? [
            {
              provider: 'openai',
              model: 'gpt-4',
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            },
          ]
        : [];
    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate short window/);

    const tickets = slackMessages.filter(message => message.webhook === TICKET_WEBHOOK);
    expect(tickets).toHaveLength(1);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(true);
  });

  it('keeps an active episode count when the numerator is invalid', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await evaluateAlerts(env);
    state.mode = 'below';
    await evaluateAlerts(env);
    await evaluateAlerts(env);
    expect(JSON.parse(kv.store.get(ERROR_EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 2,
    });

    state.mode = 'invalid-numerator';
    await evaluateAlerts(env);
    expect(JSON.parse(kv.store.get(ERROR_EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 2,
    });
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(1);
  });

  it('pages and re-arms with weighted counts encoded as decimal strings', async () => {
    const kv = makeKv();
    let signal: 'breach' | 'invalid' | 'clear' = 'breach';
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: () => [
        {
          provider: 'openai',
          model: 'gpt-4',
          client_name: 'kilo-gateway',
          weighted_errors: signal === 'breach' ? '1000' : signal === 'clear' ? '0' : ' ',
          weighted_slow: signal === 'breach' ? '9000' : signal === 'clear' ? '0' : ' ',
          weighted_total: '10000',
        },
      ],
    });
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv);

    await evaluateAlerts(env);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(2);

    signal = 'clear';
    await evaluateAlerts(env);
    await evaluateAlerts(env);
    signal = 'invalid';
    await evaluateAlerts(env);
    for (const key of [ERROR_EPISODE_KEY, TTFB_EPISODE_KEY]) {
      expect(kv.store.get(key)).toBe(JSON.stringify({ active: true, consecutiveBelowCount: 2 }));
    }

    signal = 'clear';
    await evaluateAlerts(env);
    signal = 'breach';
    await evaluateAlerts(env);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(4);
  });

  it('reads one episode key once per tick while the dimension keeps breaching', async () => {
    const kv = makeKv();
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await evaluateAlerts(env);
    expect(kv.gets.get(ERROR_EPISODE_KEY)).toBe(1);

    await evaluateAlerts(env);
    expect(kv.gets.get(ERROR_EPISODE_KEY)).toBe(2);
  });

  it('batches page-crossing episode reads across dimensions and concurrent windows', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const kv = makeKv();
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])));

    const episodeKeys = models.map(
      model => `o11y:episode:page:error_rate:openai:${model}:kilo-gateway`
    );
    const episodeBulk = kv.bulkGetCalls.filter(keys =>
      keys.every(key => key.startsWith('o11y:episode:page:error_rate:'))
    );
    expect(episodeBulk).toEqual([episodeKeys]);
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:episode:page:error_rate:'))
    ).toHaveLength(0);
    for (const key of episodeKeys) expect(kv.gets.get(key)).toBe(1);

    const markerKeys = models.map(
      model => `o11y:alert:page:error_rate:openai:${model}:kilo-gateway`
    );
    const markerBulk = kv.bulkGetCalls.filter(keys =>
      keys.every(key => key.startsWith('o11y:alert:page:error_rate:'))
    );
    expect(markerBulk.length).toBeGreaterThanOrEqual(1);
    for (const keys of markerBulk) {
      expect(keys.slice().sort()).toEqual(markerKeys.slice().sort());
    }
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:alert:page:error_rate:'))
    ).toHaveLength(0);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(
      models.length
    );
  });

  it('does not consult legacy page markers for present active or explicit closed episodes', async () => {
    const models = ['m0', 'm1'];
    const kv = makeKv();
    kv.store.set(
      'o11y:episode:page:error_rate:openai:m0:kilo-gateway',
      JSON.stringify({ active: true, consecutiveBelowCount: 0 })
    );
    kv.store.set(
      'o11y:episode:page:error_rate:openai:m1:kilo-gateway',
      JSON.stringify({ active: false, consecutiveBelowCount: 0 })
    );
    for (const model of models) {
      kv.store.set(
        `o11y:alert:page:error_rate:openai:${model}:kilo-gateway`,
        new Date().toISOString()
      );
    }
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])));

    expect(
      kv.bulkGetCalls.filter(keys =>
        keys.some(key => key.startsWith('o11y:alert:page:error_rate:'))
      )
    ).toHaveLength(0);
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:alert:page:error_rate:'))
    ).toHaveLength(0);
    const pages = slackMessages
      .filter(message => message.webhook === PAGE_WEBHOOK)
      .map(message => JSON.stringify(message.body));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('m1');
    expect(kv.store.get('o11y:episode:page:error_rate:openai:m0:kilo-gateway')).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 0 })
    );
  });

  it('bounds page-crossing marker prefetch chunks to the KV multi-get limit', async () => {
    const models = Array.from({ length: 101 }, (_, index) => `m${index}`);
    const kv = makeKv();
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])));

    const markerBulk = kv.bulkGetCalls.filter(
      keys => keys.length > 0 && keys.every(key => key.startsWith('o11y:alert:page:error_rate:'))
    );
    expect(markerBulk.every(keys => keys.length <= 100)).toBe(true);
    expect(markerBulk.some(keys => keys.length === 100)).toBe(true);
    expect(markerBulk.some(keys => keys.length === 1)).toBe(true);
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:alert:page:error_rate:'))
    ).toHaveLength(0);
  });

  it('isolates page-crossing marker batch read failures with the suppression fallback', async () => {
    const models = ['m0', 'm1'];
    const kv = makeKv();
    kv.store.set('o11y:alert:page:error_rate:openai:m0:kilo-gateway', new Date().toISOString());
    const typed = kv as unknown as {
      get: (key: string | string[]) => Promise<string | null | Map<string, string | null>>;
    };
    const baseGet = typed.get;
    typed.get = async keyOrKeys => {
      if (
        Array.isArray(keyOrKeys) &&
        keyOrKeys.some(key => key.startsWith('o11y:alert:page:error_rate:'))
      ) {
        throw new Error('kv marker bulk get failed');
      }
      return baseGet(keyOrKeys);
    };
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));

    const failure = await evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, []))).catch(
      (caught: unknown) => caught
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toContain(
      'error_rate page crossing marker batch read'
    );

    expect(kv.singleGetKeys.filter(key => key.startsWith('o11y:alert:page:error_rate:'))).toContain(
      'o11y:alert:page:error_rate:openai:m0:kilo-gateway'
    );
    const pages = slackMessages
      .filter(message => message.webhook === PAGE_WEBHOOK)
      .map(message => JSON.stringify(message.body));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('m1');
    expect(kv.store.get('o11y:episode:page:error_rate:openai:m0:kilo-gateway')).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 0 })
    );
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(1);
  });

  it('bounds page-crossing episode prefetch chunks to the KV multi-get limit', async () => {
    const models = Array.from({ length: 101 }, (_, index) => `m${index}`);
    const kv = makeKv();
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])));

    const episodeBulk = kv.bulkGetCalls.filter(
      keys => keys.length > 0 && keys.every(key => key.startsWith('o11y:episode:page:error_rate:'))
    );
    expect(episodeBulk.map(keys => keys.length)).toEqual([100, 1]);
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:episode:page:error_rate:'))
    ).toHaveLength(0);
  });

  it('does not deadlock when a sibling page window awaits episode reads across more than six KV chunks', async () => {
    const models = Array.from({ length: 706 }, (_, index) => `m${index}`);
    const lastModels = models.slice(700).reverse();
    const aboveRow = (model: string) => ({
      provider: 'openai',
      model,
      client_name: 'kilo-gateway',
      weighted_errors: 1_000,
      weighted_total: 10_000,
    });
    const kv = makeKv();
    const typed = kv as unknown as {
      get: (key: string | string[]) => Promise<string | null | Map<string, string | null>>;
    };
    const baseGet = typed.get;
    const bulkGates = Array.from({ length: 7 }, () => createDeferred());
    const startedBulkCalls = new Set<number>();
    const startedWaiters: Array<() => void> = [];
    let episodeBulkIndex = 0;
    typed.get = async keyOrKeys => {
      if (
        Array.isArray(keyOrKeys) &&
        keyOrKeys.length > 0 &&
        keyOrKeys.every(key => key.startsWith('o11y:episode:page:error_rate:'))
      ) {
        const index = episodeBulkIndex++;
        if (index < bulkGates.length) {
          startedBulkCalls.add(index);
          for (const waiter of startedWaiters.splice(0)) waiter();
          await bulkGates[index].promise;
        }
      }
      return baseGet(keyOrKeys);
    };
    const waitForBulkCall = async (index: number): Promise<void> => {
      while (!startedBulkCalls.has(index)) {
        await new Promise<void>(resolve => startedWaiters.push(resolve));
      }
    };
    const long30Gate = createDeferred();
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql => {
        if (!sql.includes("blob4 = '1'")) return [];
        if (sql.includes("INTERVAL '30' MINUTE") || sql.includes("INTERVAL '3' MINUTE")) {
          return lastModels.map(aboveRow);
        }
        return models.map(aboveRow);
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = fetchUrl(input);
        if (url.endsWith('/analytics_engine/sql')) {
          const sql = requestBody(init);
          if (sql.includes("blob4 = '1'") && sql.includes("INTERVAL '30' MINUTE")) {
            await long30Gate.promise;
          }
        }
        return fetchFn(input, init);
      })
    );
    const configs = models.map(model => ({ ...errorConfig, model }));
    const evaluation = evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])));
    const evaluationOutcome = evaluation.then(
      () => 'resolved',
      err => `rejected: ${err instanceof Error ? err.message : String(err)}`
    );

    try {
      // Hold the 30m window's query so the 5m window reserves every episode
      // key and starts its first chunks first.
      await waitForBulkCall(4);
      long30Gate.resolve();
      await waitForBulkCall(5);
      bulkGates[0].resolve();
      await waitForBulkCall(6);
      // Let the 30m window finish its queries and reach its observation phase.
      await new Promise(resolve => setTimeout(resolve, 10));
      for (const gate of bulkGates.slice(1)) gate.resolve();

      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        evaluationOutcome,
        new Promise<string>(resolve => {
          timer = setTimeout(() => resolve('timeout'), 3_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      expect(outcome).toBe('resolved');
    } finally {
      long30Gate.resolve();
      for (const gate of bulkGates) gate.resolve();
    }
  });

  it('falls back to single-key episode reads when a page-crossing bulk read fails', async () => {
    const models = ['m0', 'm1'];
    const kv = makeKv();
    const typed = kv as unknown as {
      get: (key: string | string[]) => Promise<string | null | Map<string, string | null>>;
    };
    const baseGet = typed.get;
    let failedBulk = false;
    typed.get = async keyOrKeys => {
      if (
        !failedBulk &&
        Array.isArray(keyOrKeys) &&
        keyOrKeys.some(key => key.startsWith('o11y:episode:page:error_rate:'))
      ) {
        failedBulk = true;
        throw new Error('kv bulk get failed');
      }
      return baseGet(keyOrKeys);
    };
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));

    await expect(evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])))).rejects.toThrow(
      /error_rate page episode batch read/
    );

    const episodeKeys = models.map(
      model => `o11y:episode:page:error_rate:openai:${model}:kilo-gateway`
    );
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:episode:page:error_rate:')).sort()
    ).toEqual(episodeKeys.sort());
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(2);
    for (const key of episodeKeys) {
      expect(kv.store.get(key)).toBe(JSON.stringify({ active: true, consecutiveBelowCount: 0 }));
    }
  });

  it('delivers TTFB tickets for every model from one combined threshold query', async () => {
    const kv = makeKv();
    const slowModel: TtfbAlertingConfig = { ...ttfbConfig, model: 'gpt-4', ttfbThresholdMs: 2000 };
    const fastModel: TtfbAlertingConfig = { ...ttfbConfig, model: 'gpt-4o', ttfbThresholdMs: 1000 };
    const above = (model: string) => ({
      provider: 'openai',
      model,
      client_name: 'kilo-gateway',
      weighted_slow: 9_000,
      weighted_total: 10_000,
    });
    const below = (model: string) => ({ ...above(model), weighted_slow: 0 });
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql => {
        if (!sql.includes('double1 >')) return [];
        if (/INTERVAL '[13]' MINUTE/.test(sql)) {
          return ['gpt-4', 'gpt-4o'].map(below);
        }
        return ['gpt-4', 'gpt-4o'].map(above);
      },
    });
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([], [slowModel, fastModel]));

    await evaluateAlerts(env);

    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(0);
    const ticketBodies = slackMessages
      .filter(message => message.webhook === TICKET_WEBHOOK)
      .map(message => JSON.stringify(message.body));
    expect(ticketBodies).toHaveLength(2);
    expect(ticketBodies.some(body => body.includes('Model:\\ngpt-4"'))).toBe(true);
    expect(ticketBodies.some(body => body.includes('Model:\\ngpt-4o"'))).toBe(true);
  });

  it('does not repeat an already-active page as a ticket when its recovery reset write fails', async () => {
    const kv = makeKv();
    kv.store.set(ERROR_EPISODE_KEY, JSON.stringify({ active: true, consecutiveBelowCount: 1 }));
    kv.failPuts.add(ERROR_EPISODE_KEY);
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate page episode/);

    expect(slackMessages).toHaveLength(0);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 1 })
    );
  });

  it('records a delivered page before storage writes, so a failed write does not repeat it as a ticket', async () => {
    const kv = makeKv();
    kv.failPuts.add(ERROR_EPISODE_KEY);
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate page episode/);

    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(1);
    expect(slackMessages.filter(message => message.webhook === TICKET_WEBHOOK)).toHaveLength(0);
    expect(kv.store.has(ERROR_EPISODE_KEY)).toBe(false);

    kv.failPuts.clear();
    await evaluateAlerts(env);
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(2);
  });

  it('runs per-dimension page KV and Slack I/O concurrently within the bound and isolates failures', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const failingModel = 'm3';
    const kv = makeKv();
    const { getPeak } = trackKvIo(kv);
    const slackTracker = makeConcurrencyTracker();
    const aboveRows = (sql: string) =>
      sql.includes("blob4 = '1'")
        ? models.map(model => ({
            provider: 'openai',
            model,
            client_name: 'kilo-gateway',
            weighted_errors: 1_000,
            weighted_total: 10_000,
          }))
        : [];
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: aboveRows,
      failSlack: body => body.includes('PAGE') && body.includes(failingModel),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://hooks.slack.com/')) {
          return slackTracker.track(() => fetchFn(input, init));
        }
        return fetchFn(input, init);
      })
    );
    const configs = models.map(model => ({ ...errorConfig, model }));
    const env = makeEnv(kv, makeConfigNamespace(configs, []));

    await expect(evaluateAlerts(env)).rejects.toThrow(
      /error_rate page episode \(openai\/m3\/kilo-gateway\)/
    );

    expect(getPeak()).toBeGreaterThan(1);
    expect(getPeak()).toBeLessThanOrEqual(6);
    expect(slackTracker.peak).toBeGreaterThan(1);
    expect(slackTracker.peak).toBeLessThanOrEqual(6);
    for (const model of models) {
      const key = `o11y:episode:page:error_rate:openai:${model}:kilo-gateway`;
      expect(kv.store.has(key), model).toBe(model !== failingModel);
    }
    expect(
      slackMessages
        .filter(message => message.webhook === PAGE_WEBHOOK)
        .map(message => JSON.stringify(message.body))
    ).toHaveLength(models.length - 1);
  });

  it('runs per-dimension ticket KV and Slack I/O concurrently within the bound', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const kv = makeKv();
    const { getPeak, putPeak } = trackKvIo(kv);
    const slackTracker = makeConcurrencyTracker();
    const aboveRows = models.map(model => ({
      provider: 'openai',
      model,
      client_name: 'kilo-gateway',
      weighted_errors: 1_000,
      weighted_total: 10_000,
    }));
    let ticketLongSeen = false;
    const { fetchFn, slackMessages } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql => {
        if (!sql.includes("blob4 = '1'")) return [];
        if (sql.includes("INTERVAL '360' MINUTE")) {
          ticketLongSeen = true;
          return aboveRows;
        }
        if (sql.includes("INTERVAL '30' MINUTE")) return ticketLongSeen ? aboveRows : [];
        return [];
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith('https://hooks.slack.com/')) {
          return slackTracker.track(() => fetchFn(input, init));
        }
        return fetchFn(input, init);
      })
    );
    const configs = models.map(model => ({ ...errorConfig, model }));
    const env = makeEnv(kv, makeConfigNamespace(configs, []));

    await evaluateAlerts(env);

    expect(getPeak()).toBeGreaterThan(1);
    expect(getPeak()).toBeLessThanOrEqual(6);
    expect(putPeak()).toBeGreaterThan(1);
    expect(putPeak()).toBeLessThanOrEqual(6);
    expect(slackTracker.peak).toBeGreaterThan(1);
    expect(slackTracker.peak).toBeLessThanOrEqual(6);
    expect(slackMessages.filter(message => message.webhook === TICKET_WEBHOOK)).toHaveLength(
      models.length
    );
  });

  it('batches recovery KV reads and bounds concurrent writes within the shared I/O limit', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const kv = makeKv();
    const { getPeak, putPeak } = trackKvIo(kv);
    for (const model of models) {
      kv.store.set(
        `o11y:episode:page:error_rate:openai:${model}:kilo-gateway`,
        JSON.stringify({ active: true, consecutiveBelowCount: 0 })
      );
    }
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 0,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));
    const env = makeEnv(kv, makeConfigNamespace(configs, []));

    await evaluateAlerts(env);

    expect(getPeak()).toBeLessThanOrEqual(6);
    expect(putPeak()).toBe(6);
    expect(
      kv.bulkGetCalls.filter(
        keys =>
          keys.length === models.length &&
          keys.every(key => key.startsWith('o11y:episode:page:error_rate:'))
      )
    ).toHaveLength(1);
    expect(
      kv.singleGetKeys.filter(key => key.startsWith('o11y:episode:page:error_rate:'))
    ).toHaveLength(0);
    for (const model of models) {
      expect(kv.store.get(`o11y:episode:page:error_rate:openai:${model}:kilo-gateway`)).toBe(
        JSON.stringify({ active: true, consecutiveBelowCount: 1 })
      );
    }
  });

  it('batches page-recovery episode and legacy marker reads without reading closed episodes as absent', async () => {
    const models = ['m0', 'm1', 'm2'];
    const kv = makeKv();
    kv.store.set(
      'o11y:episode:page:error_rate:openai:m0:kilo-gateway',
      JSON.stringify({ active: false, consecutiveBelowCount: 0 })
    );
    for (const model of models) {
      kv.store.set(
        `o11y:alert:page:error_rate:openai:${model}:kilo-gateway`,
        new Date().toISOString()
      );
    }
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 0,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal('fetch', fetchFn);
    const configs = models.map(model => ({ ...errorConfig, model }));
    const env = makeEnv(kv, makeConfigNamespace(configs, []));

    await evaluateAlerts(env);

    const episodeBulk = kv.bulkGetCalls.filter(keys =>
      keys.every(key => key.startsWith('o11y:episode:page:error_rate:'))
    );
    expect(episodeBulk).toHaveLength(1);
    expect(episodeBulk[0]).toHaveLength(3);

    const markerBulk = kv.bulkGetCalls.filter(keys =>
      keys.every(key => key.startsWith('o11y:alert:page:error_rate:'))
    );
    expect(markerBulk).toHaveLength(1);
    expect(markerBulk[0].sort()).toEqual([
      'o11y:alert:page:error_rate:openai:m1:kilo-gateway',
      'o11y:alert:page:error_rate:openai:m2:kilo-gateway',
    ]);
    expect(
      kv.singleGetKeys.filter(
        key =>
          key.startsWith('o11y:episode:page:error_rate:') ||
          key.startsWith('o11y:alert:page:error_rate:')
      )
    ).toHaveLength(0);
    expect(kv.store.get('o11y:episode:page:error_rate:openai:m0:kilo-gateway')).toBe(
      JSON.stringify({ active: false, consecutiveBelowCount: 0 })
    );
    for (const model of ['m1', 'm2']) {
      expect(kv.store.get(`o11y:episode:page:error_rate:openai:${model}:kilo-gateway`)).toBe(
        JSON.stringify({ active: true, consecutiveBelowCount: 1 })
      );
    }
  });

  it('loads error-rate and TTFB configs concurrently', async () => {
    const kv = makeKv();
    const bothStarted = createDeferred();
    const started = new Set<string>();
    let timedOut = false;
    const configNamespace = {
      idFromName: () => 'global' as unknown as DurableObjectId,
      get: () => ({
        list: async () => {
          started.add('error_rate');
          if (started.size === 2) bothStarted.resolve();
          if (!timedOut && !(await settlesWithin(bothStarted.promise, CONCURRENCY_BARRIER_MS)))
            timedOut = true;
          return [errorConfig];
        },
        listTtfb: async () => {
          started.add('ttfb');
          if (started.size === 2) bothStarted.resolve();
          if (!timedOut && !(await settlesWithin(bothStarted.promise, CONCURRENCY_BARRIER_MS)))
            timedOut = true;
          return [ttfbConfig];
        },
      }),
    } as unknown as Env['ALERT_CONFIG_DO'];
    const { fetchFn } = makeFetch({ mode: 'below', backlog: 0 });
    vi.stubGlobal('fetch', fetchFn);

    await evaluateAlerts(makeEnv(kv, configNamespace));

    expect(timedOut).toBe(false);
    expect(started.size).toBe(2);
  });

  it('evaluates error-rate and TTFB page windows concurrently', async () => {
    const kv = makeKv();
    const allStarted = createDeferred();
    const signatures = new Set<string>();
    let timedOut = false;
    const { fetchFn } = makeFetch({ mode: 'below', backlog: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = fetchUrl(input);
        if (url.endsWith('/analytics_engine/sql')) {
          const sql = requestBody(init);
          const interval = /INTERVAL '(\d+)' MINUTE/.exec(sql)?.[1];
          if (interval === '5' || interval === '30') {
            const signature = `${sql.includes('double1 >') ? 'ttfb' : 'error'}:${interval}`;
            if (!signatures.has(signature)) {
              signatures.add(signature);
              if (signatures.size === 4) allStarted.resolve();
              if (!timedOut && !(await settlesWithin(allStarted.promise, CONCURRENCY_BARRIER_MS)))
                timedOut = true;
            }
          }
        }
        return fetchFn(input, init);
      })
    );

    await evaluateAlerts(makeEnv(kv));

    expect(timedOut).toBe(false);
    expect([...signatures].sort()).toEqual(['error:30', 'error:5', 'ttfb:30', 'ttfb:5']);
  });

  it('runs the five infrastructure evaluators concurrently', async () => {
    const kv = makeKv();
    const allStarted = createDeferred();
    const categories = new Set<string>();
    let timedOut = false;
    const { fetchFn } = makeFetch({ mode: 'below', backlog: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = fetchUrl(input);
        let category: string | undefined;
        if (url.includes('/containers/')) category = 'containers';
        else if (url.includes(`/queues/${USAGE_QUEUE_ID}/metrics`)) category = 'usage';
        else if (url.includes(`/queues/${DEAD_LETTER_ID}/metrics`)) category = 'dlq';
        else if (url.includes(`/queues/${ENKRYPT_DEAD_LETTER_ID}/metrics`)) category = 'enkrypt';
        else if (url.includes(`/queues/${SESSION_QUEUE_ID}/metrics`)) category = 'session';
        if (category && !categories.has(category)) {
          categories.add(category);
          if (categories.size === 5) allStarted.resolve();
          if (!timedOut && !(await settlesWithin(allStarted.promise, CONCURRENCY_BARRIER_MS)))
            timedOut = true;
        }
        return fetchFn(input, init);
      })
    );

    await evaluateAlerts(makeEnv(kv));

    expect(timedOut).toBe(false);
    expect(categories.size).toBe(5);
  });

  it('bounds concurrent Analytics Engine queries to the shared I/O limit', async () => {
    const kv = makeKv();
    let active = 0;
    let peak = 0;
    const { fetchFn } = makeFetch({ mode: 'empty', backlog: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = fetchUrl(input);
        if (!url.endsWith('/analytics_engine/sql')) return fetchFn(input, init);
        active += 1;
        peak = Math.max(peak, active);
        try {
          await new Promise(resolve => setTimeout(resolve, 50));
          return await fetchFn(input, init);
        } finally {
          active -= 1;
        }
      })
    );
    const ttfbConfigs = Array.from({ length: 8 }, (_, index) => ({
      ...ttfbConfig,
      model: `m${index}`,
      ttfbThresholdMs: 1_000 + index,
    }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace([], ttfbConfigs)));

    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
  });

  it('keeps page queries and Slack delivery within the shared I/O limit', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const kv = makeKv();
    let active = 0;
    let peak = 0;
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql =>
        sql.includes("blob4 = '1'")
          ? models.map(model => ({
              provider: 'openai',
              model,
              client_name: 'kilo-gateway',
              weighted_errors: 1_000,
              weighted_total: 10_000,
            }))
          : [],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = fetchUrl(input);
        if (!url.endsWith('/analytics_engine/sql') && !url.startsWith('https://hooks.slack.com/'))
          return fetchFn(input, init);
        active += 1;
        peak = Math.max(peak, active);
        try {
          await new Promise(resolve => setTimeout(resolve, 20));
          return await fetchFn(input, init);
        } finally {
          active -= 1;
        }
      })
    );
    const configs = models.map(model => ({ ...errorConfig, model }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace(configs, [])));

    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
  });

  it('evaluates error-rate and TTFB ticket windows concurrently', async () => {
    const kv = makeKv();
    const bothStarted = createDeferred();
    const kinds = new Set<string>();
    let timedOut = false;
    const { fetchFn } = makeFetch({ mode: 'below', backlog: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = fetchUrl(input);
        if (url.endsWith('/analytics_engine/sql')) {
          const sql = requestBody(init);
          if (sql.includes("INTERVAL '360' MINUTE")) {
            const kind = sql.includes('double1 >') ? 'ttfb' : 'error';
            if (!kinds.has(kind)) {
              kinds.add(kind);
              if (kinds.size === 2) bothStarted.resolve();
              if (!timedOut && !(await settlesWithin(bothStarted.promise, CONCURRENCY_BARRIER_MS)))
                timedOut = true;
            }
          }
        }
        return fetchFn(input, init);
      })
    );

    await evaluateAlerts(makeEnv(kv));

    expect(timedOut).toBe(false);
    expect([...kinds].sort()).toEqual(['error', 'ttfb']);
  });

  it('runs error-rate and TTFB recovery scans concurrently under the shared I/O bound', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const kv = makeKv();
    const getTracker = makeConcurrencyTracker();
    const putTracker = makeConcurrencyTracker();
    const typed = kv as unknown as {
      get: (key: string | string[]) => Promise<string | null | Map<string, string | null>>;
      put: (key: string, value: string, options?: unknown) => Promise<void>;
    };
    const baseGet = typed.get;
    const basePut = typed.put;
    const bothStarted = createDeferred();
    const kinds = new Set<string>();
    let timedOut = false;
    typed.get = async (keyOrKeys: string | string[]) => {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      for (const key of keys) {
        const kind = /o11y:episode:page:(error_rate|ttfb):/.exec(key)?.[1];
        if (kind && !kinds.has(kind)) {
          kinds.add(kind);
          if (kinds.size === 2) bothStarted.resolve();
          if (!timedOut && !(await settlesWithin(bothStarted.promise, CONCURRENCY_BARRIER_MS)))
            timedOut = true;
        }
      }
      return getTracker.track(() => baseGet(keyOrKeys));
    };
    typed.put = (key: string, value: string, options?: unknown) =>
      putTracker.track(() => basePut(key, value, options));

    for (const model of models) {
      kv.store.set(
        `o11y:episode:page:error_rate:openai:${model}:kilo-gateway`,
        JSON.stringify({ active: true, consecutiveBelowCount: 0 })
      );
      kv.store.set(
        `o11y:episode:page:ttfb:openai:${model}:kilo-gateway`,
        JSON.stringify({ active: true, consecutiveBelowCount: 0 })
      );
    }
    const { fetchFn } = makeFetch({
      mode: 'empty',
      backlog: 0,
      rows: sql => {
        if (sql.includes('double1 >')) {
          return models.map(model => ({
            provider: 'openai',
            model,
            client_name: 'kilo-gateway',
            weighted_slow: 0,
            weighted_total: 10_000,
          }));
        }
        if (sql.includes("blob4 = '1'")) {
          return models.map(model => ({
            provider: 'openai',
            model,
            client_name: 'kilo-gateway',
            weighted_errors: 0,
            weighted_total: 10_000,
          }));
        }
        return [];
      },
    });
    vi.stubGlobal('fetch', fetchFn);
    const errorConfigs = models.map(model => ({ ...errorConfig, model }));
    const ttfbConfigs = models.map(model => ({ ...ttfbConfig, model }));

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace(errorConfigs, ttfbConfigs)));

    expect(timedOut).toBe(false);
    expect(getTracker.peak).toBeGreaterThanOrEqual(2);
    expect(getTracker.peak).toBeLessThanOrEqual(6);
    expect(putTracker.peak).toBe(6);
    for (const model of models) {
      for (const alertType of ['error_rate', 'ttfb']) {
        expect(kv.store.get(`o11y:episode:page:${alertType}:openai:${model}:kilo-gateway`)).toBe(
          JSON.stringify({ active: true, consecutiveBelowCount: 1 })
        );
      }
    }
  });

  it('retries a failed episode recovery-count reset from the sibling page window', async () => {
    const kv = makeKv();
    kv.store.set(ERROR_EPISODE_KEY, JSON.stringify({ active: true, consecutiveBelowCount: 1 }));
    const typed = kv as unknown as { put: (key: string, value: string) => Promise<void> };
    const basePut = typed.put;
    let resetPuts = 0;
    typed.put = async (key: string, value: string) => {
      if (key === ERROR_EPISODE_KEY) {
        resetPuts += 1;
        if (resetPuts === 1) throw new Error('transient reset failure');
      }
      return basePut(key, value);
    };
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);
    const env = makeEnv(kv, makeConfigNamespace([errorConfig], []));

    await expect(evaluateAlerts(env)).rejects.toThrow(/error_rate page episode/);

    expect(resetPuts).toBeGreaterThanOrEqual(2);
    expect(kv.store.get(ERROR_EPISODE_KEY)).toBe(
      JSON.stringify({ active: true, consecutiveBelowCount: 0 })
    );
    expect(slackMessages.filter(message => message.webhook === PAGE_WEBHOOK)).toHaveLength(0);
  });

  it('pages a dimension once when concurrent page windows observe the same breach', async () => {
    const kv = makeKv();
    const typed = kv as unknown as { get: (key: string) => Promise<string | null> };
    const baseGet = typed.get;
    typed.get = async (key: string) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return baseGet(key);
    };
    const state: { mode: SampleMode; backlog: number } = { mode: 'above', backlog: 0 };
    const { fetchFn, slackMessages } = makeFetch(state);
    vi.stubGlobal('fetch', fetchFn);

    await evaluateAlerts(makeEnv(kv, makeConfigNamespace([errorConfig], [])));

    const errorPages = slackMessages.filter(
      message =>
        message.webhook === PAGE_WEBHOOK &&
        JSON.stringify(message.body).includes('LLM Error Rate SLO Breach')
    );
    expect(errorPages).toHaveLength(1);
    expect(kv.gets.get(ERROR_EPISODE_KEY)).toBe(1);
  });
});
