import { STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION } from '@kilocode/sts-contracts';
import { BotRuntimeSessionIdSchema } from '@kilocode/uts-contracts';
import { WEB_PRODUCTION_ORIGINS } from '@kilocode/worker-utils/web-internal-credential';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from './types.js';
import {
  BOT_SESSION_ID,
  authorizeBotSession,
  botReservationSchema,
  type BotGrantBinding,
} from './bot-work-grant.js';

const readStsToken = vi.hoisted(() => vi.fn());
vi.mock(import('@kilocode/worker-utils/sts-sender'), async importOriginal => ({
  ...(await importOriginal()),
  readStsToken,
}));

const source = {
  scope: 'cloud-agent-next:webhook.personal.execute',
  subject: 'user-id',
  organizationId: null,
  grantId: '11111111-1111-4111-8111-111111111111',
  requestId: '22222222-2222-4222-8222-222222222222',
  target: 'user/user-id/trigger-id',
} as BotGrantBinding;
const sessionId = 'workspace_33333333-3333-4333-8333-33333333333a';
const dispatch = { source, cloudAgentSessionId: sessionId, phase: 'prepare' };

function envWith(sts: unknown, allowed: boolean) {
  const authorizeDispatch = vi.fn(async () => allowed);
  // Only the bindings the webhook admission branch reads; ENVIRONMENT 'test' stops the
  // request before the later UTS call so each test observes the dispatch alone.
  const env = {
    ENVIRONMENT: 'test',
    STS: sts,
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    WEBHOOK_RUNTIME_ADMISSION: { authorizeDispatch },
  } as unknown as Env;
  return { env, authorizeDispatch };
}

function productionEnv(authorizeDispatch: unknown) {
  return {
    ENVIRONMENT: 'production',
    KILOCODE_BACKEND_BASE_URL: WEB_PRODUCTION_ORIGINS[0],
    STS: { mintTokens: vi.fn() },
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    WEBHOOK_RUNTIME_ADMISSION: { authorizeDispatch },
  } as unknown as Env;
}

beforeEach(() => readStsToken.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe('bot session id contract', () => {
  it('reuses the canonical lowercase bot session and link schemas', () => {
    expect(BOT_SESSION_ID).toBe(BotRuntimeSessionIdSchema);
    expect(BOT_SESSION_ID.safeParse(sessionId).success).toBe(true);
    const uppercaseSession = `workspace_${sessionId.slice('workspace_'.length).toUpperCase()}`;
    expect(BOT_SESSION_ID.safeParse(uppercaseSession).success).toBe(false);
    const reservation = {
      binding: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: 'user-id',
        target: 'installation:22222222-2222-4222-8222-222222222222',
        organizationId: null,
        purpose: 'slack-bot',
      },
      sessionId,
      deadline: 1,
      kiloSessionId: 'kilo-session',
      initialMessageId: 'initial-message',
      intentFingerprint: 'a'.repeat(64),
    };
    expect(botReservationSchema.safeParse(reservation).success).toBe(true);
    expect(
      botReservationSchema.safeParse({ ...reservation, sessionId: uppercaseSession }).success
    ).toBe(false);
    expect(
      botReservationSchema.safeParse({
        ...reservation,
        binding: {
          ...reservation.binding,
          target: 'installation:22222222-2222-4222-8222-22222222222A',
        },
      }).success
    ).toBe(false);
  });
});

describe('webhook runtime admission sender', () => {
  it('passes the minted STS token to authorizeDispatch', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'webhook-admission-token' });
    const sts = { mintTokens: vi.fn() };
    const { env, authorizeDispatch } = envWith(sts, true);
    const ctx = { waitUntil: vi.fn() };

    await expect(
      authorizeBotSession({ env, ctx, binding: source, sessionId, phase: 'prepare' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(readStsToken).toHaveBeenCalledWith(
      sts,
      STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
      ctx,
      expect.objectContaining({ brokerProof: expect.anything() })
    );
    expect(authorizeDispatch).toHaveBeenCalledExactlyOnceWith(dispatch, 'webhook-admission-token');
  });

  it('refuses a denied dispatch with the token attached', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'webhook-admission-token' });
    const { env, authorizeDispatch } = envWith({ mintTokens: vi.fn() }, false);

    await expect(
      authorizeBotSession({ env, binding: source, sessionId, phase: 'prepare' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(authorizeDispatch).toHaveBeenCalledExactlyOnceWith(dispatch, 'webhook-admission-token');
  });

  it('fails unavailable without dispatching when the token cannot be minted', async () => {
    readStsToken.mockResolvedValue({ kind: 'unavailable', reason: 'token_unavailable' });
    const { env, authorizeDispatch } = envWith({ mintTokens: vi.fn() }, true);

    await expect(
      authorizeBotSession({ env, binding: source, sessionId, phase: 'prepare' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(authorizeDispatch).not.toHaveBeenCalled();
  });

  it('dispatches without auth when no STS binding is configured', async () => {
    const { env, authorizeDispatch } = envWith(undefined, true);

    await expect(
      authorizeBotSession({ env, binding: source, sessionId, phase: 'prepare' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(readStsToken).not.toHaveBeenCalled();
    expect(authorizeDispatch).toHaveBeenCalledExactlyOnceWith(dispatch, undefined);
  });

  it('starts the web admission request concurrently with webhook dispatch', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'admission-token' });
    let resolveDispatch!: (allowed: boolean) => void;
    const authorizeDispatch = vi.fn(
      () => new Promise<boolean>(resolve => (resolveDispatch = resolve))
    );
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => (resolveFetch = resolve)));
    vi.stubGlobal('fetch', fetchMock);
    const env = productionEnv(authorizeDispatch);

    const promise = authorizeBotSession({ env, binding: source, sessionId, phase: 'prepare' });
    try {
      await vi.waitFor(
        () => {
          expect(authorizeDispatch).toHaveBeenCalled();
          expect(fetchMock).toHaveBeenCalled();
        },
        { timeout: 200 }
      );
    } finally {
      resolveDispatch(true);
      resolveFetch(new Response(null, { status: 204 }));
    }
    await expect(promise).resolves.toBeUndefined();
  });

  it('rejects a webhook denial without waiting for the web admission response', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'admission-token' });
    const authorizeDispatch = vi.fn(async () => false);
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => (resolveFetch = resolve)));
    vi.stubGlobal('fetch', fetchMock);
    const env = productionEnv(authorizeDispatch);

    await expect(
      authorizeBotSession({ env, binding: source, sessionId, phase: 'prepare' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchMock).toHaveBeenCalled();
    resolveFetch(new Response(null, { status: 403 }));
    await Promise.resolve();
  });

  it('keeps webhook denial precedence when the web admission rejects first', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'admission-token' });
    let resolveDispatch!: (allowed: boolean) => void;
    const authorizeDispatch = vi.fn(
      () => new Promise<boolean>(resolve => (resolveDispatch = resolve))
    );
    let rejectFetch!: (error: Error) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((_, reject) => (rejectFetch = reject)));
    vi.stubGlobal('fetch', fetchMock);
    const env = productionEnv(authorizeDispatch);

    const promise = authorizeBotSession({ env, binding: source, sessionId, phase: 'prepare' });
    promise.catch(() => {});
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 200 });
    rejectFetch(new Error('web unavailable'));
    await Promise.resolve();
    await Promise.resolve();
    resolveDispatch(false);

    await expect(promise).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
