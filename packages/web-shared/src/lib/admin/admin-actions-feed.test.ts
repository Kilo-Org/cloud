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
const TARGET_ID = '11111111-1111-4111-8111-111111111111';

function input(overrides: Partial<AdminActionsFeedInput> = {}): AdminActionsFeedInput {
  return {
    actor: {
      id: 'actor-user',
      email: 'admin@kilocode.ai',
      tier: 'platform_admin',
      authVia: 'session',
      tokenSource: null,
    },
    action: 'user.api_key.reset',
    outcome: 'success',
    errorCode: null,
    targetType: 'user',
    targetIds: [TARGET_ID],
    targetIdsResolved: true,
    persisted: true,
    networkDecision: 'allowed',
    stepUp: {
      status: 'fresh',
      verifiedAt: '2026-12-08T00:00:00.000Z',
      actionClass: 'sensitive_write',
    },
    route: 'admin.users.resetAPIKey',
    timestamp: '2026-12-08T00:00:01.000Z',
    ...overrides,
  };
}

type FetchMock = { mock: { calls: [string, RequestInit | undefined][] } };

function fetchCalls(): [string, RequestInit | undefined][] {
  return (globalThis.fetch as unknown as FetchMock).mock.calls;
}

function slackPost(): { text: string; blocks: unknown[] } {
  const rawBody = fetchCalls()[0]?.[1]?.body;
  expect(typeof rawBody).toBe('string');
  if (typeof rawBody !== 'string') throw new Error('expected a JSON string body');
  return JSON.parse(rawBody) as {
    text: string;
    blocks: unknown[];
  };
}

function actorFieldOf(blocks: readonly unknown[] | undefined): unknown {
  const section = blocks?.[1];
  if (typeof section !== 'object' || section === null || !('fields' in section)) return undefined;
  const fields = section.fields;
  return Array.isArray(fields) ? fields[0] : undefined;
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
        'stepUp',
        'target',
        'timestamp',
      ].sort()
    );
    expect(payload.outcome).toBe('allowed');
    expect(payload.target).toEqual({ type: 'user', id: TARGET_ID, ids: null, count: 1 });
    expect(payload.actor.email).toBe('admin@kilocode.ai');
  });

  test('maps a failure to denied with its stable code', () => {
    const payload = adminActionsFeedPayload(
      input({ outcome: 'failure', errorCode: 'FORBIDDEN', stepUp: null })
    );
    expect(payload.outcome).toBe('denied');
    expect(payload.errorCode).toBe('FORBIDDEN');
    expect(payload.stepUp).toBeNull();
  });

  test('lists a bulk group of canonical ids with its exact count and a bounded id list', () => {
    const ids = Array.from(
      { length: 12 },
      (_, index) => `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`
    );
    const payload = adminActionsFeedPayload(input({ targetIds: ids }));
    expect(payload.target.count).toBe(12);
    expect(payload.target.id).toBeNull();
    expect(payload.target.ids).toEqual(ids.slice(0, 10));

    const message = adminActionsFeedMessage(payload);
    expect(message.text).toContain(`target: user ${ids[0]}`);
    expect(message.text).toContain('(+2 more)');
  });

  test('omits target ids the audit layer did not resolve on the server', () => {
    const payload = adminActionsFeedPayload(
      input({
        targetType: 'model',
        targetIds: ['anthropic/claude-3.5'],
        targetIdsResolved: false,
      })
    );
    expect(payload.target.id).toBeNull();
    expect(payload.target.ids).toBeNull();
    expect(payload.target.count).toBe(1);
  });

  test('keeps the route the handler declared', () => {
    const templated = adminActionsFeedPayload(input({ route: '/admin/api/users/[id]/reset' }));
    expect(templated.route).toBe('/admin/api/users/[id]/reset');
    const none = adminActionsFeedPayload(input({ route: null }));
    expect(none.route).toBeNull();
  });

  test('includes actor email alongside user id in plain-text fallback and Actor block', () => {
    const message = adminActionsFeedMessage(adminActionsFeedPayload(input()));
    expect(message.mrkdwn).toBe(false);
    expect(message.text).toContain(
      'Admin action allowed: user.api_key.reset by admin@kilocode.ai (actor-user)'
    );
    expect(actorFieldOf(message.blocks)).toEqual({
      type: 'plain_text',
      text: 'Actor\nadmin@kilocode.ai\nactor-user (platform_admin)',
      emoji: false,
    });
  });

  test('renders paired Slack formatting delimiters literally and escapes fallback links/newlines', () => {
    const payload = adminActionsFeedPayload(
      input({
        actor: {
          id: 'actor-user',
          email: '_ops_+`a`*~b~&c<@U123>\n<!channel>@kilocode.ai',
          tier: 'platform_admin',
          authVia: 'session',
          tokenSource: null,
        },
      })
    );
    const message = adminActionsFeedMessage(payload);
    expect(message.mrkdwn).toBe(false);
    expect(message.text).toContain(
      'by _ops_+`a`*~b~&amp;c&lt;@U123&gt; &lt;!channel&gt;@kilocode.ai (actor-user)'
    );
    expect(actorFieldOf(message.blocks)).toEqual({
      type: 'plain_text',
      text: 'Actor\n_ops_+`a`*~b~&c<@U123> <!channel>@kilocode.ai\nactor-user (platform_admin)',
      emoji: false,
    });
  });

  test('falls back to user id alone when actor email is blank', () => {
    const payload = adminActionsFeedPayload(
      input({
        actor: {
          id: 'actor-user',
          email: '   ',
          tier: 'platform_admin',
          authVia: 'session',
          tokenSource: null,
        },
      })
    );
    const message = adminActionsFeedMessage(payload);
    expect(message.text).toContain('Admin action allowed: user.api_key.reset by actor-user\n');
    expect(actorFieldOf(message.blocks)).toEqual({
      type: 'plain_text',
      text: 'Actor\nactor-user (platform_admin)',
      emoji: false,
    });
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
    const [url, init] = fetchCalls()[0] as [string, RequestInit | undefined];
    expect(url).toBe(WEBHOOK_URL);
    expect(init?.method).toBe('POST');
    const posted = slackPost();
    expect(posted.text).toContain(
      'Admin action allowed: user.api_key.reset by admin@kilocode.ai (actor-user)'
    );
    expect(actorFieldOf(posted.blocks)).toEqual({
      type: 'plain_text',
      text: 'Actor\nadmin@kilocode.ai\nactor-user (platform_admin)',
      emoji: false,
    });
    expect(posted.text).toContain('verified 2026-12-08T00:00:00.000Z');
    expect(posted.text).not.toContain('203.0.113.7');
    expect(posted.text).toContain('step-up: fresh');
    expect(posted.blocks.length).toBeGreaterThan(0);
  });

  test('is a silent no-op when the webhook is unset', async () => {
    delete process.env[ADMIN_ACTIONS_FEED_WEBHOOK_SECRET];
    await sendAdminActionsFeed(adminActionsFeedPayload(input()));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('reads the feed webhook secret once per post', async () => {
    const read = jest.fn(async (_name: string, _envValue: string) => WEBHOOK_URL);
    installServerSecretRead(read);
    try {
      await sendAdminActionsFeed(adminActionsFeedPayload(input()));
    } finally {
      const globalWithReader = globalThis as { __kilocodeServerSecretRead?: unknown };
      delete globalWithReader.__kilocodeServerSecretRead;
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.map(([name]) => name)).toEqual([ADMIN_ACTIONS_FEED_WEBHOOK_SECRET]);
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
    globalThis.fetch = jest.fn(
      async () => new Response('boom', { status: 500 })
    ) as unknown as typeof fetch;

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
