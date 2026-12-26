import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionAccess from '../../session-access.js';
import type * as QueueMessage from '../../session/queue-message.js';
import type * as BalanceValidation from '../../balance-validation.js';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { createMessageId } from '../../shared/message-id.js';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from '../../hono-context.js';
import type { Env, TRPCContext } from '../../types.js';

type LogEntry = {
  event?: string;
  reason?: string;
  tags?: Record<string, unknown>;
  [key: string]: unknown;
};

async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: LogEntry[] }> {
  const logs: LogEntry[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((entry: unknown) => {
    logs.push(entry as LogEntry);
  });
  try {
    return { result: await run(), logs };
  } finally {
    spy.mockRestore();
  }
}

const { sessionAccess, queuePrompt, resolveRoot, getTurnResult, validateBalance } = vi.hoisted(
  () => ({
    sessionAccess: vi.fn(),
    queuePrompt: vi.fn(),
    resolveRoot: vi.fn(),
    getTurnResult: vi.fn(),
    validateBalance: vi.fn(),
  })
);

vi.mock('../../session-access.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionAccess>()),
  requireCurrentSessionAccess: sessionAccess,
}));
vi.mock('../../session/queue-message.js', async importOriginal => ({
  ...(await importOriginal<typeof QueueMessage>()),
  preflightAndQueuePromptMessage: queuePrompt,
}));
vi.mock('../../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidation>()),
  validateBalanceOnly: validateBalance,
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper: vi.fn(async () => ({ pepper: null, blocked: false })),
}));

const { authMiddleware } = await import('../../middleware/auth.js');
const { balanceMiddleware } = await import('../../middleware/balance.js');
const { appRouter } = await import('../../router.js');
const { createTrpcContext } = await import('../../trpc-context.js');

const fixture = createUtsFixture();
const userId = 'hosted-cli-user';
const otherUserId = 'other-user';
const organizationId = '11111111-1111-4111-8111-111111111111';
const personalSessionId = 'workspace_77777777-7777-4777-8777-777777777777';
const organizationSessionId = 'workspace_88888888-8888-4888-8888-888888888888';
const otherSessionId = 'workspace_99999999-9999-4999-8999-999999999999';
const personalKiloSessionId = 'ses_12345678901234567890123456';
const organizationKiloSessionId = 'ses_52345678901234567890123456';
// Generated at run time so no fixed credential-shaped identifier is stored in the test.
const personalMessageId = createMessageId(1);
const exactMessageId = createMessageId(2);

type SessionRow = { kiloUserId: string; kiloSessionId: string; organizationId: string | null };
const sessions = new Map<string, SessionRow>();

const latestTurn = {
  cloudAgentSessionId: personalSessionId,
  messageId: personalMessageId,
  status: 'queued' as const,
  createdAt: 1,
  queuedAt: 1,
};

const exactTurn = {
  cloudAgentSessionId: personalSessionId,
  messageId: exactMessageId,
  status: 'completed' as const,
  createdAt: 1,
  terminalAt: 2,
};

const sendAck = {
  cloudAgentSessionId: personalSessionId,
  status: 'started' as const,
  streamUrl: `/stream?cloudAgentSessionId=${personalSessionId}`,
  messageId: personalMessageId,
  delivery: 'queued' as const,
};

async function mint(scope: 'read' | 'write' | 'delete', org?: string) {
  return (await fixture).mint({
    aud: 'cloud-agent-next',
    scope: `cloud-agent-next:sessions.${scope}`,
    sub: userId,
    client_id: 'kilo-cli',
    ...(org === undefined ? {} : { org }),
  });
}

async function app() {
  const server = new Hono<HonoContext>();
  server.use('/trpc/*', authMiddleware);
  server.use('/trpc/*', balanceMiddleware);
  server.use(
    '/trpc/*',
    trpcServer({ router: appRouter, endpoint: '/trpc', createContext: createTrpcContext })
  );
  return server;
}

async function env(overrides: Partial<Env> = {}) {
  return {
    NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    ENVIRONMENT: 'development',
    UTS_FEED: (await fixture).feed,
    KILOCODE_BACKEND_BASE_URL: 'https://web.test',
    SESSION_INGEST: { resolveTenantCloudAgentRootSession: resolveRoot },
    SANDBOX_SESSION: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ getTurnResult })),
    },
    ...overrides,
  } as unknown as Env;
}

function turnUrl(input: object) {
  return `/trpc/getHostedTurnResult?input=${encodeURIComponent(JSON.stringify(input))}`;
}

async function sendTurn(token: string, sessionId: string, org?: string) {
  return (await app()).request(
    '/trpc/send',
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(org === undefined ? {} : { 'x-kilocode-organizationid': org }),
      },
      body: JSON.stringify({ cloudAgentSessionId: sessionId, message: { prompt: 'follow up' } }),
    },
    await env()
  );
}

async function getTurn(token: string, input: object, org?: string) {
  return (await app()).request(
    turnUrl(input),
    {
      headers: {
        authorization: `Bearer ${token}`,
        ...(org === undefined ? {} : { 'x-kilocode-organizationid': org }),
      },
    },
    await env()
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sessions.clear();
  sessions.set(personalSessionId, {
    kiloUserId: userId,
    kiloSessionId: personalKiloSessionId,
    organizationId: null,
  });
  sessions.set(organizationSessionId, {
    kiloUserId: userId,
    kiloSessionId: organizationKiloSessionId,
    organizationId,
  });
  sessions.set(otherSessionId, {
    kiloUserId: otherUserId,
    kiloSessionId: 'ses_42345678901234567890123456',
    organizationId: null,
  });
  sessionAccess.mockImplementation(
    async (request: {
      kiloUserId: string;
      cloudAgentSessionId: string;
      expectedOrganizationId?: string | null;
    }) => {
      const session = sessions.get(request.cloudAgentSessionId);
      if (!session || session.kiloUserId !== request.kiloUserId) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      if (
        request.expectedOrganizationId !== undefined &&
        session.organizationId !== request.expectedOrganizationId
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      return { kiloSessionId: session.kiloSessionId, organizationId: session.organizationId };
    }
  );
  resolveRoot.mockImplementation(
    async (tenantOrganizationId: string | null, params: { kiloSessionId: string }) => {
      if (params.kiloSessionId === personalKiloSessionId && tenantOrganizationId === null) {
        return { cloudAgentSessionId: personalSessionId };
      }
      if (
        params.kiloSessionId === organizationKiloSessionId &&
        tenantOrganizationId === organizationId
      ) {
        return { cloudAgentSessionId: organizationSessionId };
      }
      return null;
    }
  );
  queuePrompt.mockResolvedValue(sendAck);
  validateBalance.mockResolvedValue({ success: true });
  getTurnResult.mockImplementation(async (messageId?: string) => ({
    type: 'found',
    result: messageId === exactMessageId ? exactTurn : latestTurn,
  }));
});

describe('hosted CLI send', () => {
  it('admits a personal write and queues it for the current owner', async () => {
    const response = await sendTurn(await mint('write'), personalSessionId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: { data: { messageId: personalMessageId } },
    });
    expect(queuePrompt).toHaveBeenCalledOnce();
    expect(queuePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: personalSessionId }),
      expect.objectContaining({ userId }),
      'send'
    );
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({ kiloUserId: userId, expectedOrganizationId: null })
    );
  });

  it('refuses a read-scope token before any queue write', async () => {
    const response = await sendTurn(await mint('read'), personalSessionId);
    expect(response.status).toBe(403);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('refuses an organization-bound token and an organization request before any queue write', async () => {
    for (const response of [
      await sendTurn(await mint('write', organizationId), personalSessionId),
      await sendTurn(await mint('write'), personalSessionId, organizationId),
    ]) {
      expect(response.status).toBe(403);
    }
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('refuses another owner and a same-owner organization session before any queue write', async () => {
    for (const sessionId of [otherSessionId, organizationSessionId]) {
      const response = await sendTurn(await mint('write'), sessionId);
      expect(response.status, sessionId).toBe(403);
    }
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('logs the handler refusal before adding request identifiers', async () => {
    sessionAccess
      .mockResolvedValueOnce({ kiloSessionId: personalKiloSessionId, organizationId: null })
      .mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
      );
    const token = await mint('write');
    const { result: response, logs } = await captureLogs(() => sendTurn(token, personalSessionId));
    expect(response.status).toBe(403);
    expect(queuePrompt).not.toHaveBeenCalled();
    const refusal = logs.find(entry => entry.event === 'cloud_agent_next_hosted_cli_send_refused');
    expect(refusal).toMatchObject({ reason: 'session_access_denied' });
    expect(refusal?.tags).toMatchObject({ source: 'send' });
    expect(refusal?.tags?.userId).toBeUndefined();
    expect(refusal?.tags?.sessionId).toBeUndefined();
    const serialized = JSON.stringify(refusal);
    expect(serialized).not.toContain(userId);
    expect(serialized).not.toContain(personalSessionId);
    expect(serialized).not.toContain(personalKiloSessionId);
  });

  it('counts a hosted queue refusal without request identifiers', async () => {
    queuePrompt.mockRejectedValueOnce(
      new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Queue full' })
    );
    const token = await mint('write');
    const { result: response, logs } = await captureLogs(() => sendTurn(token, personalSessionId));
    expect(response.status).toBe(429);
    const refusal = logs.find(
      entry =>
        entry.event === 'cloud_agent_next_hosted_cli_send_refused' &&
        entry.reason === 'queue_admission_refused'
    );
    expect(refusal).toBeDefined();
    expect(JSON.stringify(refusal)).not.toContain(userId);
    expect(JSON.stringify(refusal)).not.toContain(personalSessionId);
  });
});

describe('hosted turn result', () => {
  it('resolves a ses_ web ID under the personal tenant and returns the latest queued turn', async () => {
    const response = await getTurn(await mint('read'), { sessionId: personalKiloSessionId });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: { data: { cloudAgentSessionId: personalSessionId, turn: latestTurn } },
    });
    expect(resolveRoot).toHaveBeenCalledWith(null, {
      kiloUserId: userId,
      kiloSessionId: personalKiloSessionId,
    });
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: userId,
        cloudAgentSessionId: personalSessionId,
        expectedOrganizationId: null,
      })
    );
    expect(getTurnResult).toHaveBeenCalledWith(undefined);
  });

  it('reads a workspace_ ID directly and returns the exact named turn', async () => {
    const response = await getTurn(await mint('read'), {
      sessionId: personalSessionId,
      messageId: exactMessageId,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: { data: { cloudAgentSessionId: personalSessionId, turn: exactTurn } },
    });
    expect(resolveRoot).not.toHaveBeenCalled();
    expect(getTurnResult).toHaveBeenCalledWith(exactMessageId);
  });

  it('returns a clear no-turn result for an empty session', async () => {
    getTurnResult.mockResolvedValueOnce({ type: 'no-turn' });
    const response = await getTurn(await mint('read'), { sessionId: personalSessionId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { data: { cloudAgentSessionId: personalSessionId, turn: null } },
    });
  });

  it('refuses a write-scope token before any result read', async () => {
    const response = await getTurn(await mint('write'), { sessionId: personalSessionId });
    expect(response.status).toBe(403);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getTurnResult).not.toHaveBeenCalled();
  });

  it('refuses an organization request before any result read', async () => {
    const response = await getTurn(
      await mint('read'),
      { sessionId: personalSessionId },
      organizationId
    );
    expect(response.status).toBe(403);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getTurnResult).not.toHaveBeenCalled();
  });

  it('refuses another owner and a same-owner organization session before any result read', async () => {
    for (const sessionId of [otherSessionId, organizationSessionId]) {
      const response = await getTurn(await mint('read'), { sessionId });
      expect(response.status, sessionId).toBe(403);
    }
    expect(getTurnResult).not.toHaveBeenCalled();
  });

  it('returns not found for an unknown ses_ root before any result read', async () => {
    const response = await getTurn(await mint('read'), {
      sessionId: 'ses_92345678901234567890123456',
    });
    expect(response.status).toBe(404);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getTurnResult).not.toHaveBeenCalled();
  });

  it('does not resolve a same-owner organization ses_ root under the personal tenant', async () => {
    const response = await getTurn(await mint('read'), { sessionId: organizationKiloSessionId });
    expect(response.status).toBe(404);
    expect(resolveRoot).toHaveBeenCalledWith(null, {
      kiloUserId: userId,
      kiloSessionId: organizationKiloSessionId,
    });
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getTurnResult).not.toHaveBeenCalled();
  });

  it('returns not found for an unknown exact message', async () => {
    getTurnResult.mockResolvedValueOnce({ type: 'message-not-found' });
    const response = await getTurn(await mint('read'), {
      sessionId: personalSessionId,
      messageId: exactMessageId,
    });
    expect(response.status).toBe(404);
  });

  it('counts a durable object read failure without request identifiers', async () => {
    getTurnResult.mockRejectedValueOnce(new Error('durable object unavailable'));
    const token = await mint('read');
    const { result: response, logs } = await captureLogs(() =>
      getTurn(token, { sessionId: personalSessionId })
    );
    expect(response.status).toBe(500);
    const failed = logs.find(
      entry =>
        entry.event === 'cloud_agent_next_hosted_turn_result_failed' &&
        entry.reason === 'session_read_failed'
    );
    expect(failed).toBeDefined();
    expect(JSON.stringify(failed)).not.toContain(personalSessionId);
  });

  it('counts a hosted authentication outage without a raw path', async () => {
    vi.mocked(findKiloUserPepper).mockRejectedValueOnce(new Error('database unavailable'));
    const token = await mint('read');
    const { result: response, logs } = await captureLogs(() =>
      getTurn(token, { sessionId: personalSessionId })
    );
    expect(response.status).toBe(503);
    const failed = logs.find(entry => entry.event === 'cloud_agent_next_hosted_cli_auth_failed');
    expect(failed).toMatchObject({
      reason: 'credential_exchange_failed',
      tags: { path: 'GET /trpc/getHostedTurnResult' },
    });
    expect(JSON.stringify(failed)).not.toContain(personalSessionId);
  });

  it('counts a blocked hosted account without changing the status', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce({ pepper: null, blocked: true });
    const token = await mint('read');
    const { result: response, logs } = await captureLogs(() =>
      getTurn(token, { sessionId: personalSessionId })
    );
    expect(response.status).toBe(401);
    const failed = logs.find(entry => entry.event === 'cloud_agent_next_hosted_cli_auth_failed');
    expect(failed).toMatchObject({ reason: 'account_unavailable' });
  });

  it('counts an empty signing secret without changing the status', async () => {
    const token = await mint('read');
    const { result: response, logs } = await captureLogs(async () =>
      (await app()).request(
        turnUrl({ sessionId: personalSessionId }),
        { headers: { authorization: `Bearer ${token}` } },
        await env({
          NEXTAUTH_SECRET: { get: async () => undefined },
        } as unknown as Partial<Env>)
      )
    );
    expect(response.status).toBe(503);
    const failed = logs.find(entry => entry.event === 'cloud_agent_next_hosted_cli_auth_failed');
    expect(failed).toMatchObject({ reason: 'signing_secret_unavailable' });
  });
});

describe('hosted turn result personal legacy credential', () => {
  function legacyContext(env: Env, overrides: Partial<TRPCContext> = {}): TRPCContext {
    return {
      env,
      userId,
      authToken: 'legacy-personal-token',
      request: new Request('https://worker.test/trpc/getHostedTurnResult'),
      ...overrides,
    };
  }

  it('accepts an unbound personal legacy credential and binds it to the personal tenant', async () => {
    const caller = appRouter.createCaller(legacyContext(await env()));

    await expect(
      caller.getHostedTurnResult({ sessionId: personalKiloSessionId })
    ).resolves.toMatchObject({ cloudAgentSessionId: personalSessionId, turn: latestTurn });
    expect(resolveRoot).toHaveBeenCalledWith(null, {
      kiloUserId: userId,
      kiloSessionId: personalKiloSessionId,
    });
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: userId,
        cloudAgentSessionId: personalSessionId,
        expectedOrganizationId: null,
      })
    );
  });

  it('refuses organization-bound legacy credentials before resolving the session', async () => {
    const caller = appRouter.createCaller(
      legacyContext(await env(), { legacyTokenOrganizationId: organizationId })
    );

    await expect(
      caller.getHostedTurnResult({ sessionId: personalKiloSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Personal credential required' });
    expect(resolveRoot).not.toHaveBeenCalled();
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it('refuses bot credentials before reading a session', async () => {
    const caller = appRouter.createCaller(
      legacyContext(await env(), { botId: 'bot-hosted-turn-result' })
    );

    await expect(
      caller.getHostedTurnResult({ sessionId: personalKiloSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Session access denied' });
    expect(resolveRoot).not.toHaveBeenCalled();
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it('refuses delegated Cloud Agent authority before reading a session', async () => {
    const caller = appRouter.createCaller(
      legacyContext(await env(), {
        cloudAgentAuthority: {
          version: 1,
          ownerId: userId,
          parentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
          organizationId,
          authorizationId: '00000000-0000-4000-8000-000000000002',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
      })
    );

    await expect(
      caller.getHostedTurnResult({ sessionId: personalKiloSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(resolveRoot).not.toHaveBeenCalled();
    expect(sessionAccess).not.toHaveBeenCalled();
  });

  it('keeps a personal legacy credential from reading a same-owner organization session', async () => {
    const caller = appRouter.createCaller(legacyContext(await env()));

    await expect(
      caller.getHostedTurnResult({ sessionId: organizationSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudAgentSessionId: organizationSessionId,
        expectedOrganizationId: null,
      })
    );
    expect(getTurnResult).not.toHaveBeenCalled();
  });
});
