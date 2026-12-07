import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { describe, expect, it, vi } from 'vitest';
import type * as SessionAccess from '../../session-access.js';
import type * as BalanceValidation from '../../balance-validation.js';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from '../../hono-context.js';
import type { Env } from '../../types.js';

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

const fixture = createUtsFixture();
const userId = 'hosted-cli-user';
const sessionId = 'workspace_77777777-7777-4777-8777-777777777777';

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

describe('hosted send with revoked runtime authorization', () => {
  it('returns 403 and emits only identifier-free diagnostics', async () => {
    const logs: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((entry: unknown) => {
      logs.push(entry as Record<string, unknown>);
    });
    let response: Response;
    try {
      response = await send(await mint());
    } finally {
      spy.mockRestore();
    }
    expect(response.status).toBe(403);
    const refused = logs.find(
      entry =>
        entry.event === 'cloud_agent_next_hosted_cli_send_refused' &&
        entry.reason === 'stored_authorization_revoked'
    );
    expect(refused).toBeDefined();
    expect(refused).toMatchObject({ stage: 'preflight' });
    expect(JSON.stringify(logs)).not.toContain(sessionId);
    expect(JSON.stringify(logs)).not.toContain('ses_12345678901234567890123456');
  });
});
