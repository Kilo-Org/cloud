import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  ADMIN_ACTIONS_FEED_WEBHOOK_SECRET,
  adminActionsFeedMessage,
  adminActionsFeedPayload,
  queueAdminActionsFeed,
  sendAdminActionsFeed,
  setAdminActionsFeedSinkForTest,
  type AdminActionsFeedInput,
  type AdminActionsFeedPayload,
} from '@kilocode/web-shared/lib/admin/admin-actions-feed';

const WEBHOOK_URL = 'https://hooks.slack.invalid/services/admin/actions';

function input(overrides: Partial<AdminActionsFeedInput> = {}): AdminActionsFeedInput {
  return {
    actor: {
      id: 'actor-user',
      tier: 'platform_admin',
      authVia: 'session',
      tokenSource: null,
    },
    action: 'user.api_key.reset',
    outcome: 'success',
    errorCode: null,
    targetType: 'user',
    targetIds: ['target-user'],
    persisted: true,
    sourceIp: '203.0.113.7',
    networkDecision: 'allowed',
    stepUp: { status: 'fresh', verifiedAt: '2026-12-08T00:00:00.000Z', actionClass: 'sensitive_write' },
    route: 'admin.users.resetAPIKey',
    timestamp: '2026-12-08T00:00:01.000Z',
    ...overrides,
  };
}

function slackPost(): { text: string; blocks: unknown[] } {
  const mock = globalThis.fetch as unknown as jest.Mock;
  return JSON.parse(String(mock.mock.calls[0]?.[1]?.body)) as {
    text: string;
    blocks: unknown[];
  };
}

describe('admin actions feed payload', () => {
  test('carries only the operational fields, never text or metadata', () => {
    const payload = adminActionsFeedPayload(input());
    expect(Object.keys(payload).sort()).toEqual(
      [
        'action',
        'actor',
        'errorCode',
        'event',
        'networkDecision',
        'outcome',
        'persisted',
        'route',
        'sourceIp',
        'stepUp',
        'target',
        'timestamp',
      ].sort()
    );
    expect(payload.outcome).toBe('allowed');
    expect(payload.target).toEqual({ type: 'user', id: 'target-user', ids: null, count: 1 });
  });

  test('maps a failure to denied with its stable code', () => {
    const payload = adminActionsFeedPayload(
      input({ outcome: 'failure', errorCode: 'FORBIDDEN', stepUp: null })
    );
    expect(payload.outcome).toBe('denied');
    expect(payload.errorCode).toBe('FORBIDDEN');
    expect(payload.stepUp).toBeNull();
  });

  test('lists a bulk group with its exact count and a bounded id list', () => {
    const ids = Array.from({ length: 12 }, (_, index) => `target-${index}`);
    const payload = adminActionsFeedPayload(input({ targetIds: ids }));
    expect(payload.target.count).toBe(12);
    expect(payload.target.id).toBeNull();
    expect(payload.target.ids).toEqual(ids.slice(0, 10));

    const message = adminActionsFeedMessage(payload);
    expect(message.text).toContain('12 targets');
    expect(message.text).toContain('(+2 more)');
  });
});

describe('sendAdminActionsFeed', () => {
  beforeEach(() => {
    process.env[ADMIN_ACTIONS_FEED_WEBHOOK_SECRET] = WEBHOOK_URL;
    globalThis.fetch = jest.fn(async () => new Response('ok')) as unknown as typeof fetch;
  });

  afterEach(() => {
    delete process.env[ADMIN_ACTIONS_FEED_WEBHOOK_SECRET];
    jest.restoreAllMocks();
  });

  test('posts one structured message to the configured webhook', async () => {
    const payload = adminActionsFeedPayload(input());
    await sendAdminActionsFeed(payload);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (globalThis.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(WEBHOOK_URL);
    expect(init.method).toBe('POST');
    const posted = slackPost();
    expect(posted.text).toContain('Admin action allowed: user.api_key.reset');
    expect(posted.text).toContain('actor-user');
    expect(posted.text).toContain('203.0.113.7');
    expect(posted.text).toContain('step-up: fresh');
    expect(posted.blocks.length).toBeGreaterThan(0);
  });

  test('is a silent no-op when the webhook is unset', async () => {
    delete process.env[ADMIN_ACTIONS_FEED_WEBHOOK_SECRET];
    await sendAdminActionsFeed(adminActionsFeedPayload(input()));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('is a silent no-op when the selected secret is not provisioned', async () => {
    installServerSecretRead(async () => {
      throw new Error('missing');
    });
    try {
      await sendAdminActionsFeed(adminActionsFeedPayload(input()));
    } finally {
      const globalWithReader = globalThis as { __kilocodeServerSecretRead?: unknown };
      delete globalWithReader.__kilocodeServerSecretRead;
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('swallows a Slack 500 without throwing', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;

    await expect(sendAdminActionsFeed(adminActionsFeedPayload(input()))).resolves.toBeUndefined();
    expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({
      event: 'admin_actions_feed_failed',
      kind: 'upstream',
      status: 500,
    });
  });

  test('swallows a network failure or timeout without throwing', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = jest.fn(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }) as unknown as typeof fetch;

    await expect(sendAdminActionsFeed(adminActionsFeedPayload(input()))).resolves.toBeUndefined();
    expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({
      event: 'admin_actions_feed_failed',
      kind: 'network',
    });
  });
});

describe('queueAdminActionsFeed', () => {
  afterEach(() => {
    setAdminActionsFeedSinkForTest(null);
  });

  test('delivers through the sink without surfacing a rejection', async () => {
    const delivered: AdminActionsFeedPayload[] = [];
    setAdminActionsFeedSinkForTest(payload => {
      delivered.push(payload);
    });
    queueAdminActionsFeed(adminActionsFeedPayload(input()));
    expect(delivered).toHaveLength(1);
  });

  test('catches a failed sink', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    setAdminActionsFeedSinkForTest(async () => {
      throw new Error('slack down');
    });
    expect(() => queueAdminActionsFeed(adminActionsFeedPayload(input()))).not.toThrow();
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
    expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({
      event: 'admin_actions_feed_failed',
    });
    logged.mockRestore();
  });
});
