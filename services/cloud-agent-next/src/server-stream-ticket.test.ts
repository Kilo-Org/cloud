import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SUBJECT,
  FIXTURE_SESSION,
} from '@kilocode/worker-uts-auth/testing';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type { Env } from './types.js';
import {
  STREAM_TICKET_NONCE_ALARM_GRACE_MS,
  STREAM_TICKET_NONCE_LEGACY_MIRROR_TIMEOUT_MS,
  STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS,
  STREAM_TICKET_NONCE_SHARD_COUNT,
  STREAM_TICKET_NONCE_SWEEP_BATCH_SIZE,
  STREAM_TICKET_NONCE_SWEEP_INTERVAL_MS,
  StreamTicketNonceDO,
  consumeStreamTicketNonce,
  streamTicketNonceShardName,
} from './persistence/StreamTicketNonceDO.js';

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
  CLOUD_AGENT_STREAM_TICKET_SECRET?: string;
  STS?: { getBundle: ReturnType<typeof vi.fn> };
  STS_BROKER_CALLER_HMAC_KEY?: string;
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
function nonceConsumeResult(consumed: boolean, legacyRolloutDeadlineMs = 0) {
  return { consumed, legacyRolloutDeadlineMs };
}

function installNonceStore(env: MockEnv): Set<string> {
  const used = new Set<string>();
  env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => name);
  env.STREAM_TICKET_NONCE_DO.get.mockImplementation(() => ({
    consume: async (nonce: string) => {
      if (used.has(nonce)) return nonceConsumeResult(false);
      used.add(nonce);
      return nonceConsumeResult(true);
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
function createNonceDO(
  seed: {
    kv?: Record<string, unknown>;
    kvMap?: Map<string, unknown>;
    alarm?: number | null;
    sqlite?: DatabaseSync;
  } = {}
) {
  const sqlite = seed.sqlite ?? new DatabaseSync(':memory:');
  if (seed.sqlite === undefined) onTestFinished(() => sqlite.close());
  const kv = seed.kvMap ?? new Map<string, unknown>(Object.entries(seed.kv ?? {}));
  let alarm: number | null = seed.alarm ?? null;
  const alarms: number[] = [];
  const setAlarmCalls: number[] = [];
  let getAlarmCalls = 0;
  let deleteAllCalls = 0;
  let deleteAlarmCalls = 0;
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const storage = {
    kv: {
      get: (key: string) => kv.get(key),
      put: (key: string, value: unknown) => {
        kv.set(key, value);
      },
      delete: (key: string) => kv.delete(key),
      list: () => kv.entries(),
    },
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    get: async (key: string) => kv.get(key),
    put: async (key: string, value: unknown) => {
      kv.set(key, value);
    },
    delete: async (key: string) => kv.delete(key),
    deleteAll: async () => {
      deleteAllCalls += 1;
      kv.clear();
      alarm = null;
      sqlite.exec('DROP TABLE IF EXISTS stream_ticket_nonces');
    },
    transaction: async <T>(
      action: (txn: {
        get: (key: string) => Promise<unknown>;
        put: (key: string, value: unknown) => Promise<void>;
      }) => Promise<T>
    ): Promise<T> => {
      let result!: T;
      sqlite.exec('BEGIN');
      try {
        result = await action({
          get: async key => kv.get(key),
          put: async (key, value) => {
            kv.set(key, value);
          },
        });
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    getAlarm: async () => {
      getAlarmCalls += 1;
      return alarm;
    },
    setAlarm: async (at: number) => {
      setAlarmCalls.push(at);
      alarms.push(at);
      alarm = at;
    },
    deleteAlarm: async () => {
      deleteAlarmCalls += 1;
      alarm = null;
    },
  };
  const ctx = {
    storage,
    // Alarm wake-ups of evicted objects have no `ctx.id.name`.
    id: undefined,
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => await fn(),
  };
  const instance = new StreamTicketNonceDO(ctx as never, {} as never);
  (instance as unknown as { ctx: typeof ctx }).ctx = ctx;
  return {
    instance,
    kv,
    sqlite,
    statements,
    alarms,
    setAlarmCalls,
    getAlarmCalls: () => getAlarmCalls,
    deleteAlarmCalls: () => deleteAlarmCalls,
    deleteAllCalls: () => deleteAllCalls,
    storage,
  };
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

function signLegacyTerminalTicket(): string {
  return jwt.sign(
    {
      type: 'stream_ticket',
      purpose: 'terminal',
      userId: 'user-1',
      cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      ptyId: 'pty-1',
      nonce: 'nonce-1',
    },
    secret,
    { algorithm: 'HS256', expiresIn: 60, audience: 'cloud-agent-terminal' }
  );
}

function terminalRequest(
  ticket: string,
  sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
): Request {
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

  it('refuses an otherwise live mobile grant when its subject or signing key was revoked', async () => {
    const fixture = await createUtsFixture();
    const kid = 'uts-token-00-revoked-fixture-key';
    await fixture.setRevokedKids([kid]);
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
    const used = installNonceStore(env);
    const fetch = vi.fn().mockResolvedValue(new Response('upgraded'));
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch });
    const claims = {
      utsGrantId: FIXTURE_SESSION,
      utsGrantIssuedAt: now - 60,
      utsGrantExpiresAt: now + 60,
    };

    const revoked = await fetchWorker(
      streamRequest(signStreamTicket({ ...claims, utsGrantKid: kid })),
      env
    );
    expect(revoked.status).toBe(401);
    expect(used.size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();

    const activeKid = 'uts-token-00-live-fixture-key';
    const live = await fetchWorker(
      streamRequest(signStreamTicket({ ...claims, utsGrantKid: activeKid })),
      env
    );
    expect(live.status).toBe(200);
    expect(fetch.mock.calls[0]?.[0].headers.get('x-kilo-uts-kid')).toBe(activeKid);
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
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).toHaveBeenCalledWith(
      streamTicketNonceShardName('nonce-1')
    );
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
        purpose: 'stream',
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

describe('server /terminal ticket rejection', () => {
  it('refuses a formerly valid HS256 terminal ticket before consuming a nonce or forwarding', async () => {
    const env = createEnv();
    const response = await fetchWorker(terminalRequest(signLegacyTerminalTicket()), env);
    expect(response.status).toBe(401);
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });
});

describe('/stream WebSocket handshake', () => {
  const request = () => streamRequest(signStreamTicket());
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

  it('maps a hung legacy mirror deadline on /stream to a retryable 503 after rolling back', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance: shard, sqlite } = createNonceDO();
      const legacyConsume = vi.fn().mockImplementation(() => new Promise<boolean>(() => {}));
      const env = createEnv();
      env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => name);
      env.STREAM_TICKET_NONCE_DO.get.mockImplementation((name: string) =>
        name.startsWith('shard:') ? shard : { consume: legacyConsume }
      );
      const doFetch = vi.fn();
      env.SANDBOX_SESSION.idFromName.mockReturnValue('session-do-id');
      env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });

      const pending = fetchWorker(streamRequest(signStreamTicket()), env);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STREAM_TICKET_NONCE_LEGACY_MIRROR_TIMEOUT_MS);
      const response = await pending;

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('1');
      await expect(response.text()).resolves.toBe(
        'WebSocket ticket verification temporarily unavailable'
      );
      expect(legacyConsume).toHaveBeenCalledOnce();
      expect(doFetch).not.toHaveBeenCalled();
      expect(sqlite.prepare('SELECT nonce FROM stream_ticket_nonces').all()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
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

    expect((await fetchWorker(request(), env)).status).toBe(500);
  });
});

describe('server stream ticket nonce expiry pass-through', () => {
  it('passes the ticket expiry to the nonce DO on consume', async () => {
    const env = createEnv();
    const consume = vi.fn().mockResolvedValue(nonceConsumeResult(true));
    env.STREAM_TICKET_NONCE_DO.idFromName.mockReturnValue('nonce-do-id');
    env.STREAM_TICKET_NONCE_DO.get.mockReturnValue({ consume });
    const doFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    env.SANDBOX_SESSION.idFromName.mockReturnValue('session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch: doFetch });
    const ticket = signStreamTicket();

    const response = await fetchWorker(streamRequest(ticket), env);

    expect(response.status).toBe(200);
    const decoded = jwt.decode(ticket) as { exp: number };
    expect(consume).toHaveBeenCalledWith('nonce-1', decoded.exp * 1000);
  });
});

describe('StreamTicketNonceDO shard routing', () => {
  it('hashes every nonce deterministically into the bounded shard pool', () => {
    const shards = new Set<string>();
    for (let index = 0; index < 512; index += 1) {
      const nonce = `nonce-${index}`;
      const name = streamTicketNonceShardName(nonce);
      expect(streamTicketNonceShardName(nonce)).toBe(name);
      shards.add(name);
      expect(name).toMatch(/^shard:(?:[0-9]|[12][0-9]|3[01])$/);
    }
    expect(STREAM_TICKET_NONCE_SHARD_COUNT).toBe(32);
    expect(shards.size).toBe(STREAM_TICKET_NONCE_SHARD_COUNT);
  });

  it('addresses the shard stub and passes the nonce for atomic consumption', async () => {
    const env = createEnv();
    const consume = vi.fn().mockResolvedValue(nonceConsumeResult(true));
    env.STREAM_TICKET_NONCE_DO.get.mockReturnValue({ consume });
    const expiresAt = Date.now() + 60_000;

    expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt)).toBe(true);

    expect(env.STREAM_TICKET_NONCE_DO.idFromName).toHaveBeenCalledWith(
      streamTicketNonceShardName('nonce-1')
    );
    expect(consume).toHaveBeenCalledWith('nonce-1', expiresAt);
  });

  it('bounds Durable Object instance names to the shard pool across many unique nonces', async () => {
    const env = createEnv();
    const seenShardNames = new Set<string>();
    env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => {
      seenShardNames.add(name);
      return name;
    });
    const consume = vi.fn().mockResolvedValue(nonceConsumeResult(true));
    env.STREAM_TICKET_NONCE_DO.get.mockReturnValue({ consume });
    const expiresAt = Date.now() + 60_000;

    for (let index = 0; index < 256; index += 1) {
      expect(
        await consumeStreamTicketNonce(env as unknown as Env, `unique-nonce-${index}`, expiresAt)
      ).toBe(true);
    }

    expect(seenShardNames.size).toBe(STREAM_TICKET_NONCE_SHARD_COUNT);
    expect(consume).toHaveBeenCalledTimes(256);
  });

  it('rejects invalid inputs before routing to a shard', async () => {
    const env = createEnv() as unknown as Env;
    const now = Date.now();

    expect(await consumeStreamTicketNonce(env, '', now + 60_000)).toBe(false);
    expect(await consumeStreamTicketNonce(env, 'nonce-1', now - 1)).toBe(false);
    expect(await consumeStreamTicketNonce(env, 'nonce-1', Number.NaN)).toBe(false);
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
  });

  it('rejects a nonce already consumed by the legacy per-nonce layout during rollout', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const deadline = now + STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS + 60_000;
      const env = createEnv();
      env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => name);
      const consume = vi.fn().mockResolvedValue(nonceConsumeResult(true, deadline));
      const legacyConsume = vi.fn().mockResolvedValue(false);
      env.STREAM_TICKET_NONCE_DO.get.mockImplementation((name: string) =>
        name.startsWith('shard:') ? { consume } : { consume: legacyConsume }
      );

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', now + 60_000)).toBe(
        false
      );

      expect(consume).toHaveBeenCalledWith('nonce-1', now + 60_000);
      expect(env.STREAM_TICKET_NONCE_DO.idFromName).toHaveBeenCalledWith('nonce-1');
      expect(legacyConsume).toHaveBeenCalledWith(now + 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('mirrors a shard claim into the legacy layout so concurrent old versions reject replays', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const deadline = now + STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS + 60_000;
      const env = createEnv();
      env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => name);
      const consume = vi.fn().mockResolvedValue(nonceConsumeResult(true, deadline));
      const legacyConsume = vi.fn().mockResolvedValue(true);
      env.STREAM_TICKET_NONCE_DO.get.mockImplementation((name: string) =>
        name.startsWith('shard:') ? { consume } : { consume: legacyConsume }
      );

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', now + 60_000)).toBe(
        true
      );

      expect(env.STREAM_TICKET_NONCE_DO.idFromName).toHaveBeenCalledWith('nonce-1');
      expect(legacyConsume).toHaveBeenCalledWith(now + 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips the legacy layout after the persisted deadline and for post-deadline tickets', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const env = createEnv();
      env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => name);
      const consume = vi
        .fn()
        .mockResolvedValueOnce(nonceConsumeResult(true, now - 1))
        .mockResolvedValueOnce(
          nonceConsumeResult(true, now + STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS + 60_000)
        );
      const legacyConsume = vi.fn().mockResolvedValue(true);
      env.STREAM_TICKET_NONCE_DO.get.mockImplementation((name: string) =>
        name.startsWith('shard:') ? { consume } : { consume: legacyConsume }
      );

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', now + 60_000)).toBe(
        true
      );
      expect(
        await consumeStreamTicketNonce(env as unknown as Env, 'nonce-2', now + 20 * 60_000)
      ).toBe(true);
      expect(legacyConsume).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('stream ticket nonce legacy mirror fault handling', () => {
  function nonceRows(sqlite: DatabaseSync): string[] {
    return (sqlite.prepare('SELECT nonce FROM stream_ticket_nonces').all() as { nonce: string }[])
      .map(row => row.nonce)
      .sort();
  }

  function createRolloutEnv(shard: unknown, legacyConsume: ReturnType<typeof vi.fn>): MockEnv {
    const env = createEnv();
    env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((name: string) => name);
    env.STREAM_TICKET_NONCE_DO.get.mockImplementation((name: string) =>
      name.startsWith('shard:') ? shard : { consume: legacyConsume }
    );
    return env;
  }

  it('rolls back the shard claim when the legacy mirror rejects so a retry succeeds', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance: shard, sqlite } = createNonceDO();
      const legacyConsume = vi
        .fn()
        .mockRejectedValueOnce(new Error('legacy mirror unavailable'))
        .mockResolvedValueOnce(true);
      const env = createRolloutEnv(shard, legacyConsume);
      const expiresAt = now + 60_000;

      await expect(
        consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt)
      ).rejects.toThrow('legacy mirror unavailable');
      expect(nonceRows(sqlite)).toEqual([]);

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt)).toBe(
        true
      );
      expect(nonceRows(sqlite)).toEqual(['nonce-1']);
      expect(legacyConsume).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a hung legacy mirror, releases the shard claim, and allows a retry', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance: shard, sqlite } = createNonceDO();
      const legacyConsume = vi
        .fn()
        .mockImplementationOnce(() => new Promise<boolean>(() => {}))
        .mockResolvedValueOnce(true);
      const env = createRolloutEnv(shard, legacyConsume);
      const expiresAt = now + 60_000;

      const pending = consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt).then(
        () => null,
        error => error
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(STREAM_TICKET_NONCE_LEGACY_MIRROR_TIMEOUT_MS);
      const error = await pending;

      expect(error).toBeInstanceOf(DOMException);
      expect((error as DOMException).name).toBe('TimeoutError');
      expect(nonceRows(sqlite)).toEqual([]);

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt)).toBe(
        true
      );
      expect(nonceRows(sqlite)).toEqual(['nonce-1']);
      expect(legacyConsume).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays fail-closed when the legacy object committed used before rejecting', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance: shard, sqlite } = createNonceDO();
      const legacyConsume = vi
        .fn()
        .mockRejectedValueOnce(new Error('legacy response lost after commit'))
        .mockResolvedValueOnce(false);
      const env = createRolloutEnv(shard, legacyConsume);
      const expiresAt = now + 60_000;

      await expect(
        consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt)
      ).rejects.toThrow('legacy response lost after commit');
      expect(nonceRows(sqlite)).toEqual([]);

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', expiresAt)).toBe(
        false
      );
      expect(nonceRows(sqlite)).toEqual(['nonce-1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the original legacy mirror error when rollback also fails', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance: shard } = createNonceDO();
      const release = vi.fn().mockRejectedValue(new Error('rollback failed'));
      const shardStub = {
        consume: (nonce: string, expiresAtMs: number) => shard.consume(nonce, expiresAtMs),
        release,
      };
      const legacyConsume = vi.fn().mockRejectedValue(new Error('legacy mirror unavailable'));
      const env = createRolloutEnv(shardStub, legacyConsume);

      await expect(
        consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', now + 60_000)
      ).rejects.toThrow('legacy mirror unavailable');
      expect(release).toHaveBeenCalledWith('nonce-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the shard row committed and skips release on a legitimate legacy replay', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance: shard, sqlite } = createNonceDO();
      const release = vi.fn().mockResolvedValue(undefined);
      const shardStub = {
        consume: (nonce: string, expiresAtMs: number) => shard.consume(nonce, expiresAtMs),
        release,
      };
      const legacyConsume = vi.fn().mockResolvedValue(false);
      const env = createRolloutEnv(shardStub, legacyConsume);

      expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', now + 60_000)).toBe(
        false
      );
      expect(release).not.toHaveBeenCalled();
      expect(nonceRows(sqlite)).toEqual(['nonce-1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a committed nonce once and no-ops for empty or missing rows', async () => {
    const { instance, sqlite } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    await instance.consume('nonce-1', expiresAt);
    await instance.release('');
    await instance.release('missing');
    expect(nonceRows(sqlite)).toEqual(['nonce-1']);

    await instance.release('nonce-1');
    expect(nonceRows(sqlite)).toEqual([]);
    await instance.release('nonce-1');
    expect(nonceRows(sqlite)).toEqual([]);
  });

  it('initializes an evicted shard before releasing its committed nonce', async () => {
    const first = createNonceDO();
    const expiresAt = Date.now() + 60_000;
    await first.instance.consume('nonce-1', expiresAt);

    const second = createNonceDO({ sqlite: first.sqlite });
    await second.instance.release('nonce-1');
    expect(nonceRows(first.sqlite)).toEqual([]);
  });
});

describe('StreamTicketNonceDO alarm lifecycle', () => {
  function rowCount(sqlite: DatabaseSync): number {
    return sqlite.prepare('SELECT nonce FROM stream_ticket_nonces').all().length;
  }

  it('sets an alarm past the ticket expiry on first consume', async () => {
    const { instance, alarms, sqlite } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    const { consumed } = await instance.consume('nonce-1', expiresAt);

    expect(consumed).toBe(true);
    expect(STREAM_TICKET_NONCE_ALARM_GRACE_MS).toBeGreaterThan(0);
    expect(alarms).toEqual([expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS]);
    expect(
      sqlite
        .prepare('SELECT nonce, purge_at_ms FROM stream_ticket_nonces')
        .all()
        .map(row => ({ ...row }))
    ).toEqual([{ nonce: 'nonce-1', purge_at_ms: expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS }]);
  });

  it('rejects invalid inputs without writing rows or arming an alarm', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance, alarms, sqlite, statements } = createNonceDO();

      expect((await instance.consume('', now + 60_000)).consumed).toBe(false);
      expect((await instance.consume('nonce-0', now)).consumed).toBe(false);
      expect((await instance.consume('nonce-1', now - 1)).consumed).toBe(false);
      expect((await instance.consume('nonce-2', Number.NaN)).consumed).toBe(false);
      expect((await instance.consume('nonce-3', Number.POSITIVE_INFINITY)).consumed).toBe(false);
      expect((await instance.consume('nonce-4', Number.MAX_SAFE_INTEGER)).consumed).toBe(false);
      expect(
        statements.some(statement => /insert[\s\S]*stream_ticket_nonces/i.test(statement.sql))
      ).toBe(false);
      expect(
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stream_ticket_nonces'"
          )
          .all()
      ).toEqual([]);
      expect(alarms).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not set a second alarm on replay', async () => {
    const { instance, alarms } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    await instance.consume('nonce-1', expiresAt);
    const replay = await instance.consume('nonce-1', expiresAt);

    expect(replay.consumed).toBe(false);
    expect(alarms).toHaveLength(1);
  });

  it('coalesces alarm scheduling across warm consumes', async () => {
    const { instance, alarms, getAlarmCalls, setAlarmCalls, sqlite } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    expect((await instance.consume('nonce-1', expiresAt)).consumed).toBe(true);
    const warmedGetAlarmCalls = getAlarmCalls();

    expect((await instance.consume('nonce-2', expiresAt)).consumed).toBe(true);
    expect((await instance.consume('nonce-3', expiresAt)).consumed).toBe(true);
    expect((await instance.consume('nonce-1', expiresAt)).consumed).toBe(false);

    expect(alarms).toHaveLength(1);
    expect(setAlarmCalls).toHaveLength(1);
    expect(getAlarmCalls()).toBe(warmedGetAlarmCalls);
    expect(rowCount(sqlite)).toBe(3);
  });

  it('rejects replay during the grace window and after alarm cleanup', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const expiresAt = now + 60_000;
      const { instance, alarms, sqlite, setAlarmCalls, storage } = createNonceDO();

      expect((await instance.consume('nonce-1', expiresAt)).consumed).toBe(true);
      expect(alarms).toEqual([expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS]);

      vi.setSystemTime(expiresAt + 1);
      expect((await instance.consume('nonce-1', expiresAt)).consumed).toBe(false);
      expect(rowCount(sqlite)).toBe(1);
      expect(alarms).toHaveLength(1);

      vi.setSystemTime(expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
      await instance.alarm();
      expect(rowCount(sqlite)).toBe(0);
      expect((await instance.consume('nonce-1', expiresAt)).consumed).toBe(false);
      expect(setAlarmCalls).toHaveLength(1);
      expect(await storage.getAlarm()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sweeps only expired rows and reschedules at the later bound', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const firstExpiresAt = now + 60_000;
      const secondExpiresAt = now + 200_000;
      const { instance, alarms, sqlite, storage, deleteAlarmCalls, deleteAllCalls } =
        createNonceDO();

      expect((await instance.consume('nonce-1', firstExpiresAt)).consumed).toBe(true);
      expect((await instance.consume('nonce-2', secondExpiresAt)).consumed).toBe(true);

      const firstPurgeAt = firstExpiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS;
      const secondPurgeAt = secondExpiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS;
      vi.setSystemTime(firstPurgeAt);
      await instance.alarm();

      expect(
        sqlite
          .prepare('SELECT nonce FROM stream_ticket_nonces')
          .all()
          .map(row => ({ ...row }))
      ).toEqual([{ nonce: 'nonce-2' }]);
      expect(alarms.at(-1)).toBe(
        Math.max(secondPurgeAt, firstPurgeAt + STREAM_TICKET_NONCE_SWEEP_INTERVAL_MS)
      );
      expect(deleteAllCalls()).toBe(0);
      expect(deleteAlarmCalls()).toBe(0);

      vi.setSystemTime(secondPurgeAt);
      await instance.alarm();
      expect(rowCount(sqlite)).toBe(0);
      expect(await storage.getAlarm()).toBeNull();
      expect(deleteAlarmCalls()).toBe(1);
      expect(deleteAllCalls()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds each alarm sweep to one oldest-first batch and drains the remainder later', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const futureExpiresAt = now + 1_000_000;
      const futurePurgeAt = futureExpiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS;
      const expiredCount = STREAM_TICKET_NONCE_SWEEP_BATCH_SIZE + 2;
      const { instance, alarms, sqlite, statements } = createNonceDO();

      expect((await instance.consume('future-row', futureExpiresAt)).consumed).toBe(true);

      const insert = sqlite.prepare(
        'INSERT INTO stream_ticket_nonces (nonce, purge_at_ms) VALUES (?, ?)'
      );
      sqlite.exec('BEGIN');
      for (let index = 0; index < expiredCount; index += 1) {
        insert.run(`expired-${String(index).padStart(5, '0')}`, now - expiredCount + index);
      }
      sqlite.exec('COMMIT');
      const statementsBeforeAlarm = statements.length;

      await instance.alarm();

      const sweepStatements = statements.slice(statementsBeforeAlarm);
      const deleteStatements = sweepStatements.filter(statement =>
        /delete[\s\S]*stream_ticket_nonces/i.test(statement.sql)
      );
      expect(deleteStatements).toHaveLength(1);
      expect(deleteStatements[0]?.sql).toMatch(/nonce[\s\S]*in[\s\S]*select[\s\S]*limit/i);
      expect(deleteStatements[0]?.params).toEqual([now, STREAM_TICKET_NONCE_SWEEP_BATCH_SIZE]);

      const remaining = sqlite
        .prepare('SELECT nonce, purge_at_ms FROM stream_ticket_nonces ORDER BY purge_at_ms')
        .all()
        .map(row => ({ ...row }));
      expect(remaining).toEqual([
        { nonce: 'expired-05000', purge_at_ms: now - 2 },
        { nonce: 'expired-05001', purge_at_ms: now - 1 },
        { nonce: 'future-row', purge_at_ms: futurePurgeAt },
      ]);
      expect(alarms.at(-1)).toBe(now + STREAM_TICKET_NONCE_SWEEP_INTERVAL_MS);

      await instance.alarm();
      expect(
        sqlite
          .prepare('SELECT nonce FROM stream_ticket_nonces ORDER BY purge_at_ms')
          .all()
          .map(row => row.nonce)
      ).toEqual(['future-row']);
      expect(alarms.at(-1)).toBe(futurePurgeAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the alarm when idle while preserving the migrated schema', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance, alarms, sqlite, deleteAlarmCalls, deleteAllCalls, storage } =
        createNonceDO();
      const expiresAt = now + 60_000;

      await instance.consume('nonce-1', expiresAt);
      vi.setSystemTime(expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
      await instance.alarm();

      expect(rowCount(sqlite)).toBe(0);
      expect(deleteAlarmCalls()).toBe(1);
      expect(deleteAllCalls()).toBe(0);
      expect(await storage.getAlarm()).toBeNull();
      expect(alarms).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('arms the alarm before inserting the nonce row', async () => {
    const { instance, sqlite, storage } = createNonceDO();
    const alarmError = new Error('alarm unavailable');
    storage.setAlarm = async () => {
      throw alarmError;
    };

    await expect(instance.consume('nonce-1', Date.now() + 60_000)).rejects.toThrow(alarmError);

    expect(rowCount(sqlite)).toBe(0);
  });

  it('erases legacy pre-sharding KV state on alarm without an id name', async () => {
    // Evicted objects woken by an alarm have no `ctx.id.name`.
    const { instance, kv, storage, deleteAllCalls, statements, sqlite } = createNonceDO({
      kv: { used: { usedAt: Date.now() } },
      alarm: Date.now(),
    });

    await instance.alarm();

    expect(deleteAllCalls()).toBe(1);
    expect(kv.size).toBe(0);
    expect(statements).toEqual([]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('erases stray legacy alarms that have neither a used marker nor a shard schema', async () => {
    const { instance, kv, storage, deleteAllCalls, statements, sqlite } = createNonceDO({
      alarm: Date.now(),
    });

    await instance.alarm();

    expect(deleteAllCalls()).toBe(1);
    expect(kv.size).toBe(0);
    expect(statements).toEqual([]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('keeps the legacy single-argument consume compatible for previous Worker versions', async () => {
    const expiresAt = Date.now() + 60_000;
    const { instance, kv, alarms, statements, sqlite } = createNonceDO();

    expect(await instance.consume(Number.NaN)).toBe(false);
    expect(await instance.consume(Date.now() - 1)).toBe(false);
    expect(kv.get('used')).toBeUndefined();
    expect(await instance.consume(expiresAt)).toBe(true);
    expect(await instance.consume(expiresAt)).toBe(false);
    expect(kv.get('used')).toBeDefined();
    expect(alarms).toEqual([expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS]);
    expect(statements).toEqual([]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
  });

  it('erases legacy per-nonce objects on alarm without migrating SQLite', async () => {
    const expiresAt = Date.now() + 60_000;
    const { instance, kv, storage, deleteAllCalls, statements, sqlite } = createNonceDO();
    await instance.consume(expiresAt);

    await instance.alarm();

    expect(deleteAllCalls()).toBe(1);
    expect(kv.size).toBe(0);
    expect(statements).toEqual([]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('sweeps a cold shard when its alarm wakes a new instance', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const sqlite = new DatabaseSync(':memory:');
      onTestFinished(() => sqlite.close());
      const kvMap = new Map<string, unknown>();
      const first = createNonceDO({ sqlite, kvMap });
      const expiresAt = now + 60_000;

      expect((await first.instance.consume('nonce-1', expiresAt)).consumed).toBe(true);
      vi.setSystemTime(expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);

      const restarted = createNonceDO({ sqlite, kvMap });
      await restarted.instance.alarm();

      expect(rowCount(sqlite)).toBe(0);
      expect(kvMap.has('used')).toBe(false);
      expect(await restarted.storage.getAlarm()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists the rollout deadline across object restarts so later deploys do not reopen it', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const sqlite = new DatabaseSync(':memory:');
      onTestFinished(() => sqlite.close());
      const kvMap = new Map<string, unknown>();
      const first = createNonceDO({ sqlite, kvMap });

      const firstResult = await first.instance.consume('nonce-1', now + 60_000);
      const deadline = now + STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS + 60_000;
      expect(firstResult.legacyRolloutDeadlineMs).toBe(deadline);

      vi.setSystemTime(deadline + 1);
      const restarted = createNonceDO({ sqlite, kvMap });
      const secondResult = await restarted.instance.consume('nonce-2', deadline + 60_000);

      expect(secondResult.legacyRolloutDeadlineMs).toBe(deadline);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the cached alarm instant when alarm handling fails', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const firstExpiresAt = now + 60_000;
      const secondExpiresAt = now + 200_000;
      const { instance, alarms, storage } = createNonceDO();

      expect((await instance.consume('nonce-1', firstExpiresAt)).consumed).toBe(true);
      expect((await instance.consume('nonce-2', secondExpiresAt)).consumed).toBe(true);
      expect(alarms).toHaveLength(1);

      const originalSetAlarm = storage.setAlarm;
      const failure = new Error('alarm unavailable');
      storage.setAlarm = async () => {
        throw failure;
      };
      vi.setSystemTime(firstExpiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
      await expect(instance.alarm()).rejects.toThrow(failure);
      storage.setAlarm = originalSetAlarm;

      expect((await instance.consume('nonce-3', secondExpiresAt)).consumed).toBe(true);
      expect(alarms).toHaveLength(2);
      expect(alarms[1]).toBe(secondExpiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('server /stream dedicated secret enforcement', () => {
  it('rejects NEXTAUTH_SECRET-signed /stream tickets once CLOUD_AGENT_STREAM_TICKET_SECRET is configured', async () => {
    const dedicatedSecret = 'dedicated-stream-secret';
    const env = { ...createEnv(), CLOUD_AGENT_STREAM_TICKET_SECRET: dedicatedSecret };
    installNonceStore(env);
    const fetch = vi.fn().mockResolvedValue(new Response('upgraded'));
    env.SANDBOX_SESSION.get.mockReturnValue({ fetch });

    const legacyResponse = await fetchWorker(streamRequest(signStreamTicket()), env);
    expect(legacyResponse.status).toBe(401);
    expect(await legacyResponse.text()).toBe('Invalid ticket signature');
    expect(fetch).not.toHaveBeenCalled();

    const dedicatedTicket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        nonce: 'nonce-dedicated-stream',
      },
      dedicatedSecret,
      { algorithm: 'HS384', expiresIn: 60, audience: 'cloud-agent-stream' }
    );
    const dedicatedResponse = await fetchWorker(streamRequest(dedicatedTicket), env);
    expect(dedicatedResponse.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed on /stream in production when STS omits CLOUD_AGENT_STREAM_TICKET_SECRET', async () => {
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'cloud-agent-next',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-12-23T00:00:00.000Z',
      secrets: { NEXTAUTH_SECRET: { value: secret, version: 1 } },
      missing: ['CLOUD_AGENT_STREAM_TICKET_SECRET'],
    }));
    const env = {
      ...createEnv(),
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    };
    installNonceStore(env);

    const response = await fetchWorker(streamRequest(signStreamTicket()), env);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe(
      'CLOUD_AGENT_STREAM_TICKET_SECRET is not configured on the worker'
    );
    expect(getBundle).toHaveBeenCalled();
  });
});
