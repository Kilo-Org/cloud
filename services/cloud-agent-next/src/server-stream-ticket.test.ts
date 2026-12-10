import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SUBJECT,
  FIXTURE_SESSION,
} from '@kilocode/worker-uts-auth/testing';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type { Env } from './types.js';
import { StreamTicketNonceDO } from './persistence/StreamTicketNonceDO.js';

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

const secret = 'test-secret';

type MockEnv = {
  NEXTAUTH_SECRET: string;
  SandboxContainment: unknown;
  SandboxSmallContainment: unknown;
  WS_ALLOWED_ORIGINS?: string;
  ENVIRONMENT?: string;
  UTS_FEED?: UtsFeedBinding;
  HYPERDRIVE: { connectionString: string };
  STREAM_TICKET_NONCE_DO: {
    idFromName: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
  SANDBOX_CONTROL: {
    getByName: ReturnType<typeof vi.fn>;
  };
  SANDBOX_SESSION: {
    idFromName: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
};

function createEnv(): MockEnv {
  return {
    NEXTAUTH_SECRET: secret,
    SandboxContainment: {},
    SandboxSmallContainment: {},
    HYPERDRIVE: { connectionString: 'postgres://test' },
    STREAM_TICKET_NONCE_DO: {
      idFromName: vi.fn(),
      get: vi.fn(),
    },
    SANDBOX_CONTROL: {
      getByName: vi.fn(),
    },
    SANDBOX_SESSION: {
      idFromName: vi.fn(),
      get: vi.fn(),
    },
  };
}

/**
 * Stateful in-memory nonce store that mirrors StreamTicketNonceDO's
 * consume-on-first-use semantics: the first consume returns true, any replay
 * returns false.
 */
function installNonceStore(env: MockEnv): Set<string> {
  const used = new Set<string>();
  env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((nonce: string) => nonce);
  env.STREAM_TICKET_NONCE_DO.get.mockImplementation((nonce: string) => ({
    consume: async () => {
      if (used.has(nonce)) return false;
      used.add(nonce);
      return true;
    },
  }));
  return used;
}

function fetchWorker(request: Request, env: MockEnv): Promise<Response> | Response {
  return worker.fetch(
    request,
    env as unknown as Env,
    { waitUntil: vi.fn() } as unknown as ExecutionContext
  );
}

/**
 * Instantiates StreamTicketNonceDO against an in-memory storage mock so the
 * alarm lifecycle can be asserted directly without a Workers runtime.
 */
function createNonceDO() {
  const map = new Map<string, unknown>();
  const alarms: number[] = [];
  const storage = {
    transaction: async (
      fn: (txn: {
        get: (key: string) => Promise<unknown>;
        put: (key: string, value: unknown) => Promise<void>;
        delete: (key: string) => Promise<void>;
      }) => Promise<unknown>
    ) =>
      fn({
        get: async (key: string) => map.get(key),
        put: async (key: string, value: unknown) => {
          map.set(key, value);
        },
        delete: async (key: string) => {
          map.delete(key);
        },
      }),
    get: async (key: string) => map.get(key),
    put: async (key: string, value: unknown) => {
      map.set(key, value);
    },
    delete: async (key: string) => {
      map.delete(key);
    },
    deleteAll: async () => {
      map.clear();
      alarms.length = 0;
    },
    setAlarm: async (at: number) => {
      alarms.push(at);
    },
    getAlarm: async () => alarms.at(-1) ?? null,
    deleteAlarm: async () => {},
  };
  const instance = new StreamTicketNonceDO({} as never, {} as never);
  (instance as unknown as { ctx: { storage: typeof storage } }).ctx = { storage };
  return { instance, map, alarms, storage };
}

function signStreamTicket(overrides: Record<string, unknown> = {}): string {
  return jwt.sign(
    {
      type: 'stream_ticket',
      userId: 'user-1',
      cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      nonce: 'nonce-1',
      ...overrides,
    },
    secret,
    { algorithm: 'HS256', expiresIn: 60, audience: 'cloud-agent-stream' }
  );
}

function streamRequest(ticket: string): Request {
  return new Request(
    `http://worker.test/stream?cloudAgentSessionId=workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ticket=${encodeURIComponent(ticket)}`,
    { headers: { Upgrade: 'websocket' } }
  );
}

function signTerminalTicket(overrides: Record<string, unknown> = {}): string {
  return jwt.sign(
    {
      type: 'stream_ticket',
      purpose: 'terminal',
      userId: 'user-1',
      cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      ptyId: 'pty-1',
      nonce: 'nonce-1',
      ...overrides,
    },
    secret,
    { algorithm: 'HS256', expiresIn: 60, audience: 'cloud-agent-terminal' }
  );
}

function terminalRequest(ticket: string, sessionId = 'session-1'): Request {
  return new Request(
    `http://worker.test/terminal?cloudAgentSessionId=${encodeURIComponent(sessionId)}&ptyId=pty-1&ticket=${encodeURIComponent(ticket)}`,
    { headers: { Upgrade: 'websocket' } }
  );
}

beforeEach(() => {
  consumeCloudAgentReportBatchMock.mockClear();
  removeExpiredCloudAgentReportDataMock.mockClear();
  requireCurrentSessionAccessMock.mockReset().mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: null,
  });
});

describe('server /stream ticket nonce consume', () => {
  it('refuses an expired mobile grant even while the stream ticket itself is live', async () => {
    const env = createEnv();
    const ticket = signStreamTicket({
      utsGrantId: FIXTURE_SESSION,
      utsGrantExpiresAt: Math.floor(Date.now() / 1000) - 1,
    });
    expect((await fetchWorker(streamRequest(ticket), env)).status).toBe(401);
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });

  it('refuses an otherwise live mobile grant when its subject was revoked after issuance', async () => {
    const fixture = await createUtsFixture();
    const env = { ...createEnv(), ENVIRONMENT: 'development', UTS_FEED: fixture.feed };
    const now = Math.floor(Date.now() / 1000);
    const ticket = signStreamTicket({
      userId: FIXTURE_REVOKED_SUBJECT,
      utsGrantId: FIXTURE_SESSION,
      utsGrantIssuedAt: now - 60,
      utsGrantExpiresAt: now + 60,
    });
    expect((await fetchWorker(streamRequest(ticket), env)).status).toBe(401);
    expect(fixture.calls.bootstrap).toBeGreaterThan(0);
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });

  it('preserves current organization authorization and one-use tickets for status subscriptions', async () => {
    const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const env = createEnv();
    installNonceStore(env);
    const doFetch = vi.fn().mockResolvedValue(new Response('ok'));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('registered-session');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });
    const ticket = signStreamTicket({ cloudAgentSessionId: sessionId, organizationId: 'org-1' });
    const request = () =>
      new Request(
        `http://worker.test/stream?cloudAgentSessionId=${sessionId}&sandboxStatus=true&ticket=${encodeURIComponent(ticket)}`,
        { headers: { Upgrade: 'websocket' } }
      );
    expect((await fetchWorker(request(), env)).status).toBe(200);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: 'user-1',
        cloudAgentSessionId: sessionId,
        expectedOrganizationId: 'org-1',
      })
    );
    expect(new URL(doFetch.mock.calls[0][0].url).searchParams.get('sandboxStatus')).toBe('true');
    expect((await fetchWorker(request(), env)).status).toBe(401);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid stream filters before consuming the ticket', async () => {
    const env = createEnv();
    installNonceStore(env);
    const request = streamRequest(signStreamTicket());
    const url = new URL(request.url);
    url.searchParams.set('eventTypes', 'not-an-event');

    const response = await fetchWorker(new Request(url, request), env);

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe('Invalid eventTypes filter');
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
  });

  it('does not route status subscriptions after current session access is revoked', async () => {
    const env = createEnv();
    installNonceStore(env);
    requireCurrentSessionAccessMock.mockRejectedValue(
      Object.assign(new Error('revoked'), { code: 'FORBIDDEN' })
    );
    const request = streamRequest(signStreamTicket());
    const url = new URL(request.url);
    url.searchParams.set('sandboxStatus', 'true');
    expect((await fetchWorker(new Request(url, request), env)).status).toBe(403);
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
  });

  it('accepts the first use of a stream ticket and forwards to the session DO', async () => {
    const env = createEnv();
    installNonceStore(env);
    const doFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });
    const ticket = signStreamTicket();

    const response = await fetchWorker(streamRequest(ticket), env);

    expect(response.status).toBe(200);
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).toHaveBeenCalledWith('nonce-1');
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(
      'user-1:workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    );
    expect(doFetch).toHaveBeenCalledOnce();
  });

  it('forwards workspace_ stream tickets to SANDBOX_SESSION', async () => {
    const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const env = createEnv();
    installNonceStore(env);
    const doFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('sandbox-session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({
      fetch: doFetch,
      isRuntimeAuthorizationRecoveryInProgress: vi.fn().mockResolvedValue(false),
    });
    const ticket = signStreamTicket({ cloudAgentSessionId: sessionId });

    const response = await fetchWorker(
      new Request(
        `http://worker.test/stream?cloudAgentSessionId=${sessionId}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { Upgrade: 'websocket' } }
      ),
      env
    );

    expect(response.status).toBe(200);
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`user-1:${sessionId}`);
    expect(doFetch).toHaveBeenCalledOnce();
  });

  it('rejects an agent_ session before resolving the control-plane Durable Object', async () => {
    const env = createEnv();
    installNonceStore(env);
    const ticket = signStreamTicket({
      cloudAgentSessionId: 'agent_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });

    const response = await fetchWorker(
      new Request(
        `http://worker.test/stream?cloudAgentSessionId=agent_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ticket=${encodeURIComponent(ticket)}`,
        { headers: { Upgrade: 'websocket' } }
      ),
      env
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('Not found');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
  });

  it('rejects an immediate replay of the same nonce on the worker path', async () => {
    const env = createEnv();
    installNonceStore(env);
    const doFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });
    const ticket = signStreamTicket();

    const first = await fetchWorker(streamRequest(ticket), env);
    expect(first.status).toBe(200);

    const replay = await fetchWorker(streamRequest(ticket), env);
    expect(replay.status).toBe(401);
    await expect(replay.text()).resolves.toBe('Ticket nonce already used');
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a terminal-audience ticket on /stream', async () => {
    const env = createEnv();
    installNonceStore(env);
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'terminal',
        userId: 'user-1',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        nonce: 'nonce-1',
      },
      secret,
      { algorithm: 'HS256', expiresIn: 60, audience: 'cloud-agent-terminal' }
    );

    const response = await fetchWorker(streamRequest(ticket), env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Invalid ticket audience');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
  });

  it('rejects a stream ticket missing a nonce before forwarding', async () => {
    const env = createEnv();
    installNonceStore(env);
    const doFetch = vi.fn();
    env.SANDBOX_SESSION.idFromName.mockReturnValue('session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });
    const ticket = signStreamTicket({ nonce: undefined });

    const response = await fetchWorker(streamRequest(ticket), env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Missing ticket nonce');
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
    expect(doFetch).not.toHaveBeenCalled();
  });
});

describe('server /terminal ticket nonce consume', () => {
  it('consumes a control-plane terminal nonce exactly once before forwarding the browser upgrade', async () => {
    const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const env = createEnv();
    const consumedNonces = installNonceStore(env);
    const sessionFetch = vi.fn().mockResolvedValue(new Response('bridged', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('sandbox-session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({
      fetch: sessionFetch,
      isRuntimeAuthorizationRecoveryInProgress: vi.fn().mockResolvedValue(false),
    });
    const ticket = signTerminalTicket({ cloudAgentSessionId: sessionId });

    const first = await fetchWorker(terminalRequest(ticket, sessionId), env);

    expect(first.status).toBe(200);
    expect(consumedNonces).toEqual(new Set(['nonce-1']));
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`user-1:${sessionId}`);
    expect(sessionFetch).toHaveBeenCalledOnce();
    const forwarded = sessionFetch.mock.calls[0]?.[0] as Request;
    expect(new URL(forwarded.url).search).toBe('?ptyId=pty-1');

    const replay = await fetchWorker(terminalRequest(ticket, sessionId), env);

    expect(replay.status).toBe(401);
    await expect(replay.text()).resolves.toBe('Ticket nonce already used');
    expect(consumedNonces).toEqual(new Set(['nonce-1']));
    expect(sessionFetch).toHaveBeenCalledOnce();
  });

  it('does not consume a control-plane terminal nonce when current session access is denied', async () => {
    const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const env = createEnv();
    const consumedNonces = installNonceStore(env);
    const sessionFetch = vi.fn().mockResolvedValue(new Response('bridged', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('sandbox-session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({
      fetch: sessionFetch,
      isRuntimeAuthorizationRecoveryInProgress: vi.fn().mockResolvedValue(false),
    });
    requireCurrentSessionAccessMock.mockRejectedValueOnce(
      Object.assign(new Error('Session access denied'), { code: 'FORBIDDEN' })
    );
    const ticket = signTerminalTicket({ cloudAgentSessionId: sessionId });

    const denied = await fetchWorker(terminalRequest(ticket, sessionId), env);

    expect(denied.status).toBe(403);
    expect(consumedNonces.size).toBe(0);
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
    expect(sessionFetch).not.toHaveBeenCalled();

    const authorized = await fetchWorker(terminalRequest(ticket, sessionId), env);

    expect(authorized.status).toBe(200);
    expect(consumedNonces).toEqual(new Set(['nonce-1']));
    expect(sessionFetch).toHaveBeenCalledOnce();
  });
});

describe.each([
  { route: '/stream', request: () => streamRequest(signStreamTicket()) },
  {
    route: '/terminal',
    request: () =>
      terminalRequest(signTerminalTicket(), 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  },
])('$route WebSocket handshake', ({ route, request }) => {
  it('returns 503 when nonce consumption is interrupted, without consuming again or forwarding', async () => {
    const env = createEnv();
    const consume = vi
      .fn()
      .mockRejectedValue(new Error('Durable Object reset because its code was updated.'));
    env.STREAM_TICKET_NONCE_DO.get.mockReturnValue({ consume });

    const response = await fetchWorker(request(), env);

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toBe(
      'WebSocket ticket verification temporarily unavailable'
    );
    expect(consume).toHaveBeenCalledOnce();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });

  it('returns 503 when forwarding is interrupted and leaves the ticket spent', async () => {
    const env = createEnv();
    installNonceStore(env);
    const upgrade = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Opaque runtime failure'), { retryable: true }));
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: upgrade });

    const response = await fetchWorker(request(), env);

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toBe('WebSocket upgrade temporarily unavailable');
    expect(env.STREAM_TICKET_NONCE_DO.get).toHaveBeenCalledOnce();
    expect(upgrade).toHaveBeenCalledOnce();
    const replay = await fetchWorker(request(), env);
    expect(replay.status).toBe(401);
    expect(upgrade).toHaveBeenCalledOnce();
  });

  it('preserves an upgrade rejection returned by the session object', async () => {
    const env = createEnv();
    installNonceStore(env);
    const rejection = new Response('Session not found', { status: 404 });
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: vi.fn().mockResolvedValue(rejection) });

    const response = await fetchWorker(request(), env);

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('Session not found');
  });

  it('does not map an unclassified upgrade exception to unavailable', async () => {
    const env = createEnv();
    installNonceStore(env);
    const error = new Error('Upgrade implementation failed');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: vi.fn().mockRejectedValue(error) });

    const result = fetchWorker(request(), env);

    if (route === '/terminal') {
      await expect(result).rejects.toBe(error);
    } else {
      expect((await result).status).toBe(500);
    }
  });
});

describe('server stream ticket nonce expiry pass-through', () => {
  it('passes the ticket expiry to the nonce DO on consume', async () => {
    const env = createEnv();
    const consume = vi.fn().mockResolvedValue(true);
    env.STREAM_TICKET_NONCE_DO.idFromName.mockReturnValue('nonce-do-id');
    env.STREAM_TICKET_NONCE_DO.get.mockReturnValue({ consume });
    const doFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });
    const ticket = signStreamTicket();

    const response = await fetchWorker(streamRequest(ticket), env);

    expect(response.status).toBe(200);
    const decoded = jwt.decode(ticket) as { exp: number };
    expect(consume).toHaveBeenCalledWith(decoded.exp * 1000);
  });
});

describe('StreamTicketNonceDO alarm lifecycle', () => {
  it('sets an alarm at the ticket expiry on first consume', async () => {
    const { instance, alarms } = createNonceDO();

    const consumed = await instance.consume(1_700_000_000_000);

    expect(consumed).toBe(true);
    expect(alarms).toEqual([1_700_000_000_000]);
  });

  it('does not set a second alarm on replay', async () => {
    const { instance, alarms } = createNonceDO();

    await instance.consume(1_700_000_000_000);
    const replay = await instance.consume(1_700_000_000_000);

    expect(replay).toBe(false);
    expect(alarms).toHaveLength(1);
  });

  it('alarm() clears storage and the alarm instead of one key', async () => {
    const { instance, map, alarms, storage } = createNonceDO();

    await instance.consume(1_700_000_000_000);
    await storage.put('sentinel', true);
    expect(map.has('used')).toBe(true);
    expect(map.has('sentinel')).toBe(true);
    expect(await storage.getAlarm()).toBe(1_700_000_000_000);

    await instance.alarm();

    expect(map.size).toBe(0);
    expect(alarms).toEqual([]);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('arms the alarm before writing the used marker', async () => {
    const { instance, map, storage } = createNonceDO();
    storage.setAlarm = async () => {
      throw new Error('alarm unavailable');
    };

    await expect(instance.consume(1_700_000_000_000)).rejects.toThrow('alarm unavailable');

    expect(map.has('used')).toBe(false);
  });
});
