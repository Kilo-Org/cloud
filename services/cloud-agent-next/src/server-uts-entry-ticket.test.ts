import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from './types.js';

const {
  consumeCloudAgentReportBatchMock,
  removeExpiredCloudAgentReportDataMock,
  requireCurrentSessionAccessMock,
} = vi.hoisted(() => ({
  consumeCloudAgentReportBatchMock: vi.fn().mockResolvedValue(undefined),
  removeExpiredCloudAgentReportDataMock: vi.fn().mockResolvedValue(undefined),
  requireCurrentSessionAccessMock: vi.fn(),
}));

vi.mock('./logger.js', () => {
  const logger = {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);

  return {
    logger,
    withLogTags: async (_tags: unknown, fn: () => Promise<void>) => fn(),
    WithLogTags: () => (_target: unknown, _propertyKey: string, descriptor: PropertyDescriptor) =>
      descriptor,
  };
});

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
}));

vi.mock('./byoc/vercel-runtime-identity.js', () => ({
  getVercelRuntimeIdentity: vi.fn().mockResolvedValue({
    wrapperVersion: 'test-wrapper',
    releasedAt: '2026-10-24',
    digest: 'test-runtime-digest',
  }),
}));

vi.mock('./router.js', () => ({
  appRouter: {},
}));

vi.mock('./callbacks/index.js', () => ({
  createCallbackQueueConsumer: vi.fn(),
}));

vi.mock('./telemetry/report-consumer.js', () => ({
  CLOUD_AGENT_REPORT_QUEUE_NAMES: new Set([
    'cloud-agent-next-report-queue',
    'cloud-agent-next-report-queue-dev',
    'cloud-agent-next-report-queue-test',
  ]),
  consumeCloudAgentReportBatch: consumeCloudAgentReportBatchMock,
  removeExpiredCloudAgentReportData: removeExpiredCloudAgentReportDataMock,
}));

vi.mock(import('./middleware/auth.js'), async importOriginal => ({
  ...(await importOriginal()),
  authMiddleware: vi.fn(),
}));

vi.mock('./middleware/balance.js', () => ({
  balanceMiddleware: vi.fn(),
}));

vi.mock('./session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
  projectSessionAccessHttpError: (error: unknown) =>
    new Response(
      error instanceof Error && 'code' in error && error.code === 'FORBIDDEN'
        ? 'Session access denied'
        : 'Session access is temporarily unavailable',
      {
        status: error instanceof Error && 'code' in error && error.code === 'FORBIDDEN' ? 403 : 503,
      }
    ),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ api_token_pepper: null, blocked_reason: null }],
        }),
      }),
    }),
  }),
}));

const { default: worker } = await import('./server.js');

const SESSION = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_SESSION = 'workspace_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ORG = '11111111-1111-4111-8111-111111111111';

type Stored = {
  audience: string;
  purpose: string;
  resource: string;
  sub: string;
  org?: string;
  sourceExpiresAt?: number;
  live: boolean;
  consumed: boolean;
};

/**
 * The UTS `TicketRedeemer` contract: a ticket redeems once, only for the audience, purpose and
 * resource it was minted for, while its source session is live; a mismatch leaves it usable.
 */
function fakeRedeemer() {
  const tickets = new Map<string, Stored>();
  const redeem = vi.fn(
    async (
      ticket: string,
      audience: string,
      purpose: string,
      resource: string | null,
      includeSourceExpiry?: boolean
    ) => {
      const stored = tickets.get(ticket);
      if (
        !stored ||
        stored.consumed ||
        !stored.live ||
        stored.audience !== audience ||
        stored.purpose !== purpose ||
        stored.resource !== resource
      ) {
        return { status: 'invalid_ticket' };
      }
      stored.consumed = true;
      return {
        status: 'redeemed',
        redemption: {
          sub: stored.sub,
          sid: '22222222-2222-4222-8222-222222222222',
          client_id: 'kilo-web',
          purpose: stored.purpose,
          audience: stored.audience,
          resource: stored.resource,
          ...(stored.org ? { org: stored.org } : {}),
          ...(includeSourceExpiry && stored.sourceExpiresAt !== undefined
            ? { sourceExpiresAt: stored.sourceExpiresAt }
            : {}),
        },
      };
    }
  );
  let next = 0;
  function mint(ticket: Omit<Stored, 'live' | 'consumed' | 'sub'> & { sub?: string }): string {
    next += 1;
    const value = `${'A'.repeat(41)}${String(next).padStart(2, '0')}`;
    tickets.set(value, { sub: 'user-1', live: true, consumed: false, ...ticket });
    return value;
  }
  return { binding: { redeem }, redeem, mint, tickets };
}

function createEnv() {
  const redeemer = fakeRedeemer();
  const doFetch = vi.fn().mockResolvedValue(new Response('ok'));
  const env = {
    NEXTAUTH_SECRET: 'test-secret',
    SandboxContainment: {},
    SandboxSmallContainment: {},
    HYPERDRIVE: { connectionString: 'postgres://test' },
    STREAM_TICKET_NONCE_DO: { idFromName: vi.fn(), get: vi.fn() },
    SANDBOX_CONTROL: { getByName: vi.fn() },
    SANDBOX_SESSION: {
      idFromName: vi.fn().mockReturnValue('registered-session'),
      get: vi.fn().mockReturnValue({ fetch: doFetch }),
    },
    UTS_TICKET_REDEEMER: redeemer.binding,
  };
  return { env, redeemer, doFetch };
}

function fetchWorker(request: Request, env: object): Promise<Response> | Response {
  return worker.fetch(request, env as unknown as Env, {} as ExecutionContext);
}

function streamRequest(ticket: string, sessionId = SESSION): Request {
  return new Request(
    `http://worker.test/stream?cloudAgentSessionId=${sessionId}&ticket=${encodeURIComponent(ticket)}`,
    { headers: { Upgrade: 'websocket' } }
  );
}

function terminalRequest(ticket: string, ptyId = 'pty_1', sessionId = SESSION): Request {
  return new Request(
    `http://worker.test/terminal?cloudAgentSessionId=${sessionId}&ptyId=${ptyId}&ticket=${encodeURIComponent(ticket)}`,
    { headers: { Upgrade: 'websocket' } }
  );
}

const streamTarget = {
  audience: 'cloud-agent-stream',
  purpose: 'stream',
  resource: `stream:${SESSION}`,
};
const terminalTarget = {
  audience: 'cloud-agent-terminal',
  purpose: 'terminal',
  resource: `terminal:${SESSION}:pty_1`,
};

beforeEach(() => {
  requireCurrentSessionAccessMock.mockReset().mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: null,
  });
});

describe('UTS stream and terminal entry tickets', () => {
  it('opens the stream once for the redeemed account and organization', async () => {
    const { env, redeemer, doFetch } = createEnv();
    const sourceExpiresAt = Math.floor(Date.now() / 1000) + 90;
    const ticket = redeemer.mint({ ...streamTarget, org: ORG, sourceExpiresAt });
    expect((await fetchWorker(streamRequest(ticket), env)).status).toBe(200);
    expect(redeemer.redeem).toHaveBeenCalledWith(
      ticket,
      'cloud-agent-stream',
      'stream',
      `stream:${SESSION}`,
      true
    );
    expect(doFetch.mock.calls[0][0].headers.get('x-kilo-uts-expires-at')).toBe(
      String(sourceExpiresAt)
    );
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: 'user-1',
        cloudAgentSessionId: SESSION,
        expectedOrganizationId: ORG,
      })
    );
    expect((await fetchWorker(streamRequest(ticket), env)).status).toBe(401);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('opens exactly the PTY the terminal ticket names, once', async () => {
    const { env, redeemer, doFetch } = createEnv();
    const sourceExpiresAt = Math.floor(Date.now() / 1000) + 90;
    const ticket = redeemer.mint({ ...terminalTarget, sourceExpiresAt });
    expect((await fetchWorker(terminalRequest(ticket, 'pty_2'), env)).status).toBe(401);
    expect((await fetchWorker(terminalRequest(ticket), env)).status).toBe(200);
    expect(new URL(doFetch.mock.calls[0][0].url).pathname).toBe('/terminal/browser');
    expect(doFetch.mock.calls[0][0].headers.get('x-kilo-uts-expires-at')).toBe(
      String(sourceExpiresAt)
    );
    expect((await fetchWorker(terminalRequest(ticket), env)).status).toBe(401);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a ticket for another purpose or session', async () => {
    const { env, redeemer, doFetch } = createEnv();
    const stream = redeemer.mint(streamTarget);
    const terminal = redeemer.mint(terminalTarget);
    expect((await fetchWorker(terminalRequest(stream), env)).status).toBe(401);
    expect((await fetchWorker(streamRequest(terminal), env)).status).toBe(401);
    expect((await fetchWorker(streamRequest(stream, OTHER_SESSION), env)).status).toBe(401);
    expect(doFetch).not.toHaveBeenCalled();
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
  });

  it('refuses an expired or revoked ticket', async () => {
    const { env, redeemer, doFetch } = createEnv();
    const ticket = redeemer.mint(streamTarget);
    const stored = redeemer.tickets.get(ticket);
    if (stored) stored.live = false;
    expect((await fetchWorker(streamRequest(ticket), env)).status).toBe(401);
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('refuses a redeemed ticket whose account no longer holds the session in its tenant', async () => {
    const { env, redeemer, doFetch } = createEnv();
    requireCurrentSessionAccessMock.mockRejectedValue(
      Object.assign(new Error('tenant'), { code: 'FORBIDDEN' })
    );
    const ticket = redeemer.mint({ ...terminalTarget, org: ORG });
    expect((await fetchWorker(terminalRequest(ticket), env)).status).toBe(403);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOrganizationId: ORG })
    );
    expect(doFetch).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'failed', retryAfter: null },
    { status: 'refused', retryAfter: null },
    { status: 'unavailable', retryAfter: '2' },
  ])('answers 503 for $status with Retry-After $retryAfter', async ({ status, retryAfter }) => {
    const { env, redeemer, doFetch } = createEnv();
    redeemer.redeem.mockResolvedValueOnce({ status });

    const response = await fetchWorker(streamRequest(redeemer.mint(streamTarget)), env);

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe(retryAfter);
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('answers 503 when the redeemer fails or is not bound', async () => {
    const { env, redeemer } = createEnv();
    redeemer.redeem.mockRejectedValueOnce(new Error('down'));
    expect((await fetchWorker(streamRequest(redeemer.mint(streamTarget)), env)).status).toBe(503);
    const unbound = { ...env, UTS_TICKET_REDEEMER: undefined };
    expect((await fetchWorker(streamRequest(redeemer.mint(streamTarget)), unbound)).status).toBe(
      503
    );
  });
});
