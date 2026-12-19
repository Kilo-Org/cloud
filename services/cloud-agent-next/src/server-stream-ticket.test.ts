import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  STREAM_TICKET_NONCE_ALARM_WINDOW_MS,
  STREAM_TICKET_NONCE_SHARD_COUNT,
  StreamTicketNonceDO,
  consumeStreamTicketNonce,
  streamTicketNonceAlarmAt,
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
  env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((shard: string) => shard);
  env.STREAM_TICKET_NONCE_DO.get.mockImplementation((_shard: string) => ({
    consume: async (nonce: string) => {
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

type NonceSqlRow = Record<string, unknown>;

/**
 * Instantiates StreamTicketNonceDO against a real in-memory SQLite database
 * through a DO-storage-shaped mock so SQL, transactions and alarms can be
 * asserted directly without a Workers runtime.
 */
function createNonceDO() {
  const sqlite = new DatabaseSync(':memory:');
  const kv = new Map<string, unknown>();
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const stats = {
    transactions: 0,
    transactionSyncCalls: 0,
    setAlarmCalls: 0,
    deleteAlarmCalls: 0,
    deleteAllCalls: 0,
  };
  let alarmAt: number | null = null;

  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      statements.push({ sql: query, params });
      const statement = sqlite.prepare(query);
      const columns = statement.columns();
      const rows = statement.all(...params) as NonceSqlRow[];
      return {
        toArray: () => rows,
        raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };

  const storage = {
    sql,
    kv,
    // Mirrors SQLite-backed Durable Object semantics: only transactionSync
    // wraps storage.sql in a real SQLite transaction. The legacy transaction()
    // API is KV-only.
    transactionSync<T>(fn: () => T): T {
      stats.transactionSyncCalls += 1;
      sqlite.exec('BEGIN');
      try {
        const result = fn();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async transaction<T>(fn: (txn: unknown) => Promise<T>): Promise<T> {
      stats.transactions += 1;
      const snapshot = new Map(kv);
      try {
        return await fn({
          get: async (key: string) => kv.get(key),
          put: async (key: string, value: unknown) => {
            kv.set(key, value);
          },
          delete: async (key: string) => kv.delete(key),
        });
      } catch (error) {
        kv.clear();
        for (const [key, value] of snapshot) kv.set(key, value);
        throw error;
      }
    },
    async getAlarm(): Promise<number | null> {
      return alarmAt;
    },
    async setAlarm(at: number): Promise<void> {
      stats.setAlarmCalls += 1;
      alarmAt = at;
    },
    async deleteAlarm(): Promise<void> {
      stats.deleteAlarmCalls += 1;
      alarmAt = null;
    },
    async deleteAll(): Promise<void> {
      stats.deleteAllCalls += 1;
      const tables = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[];
      for (const table of tables) {
        sqlite.exec(`DROP TABLE IF EXISTS "${table.name.replaceAll('"', '""')}"`);
      }
      kv.clear();
      alarmAt = null;
    },
  };

  const instance = new StreamTicketNonceDO({} as never, {} as never);
  (instance as unknown as { ctx: { storage: typeof storage } }).ctx = { storage };
  return { instance, sqlite, kv, storage, stats, statements, getAlarm: () => alarmAt };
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
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalledWith('nonce-1');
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
    expect(consume).toHaveBeenCalledWith('nonce-1', decoded.exp * 1000);
  });
});

describe('StreamTicketNonceDO shard routing', () => {
  it('maps nonces deterministically onto the fixed shard pool', async () => {
    const env = createEnv();
    env.STREAM_TICKET_NONCE_DO.idFromName.mockImplementation((shard: string) => shard);
    env.STREAM_TICKET_NONCE_DO.get.mockImplementation(() => ({
      consume: vi.fn().mockResolvedValue(true),
    }));
    const expiresAtMs = Date.now() + 60_000;
    const shards = new Set<string>();

    for (let index = 0; index < 500; index += 1) {
      const nonce = `sharded-nonce-${index}`;
      const shard = streamTicketNonceShardName(nonce);
      expect(shard).toBe(streamTicketNonceShardName(nonce));
      expect(shard).toMatch(/^shard:\d+$/);
      const shardIndex = Number(shard.slice('shard:'.length));
      expect(shardIndex).toBeGreaterThanOrEqual(0);
      expect(shardIndex).toBeLessThan(STREAM_TICKET_NONCE_SHARD_COUNT);
      expect(await consumeStreamTicketNonce(env as unknown as Env, nonce, expiresAtMs)).toBe(true);
      expect(env.STREAM_TICKET_NONCE_DO.idFromName).toHaveBeenLastCalledWith(shard);
      shards.add(shard);
    }

    expect(shards.size).toBeGreaterThan(1);
    expect(shards.size).toBeLessThanOrEqual(STREAM_TICKET_NONCE_SHARD_COUNT);
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalledWith('sharded-nonce-0');
  });

  it('rejects empty, non-finite, and expired inputs before routing', async () => {
    const env = createEnv();
    const expiresAtMs = Date.now() + 60_000;

    expect(await consumeStreamTicketNonce(env as unknown as Env, '', expiresAtMs)).toBe(false);
    expect(await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', Date.now() - 1)).toBe(
      false
    );
    expect(
      await consumeStreamTicketNonce(env as unknown as Env, 'nonce-1', Number.POSITIVE_INFINITY)
    ).toBe(false);
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
  });
});

describe('StreamTicketNonceDO alarm lifecycle', () => {
  it('sets a coalesced alarm past the ticket expiry on first consume', async () => {
    const expiresAt = Date.now() + 60_000;
    const { instance, getAlarm, sqlite } = createNonceDO();

    const consumed = await instance.consume('nonce-1', expiresAt);

    expect(consumed).toBe(true);
    expect(STREAM_TICKET_NONCE_ALARM_GRACE_MS).toBeGreaterThan(0);
    const scheduled = streamTicketNonceAlarmAt(expiresAt);
    expect(scheduled).toBeGreaterThanOrEqual(expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
    expect(getAlarm()).toBe(scheduled);
    expect(
      sqlite
        .prepare('SELECT nonce, retain_until_ms FROM consumed_nonces')
        .all()
        .map(row => ({ ...row }))
    ).toEqual([
      { nonce: 'nonce-1', retain_until_ms: expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS },
    ]);
  });

  it('rejects expired, non-finite, and empty inputs without writing or arming', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const { instance, getAlarm, sqlite, stats, statements } = createNonceDO();

      expect(await instance.consume('', now + 60_000)).toBe(false);
      expect(await instance.consume('nonce-1', now)).toBe(false);
      expect(await instance.consume('nonce-1', now - 1)).toBe(false);
      expect(await instance.consume('nonce-1', Number.NaN)).toBe(false);
      expect(await instance.consume('nonce-1', Number.POSITIVE_INFINITY)).toBe(false);
      expect(stats.transactions).toBe(0);
      expect(stats.setAlarmCalls).toBe(0);
      expect(getAlarm()).toBeNull();
      expect(statements).toEqual([]);
      expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual(
        []
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('fast-paths replays with a read-only primary-key lookup', async () => {
    const { instance, getAlarm, stats, statements } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    expect(await instance.consume('nonce-1', expiresAt)).toBe(true);
    const transactionSyncsAfterFirst = stats.transactionSyncCalls;
    const transactionsAfterFirst = stats.transactions;
    const statementsAfterFirst = statements.length;
    const alarmAfterFirst = getAlarm();
    expect(transactionSyncsAfterFirst).toBe(1);
    expect(transactionsAfterFirst).toBe(0);

    expect(await instance.consume('nonce-1', expiresAt)).toBe(false);

    expect(stats.transactions).toBe(transactionsAfterFirst);
    expect(stats.transactionSyncCalls).toBe(transactionSyncsAfterFirst);
    expect(getAlarm()).toBe(alarmAfterFirst);
    expect(stats.setAlarmCalls).toBe(1);
    const replayStatements = statements.slice(statementsAfterFirst);
    expect(replayStatements).toHaveLength(1);
    expect(replayStatements[0]?.sql).toMatch(
      /^SELECT 1 AS found FROM consumed_nonces WHERE nonce = \? LIMIT 1$/
    );
  });

  it('shares one coalesced alarm for nonces in the same batch window', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const boundary =
        Math.ceil((now + 120_000) / STREAM_TICKET_NONCE_ALARM_WINDOW_MS) *
        STREAM_TICKET_NONCE_ALARM_WINDOW_MS;
      const firstExpiresAt = boundary - STREAM_TICKET_NONCE_ALARM_GRACE_MS - 1_000;
      const secondExpiresAt = boundary - STREAM_TICKET_NONCE_ALARM_GRACE_MS - 2_000;
      expect(streamTicketNonceAlarmAt(firstExpiresAt)).toBe(boundary);
      expect(streamTicketNonceAlarmAt(secondExpiresAt)).toBe(boundary);
      const { instance, getAlarm, stats } = createNonceDO();

      expect(await instance.consume('nonce-a', firstExpiresAt)).toBe(true);
      expect(await instance.consume('nonce-b', secondExpiresAt)).toBe(true);

      expect(getAlarm()).toBe(boundary);
      expect(stats.setAlarmCalls).toBe(1);
      expect(stats.transactionSyncCalls).toBe(2);
      expect(stats.transactions).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects replay during the grace window and after alarm pruning', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const expiresAt = now + 60_000;
      const scheduled = streamTicketNonceAlarmAt(expiresAt);
      const { instance, sqlite, getAlarm } = createNonceDO();

      expect(await instance.consume('nonce-1', expiresAt)).toBe(true);
      expect(getAlarm()).toBe(scheduled);

      vi.setSystemTime(expiresAt + 1);
      expect(await instance.consume('nonce-1', expiresAt)).toBe(false);
      expect(sqlite.prepare('SELECT nonce FROM consumed_nonces').all()).toHaveLength(1);

      vi.setSystemTime(scheduled);
      await instance.alarm();
      expect(sqlite.prepare('SELECT nonce FROM consumed_nonces').all()).toEqual([]);
      expect(await instance.consume('nonce-1', expiresAt)).toBe(false);
      expect(getAlarm()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('batch-prunes expired nonces, keeps live rows, and reschedules the next alarm', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const firstExpiresAt = now + 30_000;
      const secondExpiresAt = now + 240_000;
      const firstAlarm = streamTicketNonceAlarmAt(firstExpiresAt);
      const secondAlarm = streamTicketNonceAlarmAt(secondExpiresAt);
      expect(secondAlarm).toBeGreaterThan(firstAlarm);
      const { instance, sqlite, getAlarm } = createNonceDO();

      expect(await instance.consume('nonce-first', firstExpiresAt)).toBe(true);
      expect(await instance.consume('nonce-second', secondExpiresAt)).toBe(true);
      expect(getAlarm()).toBe(firstAlarm);

      vi.setSystemTime(firstAlarm);
      await instance.alarm();

      expect(
        sqlite
          .prepare('SELECT nonce FROM consumed_nonces ORDER BY nonce')
          .all()
          .map(row => ({ ...row }))
      ).toEqual([{ nonce: 'nonce-second' }]);
      expect(getAlarm()).toBe(secondAlarm);

      vi.setSystemTime(secondAlarm);
      await instance.alarm();

      expect(sqlite.prepare('SELECT nonce FROM consumed_nonces').all()).toEqual([]);
      expect(getAlarm()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('query-plans expiry cleanup through the retain_until_ms index', async () => {
    const { instance, sqlite } = createNonceDO();
    await instance.consume('nonce-1', Date.now() + 60_000);

    const table = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'consumed_nonces'")
      .get() as { sql: string };
    expect(table.sql).toMatch(/WITHOUT ROWID/i);
    const plan = sqlite
      .prepare('EXPLAIN QUERY PLAN DELETE FROM consumed_nonces WHERE retain_until_ms <= ?')
      .all(1_700_000_000_000) as { detail: string }[];
    expect(plan.map(row => row.detail).join('\n')).toContain('consumed_nonces_retain_until_ms_idx');
  });

  it('does not record the nonce when arming the alarm fails', async () => {
    const { instance, sqlite, storage, stats } = createNonceDO();
    const expiresAt = Date.now() + 60_000;
    const originalSetAlarm = storage.setAlarm;
    storage.setAlarm = async () => {
      throw new Error('alarm unavailable');
    };

    await expect(instance.consume('nonce-1', expiresAt)).rejects.toThrow('alarm unavailable');

    expect(sqlite.prepare('SELECT nonce FROM consumed_nonces').all()).toEqual([]);
    expect(stats.transactionSyncCalls).toBe(0);
    storage.setAlarm = originalSetAlarm;
    expect(await instance.consume('nonce-1', expiresAt)).toBe(true);
    expect(stats.setAlarmCalls).toBe(1);
    expect(stats.transactionSyncCalls).toBe(1);
  });

  it('records only one winner for overlapping consumes of the same nonce', async () => {
    const { instance, stats } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    const results = await Promise.all([
      instance.consume('nonce-1', expiresAt),
      instance.consume('nonce-1', expiresAt),
    ]);

    expect(results.map(Boolean).sort()).toEqual([false, true]);
    expect(stats.transactionSyncCalls).toBe(1);
  });

  it('re-arms the next alarm when consume overlaps an alarm that cleared the previous one', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const firstExpiresAt = now + 30_000;
      const firstAlarm = streamTicketNonceAlarmAt(firstExpiresAt);
      const secondExpiresAt = now + 240_000;
      const secondAlarm = streamTicketNonceAlarmAt(secondExpiresAt);
      const { instance, storage, getAlarm } = createNonceDO();

      expect(await instance.consume('nonce-first', firstExpiresAt)).toBe(true);
      expect(getAlarm()).toBe(firstAlarm);

      vi.setSystemTime(firstAlarm);
      const originalDeleteAlarm = storage.deleteAlarm;
      let releaseDeleteAlarm!: () => void;
      const deleteAlarmStarted = new Promise<void>(resolve => {
        storage.deleteAlarm = async () => {
          resolve();
          await new Promise<void>(resolveRelease => {
            releaseDeleteAlarm = resolveRelease;
          });
          await originalDeleteAlarm();
        };
      });

      const alarmPromise = instance.alarm();
      const consumePromise = instance.consume('nonce-second', secondExpiresAt);
      await deleteAlarmStarted;
      expect(getAlarm()).toBe(firstAlarm);
      releaseDeleteAlarm();
      await Promise.all([alarmPromise, consumePromise]);
      storage.deleteAlarm = originalDeleteAlarm;

      expect(getAlarm()).toBe(secondAlarm);
      expect(await instance.consume('nonce-second', secondExpiresAt)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the legacy single-argument consume contract for pre-shard workers', async () => {
    const { instance, kv, sqlite, stats } = createNonceDO();
    const expiresAt = Date.now() + 60_000;

    expect(await instance.consume(expiresAt)).toBe(true);
    expect(await instance.consume(expiresAt)).toBe(false);
    expect(kv.get('used')).toBeDefined();
    expect(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'consumed_nonces'")
        .all()
    ).toEqual([]);

    await instance.alarm();

    expect(stats.deleteAllCalls).toBe(1);
    expect(kv.size).toBe(0);
  });

  it('deletes all legacy pre-shard storage when consumed_nonces is absent', async () => {
    const { instance, storage, stats, sqlite } = createNonceDO();
    await storage.setAlarm(Date.now() + 60_000);

    await instance.alarm();

    expect(stats.deleteAllCalls).toBe(1);
    expect(stats.setAlarmCalls).toBeGreaterThan(0);
    expect(stats.deleteAlarmCalls).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
    expect(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'consumed_nonces'")
        .all()
    ).toEqual([]);
  });
});
