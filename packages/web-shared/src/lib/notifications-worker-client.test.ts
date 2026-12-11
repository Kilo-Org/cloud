jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  NOTIFICATIONS_WORKER_URL: 'https://notifications.test',
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { captureException } from '@sentry/nextjs';
import type { InternalDispatchSpendAlertRequest } from '@kilocode/notifications/schemas';
import {
  dispatchAgentBriefingPush,
  dispatchLowBalancePush,
  dispatchSecurityFindingPush,
  dispatchSecurityLifecyclePush,
  dispatchSpendAlertPush,
  refreshGlanceableScope,
} from './notifications-worker-client';

const fetchMock = jest.fn();
const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv, INTERNAL_API_SECRET: 'internal-secret' };
});

afterEach(() => {
  process.env = originalEnv;
});

function okResponse(perRecipient: { userId: string; outcome: string; reason?: string }[] = []) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => '',
    json: async () => ({ perRecipient }),
  };
}

const spendAlertInput: Omit<InternalDispatchSpendAlertRequest, 'kind'> = {
  recipientUserIds: ['user-1'],
  scope: 'organization',
  organizationId: 'org-1',
  alertKind: 'threshold',
  scopeName: 'Acme',
  amountUsd: 5,
  thresholdUsd: 5,
  dedupeKey: 'org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
};

describe('notifications-worker-client internal dispatch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as unknown as typeof fetch;
    // Run the retry backoff synchronously; the schedule itself is covered by
    // the attempt counts asserted below. Other timers (the credential deadline)
    // keep the real clock.
    const realSetTimeout = globalThis.setTimeout;
    jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: (...args: never[]) => void,
      delayMs?: number
    ) => {
      if (delayMs !== 1_000 && delayMs !== 4_000) return realSetTimeout(handler, delayMs);
      handler();
      return 0;
    }) as unknown as typeof setTimeout);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    'delivered',
    'duplicate',
    'suppressed_preference',
    'suppressed_expired',
    'suppressed_access',
  ])('dispatches the user/date briefing contract and accepts outcome %s', async outcome => {
    fetchMock.mockResolvedValue(okResponse([{ userId: 'oauth/github/123', outcome }]));
    const input = {
      userId: 'oauth/github/123',
      localDate: '2026-10-15',
      expiresAt: '2026-10-15T12:00:00.000Z',
    };
    await expect(dispatchAgentBriefingPush(input)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://notifications.test/internal/v1/dispatch');
    expect(JSON.parse(options.body as string)).toEqual({ kind: 'agent_briefing', ...input });
  });

  it('retries a refused briefing with unchanged user/date/expiry identity', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse([{ userId: 'user-1', outcome: 'failed' }]))
      .mockResolvedValueOnce(okResponse([{ userId: 'user-1', outcome: 'duplicate' }]));
    await expect(
      dispatchAgentBriefingPush({
        userId: 'user-1',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      })
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].body).toBe(fetchMock.mock.calls[1][1].body);
  });

  it('posts the spend_alert variant to the internal dispatch endpoint', async () => {
    fetchMock.mockResolvedValue(okResponse());

    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://notifications.test/internal/v1/dispatch');
    expect(options).toMatchObject({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Internal-Secret': 'internal-secret',
      },
    });
    expect(JSON.parse(options.body as string)).toEqual({
      kind: 'spend_alert',
      ...spendAlertInput,
    });
  });

  it('posts every variant under its own kind', async () => {
    fetchMock.mockResolvedValue(okResponse());

    await dispatchLowBalancePush({
      recipientUserIds: ['user-1'],
      organizationId: 'org-1',
      organizationName: 'Acme',
      minimumBalanceUsd: 5,
    });
    await dispatchSpendAlertPush(spendAlertInput);
    await dispatchSecurityFindingPush({
      recipientUserId: 'user-1',
      notificationId: 'notification-1',
      findingId: 'finding-1',
      scope: 'org-1',
      notificationKind: 'new_finding',
      severity: 'high',
      repoFullName: 'acme/repo',
      title: 'Prototype pollution',
    });
    await dispatchSecurityLifecyclePush({
      event: 'analysis_completed',
      findingId: 'finding-1',
      scope: 'org-1',
      recipientUserIds: ['user-1'],
    });

    expect(
      fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body as string).kind)
    ).toEqual(['low_balance', 'spend_alert', 'security_finding', 'security_lifecycle']);
  });

  it('never rejects when the worker call fails', async () => {
    fetchMock.mockRejectedValue(new Error('socket hang up'));

    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ extra: expect.objectContaining({ kind: 'spend_alert' }) })
    );
  });

  it('never rejects when the worker rejects the dispatch', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'boom',
    });

    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        extra: expect.objectContaining({ status: 500, kind: 'spend_alert' }),
      })
    );
  });

  it('treats a per-recipient failure inside a 200 body as a refused dispatch, capturing only after the bounded retries are exhausted', async () => {
    fetchMock.mockResolvedValue(
      okResponse([
        { userId: 'user-1', outcome: 'delivered' },
        { userId: 'user-2', outcome: 'failed', reason: 'expo_ticket_rejected' },
      ])
    );

    // The worker answers 200 with a per-recipient breakdown even when a push
    // failed inside it; the spend-alert outbox retries on this boolean. The
    // persistent partial failure is retried in-call first, and only the
    // exhausted retry reaches Sentry.
    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          source: 'notifications-worker-client',
          endpoint: 'dispatch',
          kind: 'spend_alert',
          failure_scope: 'partial',
        }),
        extra: expect.objectContaining({
          kind: 'spend_alert',
          failedRecipients: 1,
          totalRecipients: 2,
          failureReasons: { expo_ticket_rejected: 1 },
          attempts: 3,
        }),
      })
    );

    // One dispatch id correlates every attempt with the worker-side logs.
    const dispatchIds = fetchMock.mock.calls.map(([, options]) => options.headers['X-Dispatch-Id']);
    expect(dispatchIds).toHaveLength(3);
    expect(new Set(dispatchIds).size).toBe(1);
    expect(dispatchIds[0]).toEqual(expect.any(String));

    // The warning context carries the same counts and reasons, and no
    // recipient ids.
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('retrying'),
      expect.objectContaining({
        kind: 'spend_alert',
        dispatchId: dispatchIds[0],
        failedRecipients: 1,
        totalRecipients: 2,
        failureReasons: { expo_ticket_rejected: 1 },
      })
    );
  });

  it('retries a single-recipient failure instead of capturing it as an all-fail', async () => {
    fetchMock.mockResolvedValue(okResponse([{ userId: 'user-1', outcome: 'failed' }]));

    // A single-recipient failure is indistinguishable from one transient send,
    // so it runs the bounded retry like a partial failure; only the exhausted
    // retry reaches Sentry.
    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        extra: expect.objectContaining({
          kind: 'spend_alert',
          failedRecipients: 1,
          totalRecipients: 1,
          attempts: 3,
        }),
      })
    );
  });

  it('accepts a single-recipient failure whose retry answers duplicate', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse([{ userId: 'user-1', outcome: 'failed' }]))
      .mockResolvedValueOnce(okResponse([{ userId: 'user-1', outcome: 'duplicate' }]));

    // A terminal failure (invalid or expired push token) recorded `failed` in
    // the DO, so the retry dedups as `duplicate`; an undeliverable token must
    // not page anyone.
    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(captureException).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('captures without an in-call retry when every recipient fails', async () => {
    fetchMock.mockResolvedValue(
      okResponse([
        { userId: 'user-1', outcome: 'failed' },
        { userId: 'user-2', outcome: 'failed' },
      ])
    );

    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    // All-fail points at the worker or Expo, not one transient send: alert on
    // the first response instead of retrying inside the call.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ kind: 'spend_alert', failure_scope: 'all' }),
        extra: expect.objectContaining({
          kind: 'spend_alert',
          failedRecipients: 2,
          totalRecipients: 2,
          failureReasons: { unknown: 2 },
          dispatchId: expect.any(String),
        }),
      })
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('retries a partial failure and accepts when the retry delivers', async () => {
    fetchMock
      .mockResolvedValueOnce(
        okResponse([
          { userId: 'user-1', outcome: 'delivered' },
          { userId: 'user-2', outcome: 'failed' },
        ])
      )
      .mockResolvedValueOnce(
        okResponse([
          { userId: 'user-1', outcome: 'duplicate' },
          { userId: 'user-2', outcome: 'delivered' },
        ])
      );

    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A transient partial failure that recovers is a structured warning, never
    // a Sentry error.
    expect(captureException).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('retrying'),
      expect.objectContaining({
        kind: 'spend_alert',
        failedRecipients: 1,
        totalRecipients: 2,
        attempt: 1,
      })
    );
  });

  it('accepts a dispatch whose recipients were delivered, suppressed, or had no device', async () => {
    fetchMock.mockResolvedValue(
      okResponse([
        { userId: 'user-1', outcome: 'delivered' },
        { userId: 'user-2', outcome: 'suppressed_preference' },
        { userId: 'user-3', outcome: 'no_tokens' },
        { userId: 'user-4', outcome: 'duplicate' },
      ])
    );

    // A recipient with no deliverable push is not a transport failure: retrying
    // it would never deliver, so the dispatch counts as accepted.
    await expect(dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe('notifications-worker-client glanceable refresh', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('posts the scope to the internal glanceable-refresh endpoint', async () => {
    fetchMock.mockResolvedValue(okResponse());

    await refreshGlanceableScope({ userId: 'user-1', organizationId: 'org-1' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://notifications.test/internal/v1/glanceable-refresh');
    expect(options).toMatchObject({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Internal-Secret': 'internal-secret',
      },
    });
    expect(JSON.parse(options.body as string)).toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('sends the personal scope as a null organization', async () => {
    fetchMock.mockResolvedValue(okResponse());

    await refreshGlanceableScope({ userId: 'user-1', organizationId: null });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      userId: 'user-1',
      organizationId: null,
    });
  });

  it('never rejects when the worker call fails', async () => {
    fetchMock.mockRejectedValue(new Error('socket hang up'));

    await expect(
      refreshGlanceableScope({ userId: 'user-1', organizationId: null })
    ).resolves.toBeUndefined();

    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ endpoint: 'glanceable-refresh' }),
      })
    );
  });

  it('never rejects when the worker rejects the refresh', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'boom',
    });

    await expect(
      refreshGlanceableScope({ userId: 'user-1', organizationId: null })
    ).resolves.toBeUndefined();

    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ endpoint: 'glanceable-refresh' }),
        extra: expect.objectContaining({ status: 500 }),
      })
    );
  });
});

describe('notifications-worker-client endpoint transport', () => {
  it('requires an https or loopback notifications worker endpoint', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      NOTIFICATIONS_WORKER_URL: 'http://notifications.example.test',
    }));
    const client = await import('./notifications-worker-client');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      client.dispatchAgentBriefingPush({
        userId: 'user-1',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      })
    ).resolves.toBe(false);
    await expect(
      client.refreshGlanceableScope({ userId: 'user-1', organizationId: null })
    ).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('distinguishes an unset notifications worker URL from an endpoint outside the rule', async () => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      NOTIFICATIONS_WORKER_URL: 'http://notifications.example.test',
    }));
    const clientWithRejectedEndpoint = await import('./notifications-worker-client');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    await expect(
      clientWithRejectedEndpoint.dispatchAgentBriefingPush({
        userId: 'user-1',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      })
    ).resolves.toBe(false);
    await expect(
      clientWithRejectedEndpoint.refreshGlanceableScope({ userId: 'user-1', organizationId: null })
    ).resolves.toBeUndefined();

    const outsideRuleMessages = errorSpy.mock.calls.map(([message]) => String(message));
    expect(outsideRuleMessages).toHaveLength(2);
    for (const message of outsideRuleMessages) {
      expect(message).toContain('is not an https or loopback http endpoint');
    }

    errorSpy.mockClear();
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      NOTIFICATIONS_WORKER_URL: '',
    }));
    const clientWithoutEndpoint = await import('./notifications-worker-client');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    await expect(
      clientWithoutEndpoint.dispatchAgentBriefingPush({
        userId: 'user-1',
        localDate: '2026-10-15',
        expiresAt: '2026-10-15T12:00:00.000Z',
      })
    ).resolves.toBe(false);
    await expect(
      clientWithoutEndpoint.refreshGlanceableScope({ userId: 'user-1', organizationId: null })
    ).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    const unsetMessages = errorSpy.mock.calls.map(([message]) => String(message));
    expect(unsetMessages).toHaveLength(2);
    for (const message of unsetMessages) {
      expect(message).toContain('is not configured');
    }

    errorSpy.mockRestore();
  });
});

describe('notifications-worker-client AI gateway low-balance edge', () => {
  const origin = 'https://notifications.kiloapps.io';
  const lowBalanceInput = {
    recipientUserIds: ['user-1'],
    organizationId: 'org-1',
    organizationName: 'Acme',
    minimumBalanceUsd: 5,
  };
  const mint = jest.fn();

  beforeEach(() => {
    jest.resetModules();
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    process.env.KILO_STS_WORKLOAD = 'ai-gateway';
    mint.mockReset().mockResolvedValue('fixture-token');
    jest.doMock('./sts-service-tokens', () => ({
      ...jest.requireActual<object>('./sts-service-tokens'),
      stsCallerToken: mint,
    }));
    fetchMock.mockReset().mockImplementation(async () => okResponse());
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock('@kilocode/web-shared/lib/config.server');
    jest.dontMock('./sts-service-tokens');
  });

  // The client resolves its switches at import time; load it after mocking config.
  function load(lowBalanceAuth: string | undefined, webAuth?: string, url = origin) {
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
      NOTIFICATIONS_WORKER_URL: url,
      NOTIFICATIONS_SENDER_AUTH: webAuth,
      NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH: lowBalanceAuth,
    }));
    return import('./notifications-worker-client');
  }

  it('sends the registered gateway scope only for the low_balance body', async () => {
    const client = await load('sts', undefined, `${origin}/`);
    await client.dispatchLowBalancePush(lowBalanceInput);
    // The ai-gateway build cannot hold the web-only dispatch scope, so a spend_alert from it
    // sends nothing.
    await expect(client.dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'notifications',
      scope: 'notifications:low-balance.dispatch',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [[url, lowBalance]] = fetchMock.mock.calls;
    expect(url).toBe(`${origin}/internal/v1/dispatch`);
    expect(JSON.parse(lowBalance.body as string)).toEqual({
      kind: 'low_balance',
      ...lowBalanceInput,
    });
    expect(lowBalance.headers.Authorization).toBe('Bearer fixture-token');
    expect(lowBalance.headers['X-Internal-Secret']).toBeUndefined();
    expect(lowBalance.redirect).toBe('error');
  });

  it('sends a spend_alert from the web build under the internal-call scope', async () => {
    process.env.KILO_STS_WORKLOAD = 'web';
    const client = await load(undefined, 'sts', `${origin}/`);
    await expect(client.dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'notifications',
      scope: 'notifications:internal.call',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, spendAlert] = fetchMock.mock.calls[0];
    expect(JSON.parse(spendAlert.body as string)).toEqual({
      kind: 'spend_alert',
      ...spendAlertInput,
    });
    expect(spendAlert.headers.Authorization).toBe('Bearer fixture-token');
    expect(spendAlert.headers['X-Internal-Secret']).toBeUndefined();
    expect(spendAlert.redirect).toBe('error');
  });

  it.each([undefined, '', 'legacy', 'sts'])(
    'pins the gateway low-balance edge to STS in confirmed production for switch %j',
    async flag => {
      const client = await load(flag);
      await client.dispatchLowBalancePush(lowBalanceInput);

      expect(mint).toHaveBeenCalledTimes(1);
      expect(mint).toHaveBeenCalledWith('production', {
        audience: 'notifications',
        scope: 'notifications:low-balance.dispatch',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, options] = fetchMock.mock.calls[0];
      expect(options.headers.Authorization).toBe('Bearer fixture-token');
      expect(options.headers['X-Internal-Secret']).toBeUndefined();
      expect(options.redirect).toBe('error');
    }
  );

  it('sends the legacy credential outside production for an explicit legacy switch', async () => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    const client = await load('legacy');
    await client.dispatchLowBalancePush(lowBalanceInput);

    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, options] = fetchMock.mock.calls[0];
    expect(options.headers['X-Internal-Secret']).toBe('internal-secret');
    expect(options.headers.Authorization).toBeUndefined();
    expect(options.redirect).toBeUndefined();
  });

  it.each([undefined, ''])(
    'refuses the web edge for an ai-gateway build without a low-balance override (%j)',
    async flag => {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
      const client = await load(flag, 'sts');
      await client.dispatchLowBalancePush(lowBalanceInput);

      expect(mint).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('request refused'), {
        variable: 'NOTIFICATIONS_SENDER_AUTH',
        reason: 'not_web_workload',
      });
    }
  );

  it('keeps the web scope when a gateway override is set in the web build', async () => {
    delete process.env.KILO_STS_WORKLOAD;
    const client = await load('sts', 'sts');
    await client.dispatchLowBalancePush(lowBalanceInput);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'notifications',
      scope: 'notifications:internal.call',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats an explicit KILO_STS_WORKLOAD=web as the web build', async () => {
    process.env.KILO_STS_WORKLOAD = 'web';
    const client = await load(undefined, 'sts');
    await client.dispatchSpendAlertPush(spendAlertInput);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'notifications',
      scope: 'notifications:internal.call',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    'https://notifications.example.test',
    'https://notifications.kiloapps.io:8443',
    'https://localhost:8804',
    'https://notifications.kiloapps.io/another-path',
  ])('refuses gateway STS to %s before mint or fetch', async url => {
    const client = await load('sts', undefined, url);
    await client.dispatchLowBalancePush(lowBalanceInput);

    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('request refused'), {
      variable: 'NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH',
      reason: 'insecure_url',
    });
  });

  it('refuses gateway STS on a preview before mint or fetch', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    const client = await load('sts');
    await client.dispatchLowBalancePush(lowBalanceInput);

    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('request refused'), {
      variable: 'NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH',
      reason: 'sts_production_only',
    });
  });

  it('sends nothing in local development when STS names no loopback issuer', async () => {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    mint.mockRejectedValueOnce(
      new (await import('@kilocode/service-token-client')).ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 5 },
        { audience: 'notifications', scope: 'notifications:low-balance.dispatch' }
      )
    );
    const client = await load('sts', undefined, 'http://localhost:8804');
    await client.dispatchLowBalancePush(lowBalanceInput);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('no STS token'),
      expect.objectContaining({
        variable: 'NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH',
        reason: 'unavailable',
      })
    );
  });

  it('does not fall back to the configured secret when minting fails', async () => {
    mint.mockRejectedValueOnce(
      new (await import('@kilocode/service-token-client')).ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 5 },
        { audience: 'notifications', scope: 'notifications:low-balance.dispatch' }
      )
    );
    const client = await load('sts');
    await client.dispatchLowBalancePush(lowBalanceInput);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('no STS token'),
      expect.objectContaining({
        variable: 'NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH',
        reason: 'unavailable',
      })
    );
  });

  it('reports an unreadable 2xx acknowledgement as an unconfirmed dispatch', async () => {
    const client = await load('sts');
    const sentry = await import('@sentry/nextjs');
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '',
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON at position 0');
      },
    });

    await expect(client.dispatchLowBalancePush(lowBalanceInput)).resolves.toBeUndefined();

    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = (sentry.captureException as jest.Mock).mock.calls[0]!;
    expect((error as Error).message).toBe(
      'Notifications worker returned an unreadable dispatch acknowledgement'
    );
    expect(context.tags).toMatchObject({
      source: 'notifications-worker-client',
      endpoint: 'dispatch',
      failure_scope: 'unconfirmed',
    });
    expect(context.extra).toEqual({
      kind: 'low_balance',
      dispatchId: expect.any(String),
      status: 200,
      reason: 'invalid_acknowledgement',
    });
    // Sanitized: no parser text from the body read reaches telemetry.
    expect(JSON.stringify([(error as Error).message, context])).not.toContain('Unexpected token');
  });

  it('keeps the legacy reading of an unreadable 2xx acknowledgement', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    const client = await load(undefined);
    const sentry = await import('@sentry/nextjs');
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '',
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON at position 0');
      },
    });

    await expect(client.dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('sends the production web dispatch with an STS token to the notifications origin only', async () => {
    process.env.KILO_STS_WORKLOAD = 'web';
    const client = await load(undefined, 'sts', origin);

    await expect(client.dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(true);

    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'notifications',
      scope: 'notifications:internal.call',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [[url, init]] = fetchMock.mock.calls;
    expect(url).toBe(`${origin}/internal/v1/dispatch`);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-token');
    expect(new Headers(init.headers).get('x-internal-secret')).toBeNull();
  });

  it('refuses a production web dispatch pointed away from the notifications origin', async () => {
    process.env.KILO_STS_WORKLOAD = 'web';
    const client = await load(undefined, 'sts', 'https://notifications.attacker.test');

    await expect(client.dispatchSpendAlertPush(spendAlertInput)).resolves.toBe(false);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });
});

describe('notifications-worker-client account security credential failures', () => {
  const mint = jest.fn();
  const accountSecurityInput = {
    recipientUserId: 'user-1',
    event: 'device_sign_in_approved' as const,
    idempotencyKey: 'device_sign_in_approved:fixture',
    origin: { actor: 'owner' as const, device: 'Kilo CLI', location: null },
  };

  beforeEach(() => {
    jest.resetModules();
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    process.env.KILO_STS_WORKLOAD = 'web';
    mint.mockReset();
    jest.doMock('./sts-service-tokens', () => ({
      ...jest.requireActual<object>('./sts-service-tokens'),
      stsCallerToken: mint,
    }));
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock('@kilocode/web-shared/lib/config.server');
    jest.dontMock('./sts-service-tokens');
  });

  // The client resolves its switches at import time; load it after mocking config.
  function load(webAuth: string | undefined) {
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
      NOTIFICATIONS_WORKER_URL: 'https://notifications.kiloapps.io',
      NOTIFICATIONS_SENDER_AUTH: webAuth,
    }));
    return import('./notifications-worker-client');
  }

  async function mintFailure() {
    const { ServiceTokenError } = await import('@kilocode/service-token-client');
    return new ServiceTokenError(
      { reason: 'unavailable', retryAfterSeconds: 10 },
      { audience: 'notifications', scope: 'notifications:internal.call' }
    );
  }

  it('answers a transient credential failure as a retryable dispatch without an issue', async () => {
    mint.mockRejectedValue(await mintFailure());
    const client = await load('sts');
    const sentry = await import('@sentry/nextjs');

    await expect(client.dispatchAccountSecurityPush(accountSecurityInput)).resolves.toBe(false);

    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sentry.captureException).not.toHaveBeenCalled();
    // The sender's own line keeps the closed failure reason countable.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('no STS token'),
      expect.objectContaining({
        variable: 'NOTIFICATIONS_SENDER_AUTH',
        reason: 'unavailable',
      })
    );
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('credential unavailable'), {
      event: 'notifications_worker_credential_unavailable',
      endpoint: 'dispatch',
      variable: 'NOTIFICATIONS_SENDER_AUTH',
      reason: 'unavailable',
    });
  });

  it('keeps a glanceable refresh credential failure reportable', async () => {
    mint.mockRejectedValue(await mintFailure());
    const client = await load('sts');
    const sentry = await import('@sentry/nextjs');

    await expect(
      client.refreshGlanceableScope({ userId: 'user-1', organizationId: null })
    ).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = (sentry.captureException as jest.Mock).mock.calls[0]!;
    expect((error as Error).name).toBe('ServiceSenderCredentialError');
    expect(context.tags).toEqual({
      source: 'notifications-worker-client',
      endpoint: 'glanceable-refresh',
    });
  });

  it('keeps an unexpected mint failure reportable', async () => {
    mint.mockRejectedValue(new Error('local STS issuer is not configured'));
    const client = await load('sts');
    const sentry = await import('@sentry/nextjs');

    await expect(client.dispatchAccountSecurityPush(accountSecurityInput)).resolves.toBe(false);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = (sentry.captureException as jest.Mock).mock.calls[0]!;
    expect((error as Error).name).toBe('ServiceSenderCredentialError');
    expect((error as Error).message).toBe('Service credential unavailable: mint_failed');
    expect(context.tags).toEqual({ source: 'notifications-worker-client', endpoint: 'dispatch' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('no STS token'), {
      variable: 'NOTIFICATIONS_SENDER_AUTH',
      errorName: 'Error',
    });
  });

  it('keeps a refused sender configuration reportable', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    const client = await load('sts');
    const sentry = await import('@sentry/nextjs');

    await expect(client.dispatchAccountSecurityPush(accountSecurityInput)).resolves.toBe(false);

    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = (sentry.captureException as jest.Mock).mock.calls[0]!;
    expect((error as Error).name).toBe('ServiceSenderCredentialError');
    expect(context.tags).toEqual({ source: 'notifications-worker-client', endpoint: 'dispatch' });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('invalid sender configuration'),
      { variable: 'NOTIFICATIONS_SENDER_AUTH', reason: 'sts_production_only' }
    );
  });
});
