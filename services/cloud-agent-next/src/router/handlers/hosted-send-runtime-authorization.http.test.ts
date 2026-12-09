import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionAccess from '../../session-access.js';
import type * as BalanceValidation from '../../balance-validation.js';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from '../../hono-context.js';
import type { Env } from '../../types.js';

const { sendRpc } = vi.hoisted(() => ({ sendRpc: vi.fn() }));

vi.mock('../../session/model-preflight.js', () => ({
  preflightSessionRuntime: vi.fn(async () => undefined),
  preflightExistingPromptModel: vi.fn(async () => undefined),
}));
vi.mock('../../session-access.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionAccess>()),
  requireCurrentSessionAccess: vi.fn(async () => ({
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: null,
  })),
}));
vi.mock('../../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidation>()),
  validateBalanceOnly: vi.fn(async () => ({ success: true })),
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper: vi.fn(async () => ({ pepper: null, blocked: false })),
}));

const { authMiddleware } = await import('../../middleware/auth.js');
const { balanceMiddleware } = await import('../../middleware/balance.js');
const { appRouter } = await import('../../router.js');
const { createTrpcContext } = await import('../../trpc-context.js');
const { requireCurrentSessionAccess } = await import('../../session-access.js');
const { preflightSessionRuntime } = await import('../../session/model-preflight.js');

const fixture = createUtsFixture();
const userId = 'hosted-cli-user';
const sessionId = 'workspace_77777777-7777-4777-8777-777777777777';

beforeEach(() => {
  vi.clearAllMocks();
});

async function mint() {
  return (await fixture).mint({
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:sessions.write',
    sub: userId,
    client_id: 'kilo-cli',
  });
}

async function testEnv(): Promise<Env> {
  return {
    NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    ENVIRONMENT: 'development',
    UTS_FEED: (await fixture).feed,
    KILOCODE_BACKEND_BASE_URL: 'https://web.test',
    SANDBOX_SESSION: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({
        getRuntimeAuthorizationStatus: vi.fn(async () => ({ state: 'revoked' })),
        send: sendRpc,
      })),
    },
  } as unknown as Env;
}

async function send(token: string): Promise<Response> {
  const app = new Hono<HonoContext>();
  app.use('/trpc/*', authMiddleware);
  app.use('/trpc/*', balanceMiddleware);
  app.use(
    '/trpc/*',
    trpcServer({ router: appRouter, endpoint: '/trpc', createContext: createTrpcContext })
  );
  return app.request(
    '/trpc/send',
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cloudAgentSessionId: sessionId,
        message: { prompt: 'follow up' },
      }),
    },
    await testEnv()
  );
}

async function captureLogs(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const logs: Record<string, unknown>[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((entry: unknown) => {
    logs.push(entry as Record<string, unknown>);
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return logs;
}

function hostedEvents(logs: Record<string, unknown>[]): Record<string, unknown>[] {
  return logs.filter(
    entry => typeof entry.event === 'string' && entry.event.startsWith('cloud_agent_next_hosted_')
  );
}

describe('hosted send before runtime authorization', () => {
  it('returns 403, writes nothing, and emits one identifier-free hosted refusal', async () => {
    const logs = await captureLogs(async () => {
      const response = await send(await mint());
      expect(response.status).toBe(403);
    });
    expect(sendRpc).not.toHaveBeenCalled();
    const hosted = hostedEvents(logs);
    expect(hosted).toHaveLength(1);
    expect(hosted[0]).toMatchObject({
      event: 'cloud_agent_next_hosted_cli_send_refused',
      reason: 'queue_admission_refused',
    });
    expect(JSON.stringify(hosted[0])).not.toContain(sessionId);
  });

  it('keeps the shared runtime-authorization diagnostic on the owner session', async () => {
    const token = await mint();
    const logs = await captureLogs(() => send(token));
    const shared = logs.find(entry => entry.reason === 'stored_authorization_revoked');
    expect(shared).toMatchObject({ sessionId, stage: 'preflight' });
    expect(hostedEvents(logs)).toHaveLength(1);
  });

  it('refuses another owner before the runtime-authorization preflight', async () => {
    vi.mocked(requireCurrentSessionAccess).mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const response = await send(await mint());
    expect(response.status).toBe(403);
    expect(preflightSessionRuntime).not.toHaveBeenCalled();
    expect(sendRpc).not.toHaveBeenCalled();
  });

  it('refuses a same-owner organization session before the runtime-authorization preflight', async () => {
    vi.mocked(requireCurrentSessionAccess).mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const response = await send(await mint());
    expect(response.status).toBe(403);
    expect(preflightSessionRuntime).not.toHaveBeenCalled();
    expect(sendRpc).not.toHaveBeenCalled();
  });
});
