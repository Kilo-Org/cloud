import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dispatchInternalPushCore } from '../lib/internal-dispatch-push';

vi.mock('../lib/internal-dispatch-push', () => ({
  dispatchInternalPushCore: vi.fn(async () => ({
    perRecipient: [{ userId: 'user-a', outcome: 'delivered' as const }],
  })),
}));

const mockDispatchInternalPushCore = vi.mocked(dispatchInternalPushCore);

const TEST_INTERNAL_SECRET = 'test-internal-api-secret';

const validLowBalanceBody = {
  kind: 'low_balance' as const,
  recipientUserIds: ['user-a'],
  organizationId: 'org-1',
  organizationName: 'Acme Corp',
  minimumBalanceUsd: 10,
};

function dispatchRequest(options: {
  secret?: string | null;
  body?: unknown;
  rawBody?: string;
}): RequestInit {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (options.secret !== null && options.secret !== undefined) {
    headers['X-Internal-Secret'] = options.secret;
  } else if (options.secret === undefined) {
    // omit header
  }
  const body =
    options.rawBody !== undefined
      ? options.rawBody
      : JSON.stringify(options.body ?? validLowBalanceBody);
  return { method: 'POST', headers, body };
}

describe('POST /internal/v1/dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue(TEST_INTERNAL_SECRET);
    mockDispatchInternalPushCore.mockResolvedValue({
      perRecipient: [{ userId: 'user-a', outcome: 'delivered' }],
    });
  });

  it('returns 401 when X-Internal-Secret header is missing', async () => {
    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({ secret: null })
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('returns 401 when INTERNAL_API_SECRET binding is empty', async () => {
    vi.spyOn(env.INTERNAL_API_SECRET, 'get').mockResolvedValue('');

    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({ secret: TEST_INTERNAL_SECRET })
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('returns 401 when X-Internal-Secret is wrong (equal length)', async () => {
    // Same length as TEST_INTERNAL_SECRET so timingSafeEqual value-compare runs.
    const wrongEqualLength = 'x'.repeat(TEST_INTERNAL_SECRET.length);
    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({ secret: wrongEqualLength })
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('returns 401 when X-Internal-Secret is wrong (different length)', async () => {
    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({ secret: 'wrong-secret' })
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('returns 400 when body is malformed JSON', async () => {
    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({
        secret: TEST_INTERNAL_SECRET,
        rawBody: '{not-valid-json',
      })
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('returns 413 for an oversized body, declared or streamed', async () => {
    const rawBody = JSON.stringify({ ...validLowBalanceBody, padding: 'x'.repeat(1024 * 1024) });
    const declared = dispatchRequest({ secret: TEST_INTERNAL_SECRET, rawBody });
    const streamed = { ...declared, body: new Blob([rawBody]).stream() };

    for (const init of [declared, streamed]) {
      const res = await SELF.fetch('https://example.com/internal/v1/dispatch', init);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'Body too large' });
    }
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('returns 400 when body fails internalDispatchRequestSchema', async () => {
    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({
        secret: TEST_INTERNAL_SECRET,
        body: { kind: 'low_balance' },
      })
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();
  });

  it('refuses a spend alert whose scope and organizationId disagree at the route', async () => {
    const alert = {
      kind: 'spend_alert' as const,
      recipientUserIds: ['user-a'],
      alertKind: 'threshold' as const,
      scopeName: 'Acme Corp',
      amountUsd: 12,
      thresholdUsd: 10,
      dedupeKey: 'org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
    };
    const disagreeing = [
      { ...alert, scope: 'organization' },
      { ...alert, scope: 'personal', organizationId: 'org-1' },
    ];

    for (const body of disagreeing) {
      const res = await SELF.fetch(
        'https://example.com/internal/v1/dispatch',
        dispatchRequest({ secret: TEST_INTERNAL_SECRET, body })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid body' });
    }
    expect(mockDispatchInternalPushCore).not.toHaveBeenCalled();

    const accepted = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({
        secret: TEST_INTERNAL_SECRET,
        body: { ...alert, scope: 'organization', organizationId: 'org-1' },
      })
    );
    expect(accepted.status).toBe(200);
    expect(mockDispatchInternalPushCore).toHaveBeenCalledTimes(1);
  });

  it('returns 2xx and invokes dispatch core with the parsed request', async () => {
    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({ secret: TEST_INTERNAL_SECRET, body: validLowBalanceBody })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      perRecipient: [{ userId: 'user-a', outcome: 'delivered' }],
    });
    expect(mockDispatchInternalPushCore).toHaveBeenCalledTimes(1);
    expect(mockDispatchInternalPushCore).toHaveBeenCalledWith(
      validLowBalanceBody,
      expect.objectContaining({
        getRecipientDOStub: expect.any(Function),
        readPreferencesBatch: expect.any(Function),
      })
    );
  });

  it('logs failed recipients with the caller-supplied dispatch id and no recipient ids', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockDispatchInternalPushCore.mockResolvedValue({
      perRecipient: [
        { userId: 'user-a', outcome: 'delivered' },
        { userId: 'user-b', outcome: 'failed', reason: 'expo_ticket_rejected' },
      ],
    });

    const res = await SELF.fetch('https://example.com/internal/v1/dispatch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Internal-Secret': TEST_INTERNAL_SECRET,
        'X-Dispatch-Id': 'dispatch-123',
      },
      body: JSON.stringify(validLowBalanceBody),
    });

    expect(res.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith('Internal dispatch completed with failed recipients', {
      dispatchId: 'dispatch-123',
      kind: 'low_balance',
      failedRecipients: 1,
      totalRecipients: 2,
    });
    warnSpy.mockRestore();
  });

  it('does not log when every recipient succeeded', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await SELF.fetch(
      'https://example.com/internal/v1/dispatch',
      dispatchRequest({ secret: TEST_INTERNAL_SECRET, body: validLowBalanceBody })
    );

    expect(res.status).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
