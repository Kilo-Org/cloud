import { afterEach, describe, expect, it, vi } from 'vitest';
import { MONITORED_QUEUE_NAME } from '../src/alerting/queue-backlog';
import { evaluateAlerts } from '../src/alerting/evaluate';
import { NATIVE_CONTAINER_APP } from '../src/alerting/container-allocations';
import {
  DEAD_LETTER_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAMES,
  ENKRYPT_DEAD_LETTER_QUEUE_NAME,
} from '../src/alerting/dead-letter-queue';
import { stsBundle } from './sts-bundle-fixture';

const USAGE_ID = 'a'.repeat(32);
const USAGE_NAME = 'usage-ingest-processing-eu';
const SESSION_ID = 'b'.repeat(32);

const DLQ_ID = 'd'.repeat(32);
const ENKRYPT_DLQ_ID = 'e'.repeat(32);
const DLQ_IDS = new Map(
  DEAD_LETTER_QUEUE_NAMES.map((name, index) => [
    name,
    name === DEAD_LETTER_QUEUE_NAME
      ? DLQ_ID
      : name === ENKRYPT_DEAD_LETTER_QUEUE_NAME
        ? ENKRYPT_DLQ_ID
        : (index + 1).toString(16).padStart(32, '0'),
  ])
);

function deadLetterQueueResponse(
  url: string,
  backlogs: Record<string, number> = {},
  unavailable: ReadonlySet<string> = new Set()
): Response | undefined {
  if (url.includes('/queues?per_page=100&page=1')) {
    return Response.json({
      success: true,
      result: [
        { queue_name: USAGE_NAME, queue_id: USAGE_ID },
        { queue_name: MONITORED_QUEUE_NAME, queue_id: SESSION_ID },
        ...[...DLQ_IDS.entries()]
          .filter(([queueName]) => !unavailable.has(queueName))
          .map(([queue_name, queue_id]) => ({ queue_name, queue_id })),
      ],
      result_info: { total_pages: 1 },
    });
  }
  if (url.includes(`/queues/${USAGE_ID}/metrics`)) {
    return Response.json({
      success: true,
      result: { backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 0 },
    });
  }
  const metricsMatch = /\/queues\/([a-f0-9]{32})\/metrics$/.exec(url);
  if (!metricsMatch) return undefined;
  const queueName = DEAD_LETTER_QUEUE_NAMES.find(name => DLQ_IDS.get(name) === metricsMatch[1]);
  if (!queueName) return undefined;
  return Response.json({
    success: true,
    result: {
      backlog_count: backlogs[queueName] ?? 0,
      backlog_bytes: 0,
      oldest_message_timestamp_ms: 0,
    },
  });
}

function makeKv() {
  const store = new Map<string, string>();
  return {
    get: async (keyOrKeys: string | string[]) => {
      if (Array.isArray(keyOrKeys)) {
        const result = new Map<string, string | null>();
        for (const key of keyOrKeys) result.set(key, store.get(key) ?? null);
        return result;
      }
      return store.get(keyOrKeys) ?? null;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    store,
  } as unknown as KVNamespace & { store: Map<string, string> };
}

function makeUnavailableAlertConfigNamespace(): Env['ALERT_CONFIG_DO'] {
  return {
    idFromName: () => 'global' as unknown as DurableObjectId,
    get: () => {
      throw new Error('alert config unavailable');
    },
  } as unknown as Env['ALERT_CONFIG_DO'];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('evaluateAlerts infrastructure isolation', () => {
  it.each([false, true])(
    'isolates infrastructure failures (native runtime unavailable: %s)',
    async nativeUnavailable => {
      const kv = makeKv();
      const slackMessages: unknown[] = [];
      const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/containers/applications/native-id/instances-v2')) {
          return Response.json({
            success: true,
            result: Array.from({ length: 5000 }, (_, index) => ({
              id: `instance-${index}`,
              status: { state: 'running' },
            })),
            result_info: {},
          });
        }
        if (url.includes('/containers/applications?')) {
          if (nativeUnavailable) return new Response(null, { status: 503 });
          return Response.json({
            success: true,
            result: [
              { id: 'native-id', name: NATIVE_CONTAINER_APP, scheduling_policy: 'durable_object' },
            ],
            result_info: {},
          });
        }
        if (url.includes(`/queues/${SESSION_ID}/metrics`)) {
          return Response.json({
            success: true,
            result: {
              backlog_count: 50_000,
              backlog_bytes: 12_345_678,
              oldest_message_timestamp_ms: 1_780_560_000_000,
            },
          });
        }
        const deadLetterQueue = deadLetterQueueResponse(url);
        if (deadLetterQueue) return deadLetterQueue;
        if (url === 'https://hooks.slack.com/page') {
          slackMessages.push(JSON.parse(typeof init?.body === 'string' ? init.body : ''));
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      });
      vi.stubGlobal('fetch', fetchFn);

      const env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ALERT_CONFIG_DO: makeUnavailableAlertConfigNamespace(),
        O11Y_ALERT_STATE: kv,
        O11Y_CF_ACCOUNT_ID: 'test-account',
        STS: stsBundle({
          CF_ANALYTICS_ENGINE_TOKEN: 'ae-token',
          O11Y_CF_CONTAINERS_API_TOKEN: 'read-token',
          O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/page',
          O11Y_SLACK_WEBHOOK_TICKET: 'https://hooks.slack.com/ticket',
        }),
      } as Env;

      await expect(evaluateAlerts(env)).rejects.toThrow(
        `Alert evaluation failed with ${nativeUnavailable ? 3 : 2} error(s)`
      );

      const inventoryCalls = fetchFn.mock.calls.filter(([input]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return url.includes('/queues?per_page=100&');
      });
      expect(inventoryCalls).toHaveLength(1);
      expect(
        fetchFn.mock.calls.some(([input]) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          return url.includes('/queues?name=');
        })
      ).toBe(false);

      expect(slackMessages).toHaveLength(nativeUnavailable ? 1 : 2);
      expect(JSON.stringify(slackMessages)).toContain('Queue Backlog Alert');
      if (!nativeUnavailable) {
        expect(JSON.stringify(slackMessages)).toContain('Container Allocation Alert');
        expect(
          kv.store.has(
            `o11y:alert:page:container_capacity:cloudflare:${NATIVE_CONTAINER_APP}:containers`
          )
        ).toBe(true);
      }
      expect(kv.store.has(`o11y:queue_backlog:${SESSION_ID}`)).toBe(true);
      expect(JSON.stringify(slackMessages)).not.toContain('Dead-Letter Queue Alert');
    }
  );
});

describe('evaluateAlerts dead-letter queue', () => {
  function stubFetch(deadLetterQueue: 'messages' | 'unavailable', enkryptBacklog?: number) {
    const slackMessages: Array<{ webhook: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes(`/queues/${SESSION_ID}/metrics`)) {
          return Response.json({
            success: true,
            result: { backlog_count: 50_000, backlog_bytes: 1, oldest_message_timestamp_ms: 0 },
          });
        }
        const backlogs: Record<string, number> = {};
        if (deadLetterQueue === 'messages') backlogs[DEAD_LETTER_QUEUE_NAME] = 4;
        if (enkryptBacklog !== undefined) backlogs[ENKRYPT_DEAD_LETTER_QUEUE_NAME] = enkryptBacklog;
        const response = deadLetterQueueResponse(
          url,
          backlogs,
          deadLetterQueue === 'unavailable' ? new Set([DEAD_LETTER_QUEUE_NAME]) : undefined
        );
        if (response) return response;
        if (url.startsWith('https://hooks.slack.com/')) {
          slackMessages.push({
            webhook: url,
            body: JSON.parse(typeof init?.body === 'string' ? init.body : ''),
          });
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      })
    );
    return slackMessages;
  }

  function makeEnv(kv: KVNamespace): Env {
    return {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ALERT_CONFIG_DO: makeUnavailableAlertConfigNamespace(),
      O11Y_ALERT_STATE: kv,
      O11Y_CF_ACCOUNT_ID: 'test-account',
      STS: stsBundle({
        CF_ANALYTICS_ENGINE_TOKEN: 'ae-token',
        O11Y_CF_CONTAINERS_API_TOKEN: 'read-token',
        O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/page',
        O11Y_SLACK_WEBHOOK_TICKET: 'https://hooks.slack.com/ticket',
      }),
    } as unknown as Env;
  }

  it('sends a ticket to the ticket webhook when the usage-ingest DLQ holds messages', async () => {
    const kv = makeKv();
    const slackMessages = stubFetch('messages');
    await expect(evaluateAlerts(makeEnv(kv))).rejects.toThrow('Alert evaluation failed');
    const deadLetter = slackMessages.filter(message =>
      JSON.stringify(message.body).includes('Dead-Letter Queue Alert')
    );
    expect(deadLetter.map(message => message.webhook)).toEqual(['https://hooks.slack.com/ticket']);
    expect(JSON.stringify(slackMessages)).toContain('Queue Backlog Alert');
    const mainState = JSON.parse(
      kv.store.get(`o11y:dead_letter_queue:state:${DEAD_LETTER_QUEUE_NAME}`) ?? 'null'
    ) as { baseline?: number; cooldownUntil?: number | null } | null;
    expect(mainState?.baseline).toBe(4);
    expect(typeof mainState?.cooldownUntil).toBe('number');
    expect(kv.store.has(`o11y:dead_letter_queue:${DEAD_LETTER_QUEUE_NAME}`)).toBe(false);
  });

  it('reports a DLQ lookup failure without blocking the queue backlog alert', async () => {
    const kv = makeKv();
    const slackMessages = stubFetch('unavailable');
    const error = await evaluateAlerts(makeEnv(kv)).then(
      () => expect.fail('expected a failure'),
      (caught: unknown) => caught
    );
    expect(String((error as Error).message)).toContain('dead_letter_queue evaluation');
    expect(JSON.stringify(slackMessages)).toContain('Queue Backlog Alert');
    expect(JSON.stringify(slackMessages)).not.toContain('Dead-Letter Queue Alert');
  });

  it('alerts on the Enkrypt DLQ even when the main DLQ lookup fails', async () => {
    const kv = makeKv();
    const slackMessages = stubFetch('unavailable', 2);
    const error = await evaluateAlerts(makeEnv(kv)).then(
      () => expect.fail('expected a failure'),
      (caught: unknown) => caught
    );
    expect(String((error as Error).message)).toContain(
      `- dead_letter_queue evaluation (${DEAD_LETTER_QUEUE_NAME})`
    );
    expect(String((error as Error).message)).not.toContain(
      `dead_letter_queue evaluation (${ENKRYPT_DEAD_LETTER_QUEUE_NAME})`
    );
    const deadLetter = slackMessages.filter(message =>
      JSON.stringify(message.body).includes('Dead-Letter Queue Alert')
    );
    expect(deadLetter.map(message => message.webhook)).toEqual(['https://hooks.slack.com/ticket']);
    expect(JSON.stringify(deadLetter)).toContain(ENKRYPT_DEAD_LETTER_QUEUE_NAME);
    const enkryptState = JSON.parse(
      kv.store.get(`o11y:dead_letter_queue:state:${ENKRYPT_DEAD_LETTER_QUEUE_NAME}`) ?? 'null'
    ) as { baseline?: number; cooldownUntil?: number | null } | null;
    expect(enkryptState?.baseline).toBe(2);
    expect(typeof enkryptState?.cooldownUntil).toBe('number');
    expect(kv.store.has(`o11y:dead_letter_queue:${ENKRYPT_DEAD_LETTER_QUEUE_NAME}`)).toBe(false);
    expect(kv.store.has(`o11y:dead_letter_queue:${DEAD_LETTER_QUEUE_NAME}`)).toBe(false);
  });
});
