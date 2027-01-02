import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  buildGlanceableSnapshot,
  buildOpaqueScopeKey,
} from '../../../../packages/app-shared/src/glanceable-agents-snapshot';
import { getWorkerDb } from '@kilocode/db/client';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  FIXTURE_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import {
  MAX_GIT_BRANCH_LENGTH,
  VIEWER_PING_FRAME,
  VIEWER_PONG_FRAME,
} from '@kilocode/session-ingest-contracts';
import { STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import type { RecordCheckResult } from '@kilocode/verify';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { NotificationChannelDO, NotificationsService } from '../../../notifications/src/index';
import {
  GLANCEABLE_APPROVAL_MIN_INTERVAL_MS,
  GLANCEABLE_DELIVERY_MIN_INTERVAL_MS,
} from '../../../notifications/src/lib/glanceable-refresh';
import * as relayAuth from '../middleware/kilo-jwt-auth';
import { CLI_RELAY_GRANT_HEADER } from './cli-relay-grant';
import {
  sendPushNotifications,
  type ExpoPushMessage,
} from '../../../notifications/src/lib/expo-push';
import type * as ExpoPushModule from '../../../notifications/src/lib/expo-push';
import type { Env } from '../env';
import * as utsGate from '../uts-user-gate';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';

// Mock only the runtime base classes; the producers, coordinator, and delivery adapter stay real.
vi.mock('cloudflare:workers', () => {
  class WorkerBase {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { DurableObject: WorkerBase, WorkerEntrypoint: WorkerBase };
});
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
const relayFence = vi.hoisted(() => ({
  send: vi.fn(
    async (
      _db: unknown,
      _owner: string,
      _ids: readonly string[],
      send: (retired: ReadonlySet<string>) => void,
      _options?: {
        onStalePersonalLineage?: (stale: ReadonlySet<string>) => void;
        personalLineageWitnesses?: readonly {
          sessionId: string;
          witness: readonly { id: string; parent: string | null }[];
        }[];
      }
    ) => send(new Set())
  ),
}));
vi.mock('../services/session-creation-fence', () => ({
  readCommittedSessionRetirement: async () => false,
  sendWithSessionRetirementFence: relayFence.send,
}));
vi.mock('../../../notifications/src/lib/expo-push', async importOriginal => ({
  ...(await importOriginal<typeof ExpoPushModule>()),
  sendPushNotifications: vi.fn(),
}));

// The relay drains a queued CLI frame after a scheduler wait; tests deliver immediately.
beforeEach(() => {
  vi.stubGlobal('scheduler', { wait: async () => undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const sessionIngestMocks = vi.hoisted(() => ({
  resetAttentionStatusOnCliDisconnect: vi.fn(async () => undefined),
  claimSessionReadyPush: vi.fn(async () => undefined),
  getSessionIngestDO: vi.fn(),
}));

vi.mock('./SessionIngestDO', () => ({
  getSessionIngestDO: sessionIngestMocks.getSessionIngestDO,
}));

const sessionAccessMocks = vi.hoisted(() => ({
  resolveAccessibleKiloSession: vi.fn(),
}));

vi.mock('../services/session-access', () => ({
  resolveAccessibleKiloSession: sessionAccessMocks.resolveAccessibleKiloSession,
  verifyVerifiedKiloSessionAccess: vi.fn(),
}));

const organizationSsoMocks = vi.hoisted(() => ({
  admitsInteractiveOrganizationCredential: vi.fn(
    async (
      _db: unknown,
      _params: { amr?: readonly string[]; ssoOrganizationId?: string }
    ): Promise<boolean> => true
  ),
  readInteractiveOrganizationAccess: vi.fn(
    async (
      _db: unknown,
      _params: { amr?: readonly string[]; ssoOrganizationId?: string }
    ): Promise<'admitted' | 'sso_required'> => 'admitted'
  ),
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  ...organizationSsoMocks,
}));

import {
  ALARM_ATTENTION_RESET_BATCH_LIMIT,
  ALARM_PENDING_COMMAND_PAGE_LIMIT,
  ALARM_READY_PUSH_BATCH_LIMIT,
  ALLOWED_VIEWER_COMMANDS,
  CLI_ABSENCE_ATTENTION_RESET_MS,
  CONNECTION_SCOPED_VIEWER_COMMANDS,
  MAX_CATALOG_RESULT_BYTES,
  MAX_DURABLE_RESULT_BYTES,
  PENDING_COMMAND_PAGE_SIZE,
  PENDING_COMMAND_RETRY_BACKOFF_MS,
  UserConnectionDO,
} from './UserConnectionDO';
import {
  MAX_HEARTBEAT_FRAME_SESSIONS,
  MAX_HEARTBEAT_SESSIONS,
  MAX_HEARTBEAT_TITLE_LENGTH,
  type Instance,
} from '../types/user-connection-protocol';

type MockWS = {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
  _attachment: unknown;
  _tags: string[];
  serializeAttachment(att: unknown): void;
  deserializeAttachment(): unknown;
};

function createMockWs(tags: string[] = [], attachment?: unknown): MockWS {
  const ws: MockWS = {
    send: vi.fn(),
    close: vi.fn(),
    readyState: 1,
    _attachment: attachment ?? null,
    _tags: tags,
    serializeAttachment(att: unknown) {
      ws._attachment = att;
    },
    deserializeAttachment() {
      return ws._attachment;
    },
  };
  return ws;
}

type FakeListOptions = {
  prefix?: string;
  startAfter?: string;
  limit?: number;
};

function listStoreEntries<T>(store: Map<string, unknown>, opts?: FakeListOptions): Map<string, T> {
  const prefix = opts?.prefix ?? '';
  const keys = [...store.keys()]
    .filter(
      key => key.startsWith(prefix) && (opts?.startAfter === undefined || key > opts.startAfter)
    )
    .sort();
  const limited = opts?.limit === undefined ? keys : keys.slice(0, opts.limit);
  return new Map(limited.map(key => [key, store.get(key) as T]));
}

/** In-memory Map-backed KV fake for ctx.storage (put/get/delete/list/alarm). */
function makeStorageFake() {
  const store = new Map<string, unknown>();
  let alarmTime: number | null = null;
  return {
    store,
    kv: {
      get: (key: string) => store.get(key),
      put: (key: string, value: unknown) => {
        store.set(key, value);
      },
      delete: (key: string) => store.delete(key),
      list: <T = unknown>(opts?: FakeListOptions): Map<string, T> => listStoreEntries(store, opts),
    },
    deleteAlarm: vi.fn(async () => {
      alarmTime = null;
    }),
    put: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    get: vi.fn(
      async <T = unknown>(key: string | string[]): Promise<T | Map<string, T> | undefined> => {
        if (Array.isArray(key)) {
          const values = new Map<string, T>();
          for (const item of key) {
            if (store.has(item)) values.set(item, store.get(item) as T);
          }
          return values;
        }
        return store.get(key) as T | undefined;
      }
    ),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn(async <T = unknown>(opts?: FakeListOptions): Promise<Map<string, T>> => {
      return listStoreEntries<T>(store, opts);
    }),
    // The glanceable deferral reads the current alarm before re-arming it, so
    // the fake must model the alarm rather than return `undefined`.
    getAlarm: vi.fn(async () => alarmTime),
    setAlarm: vi.fn(async (scheduledTime: number | Date) => {
      alarmTime = typeof scheduledTime === 'number' ? scheduledTime : scheduledTime.getTime();
    }),
  };
}

function createMockCtx() {
  const sockets: MockWS[] = [];
  const storage = makeStorageFake();
  let webSocketAutoResponse: { request: string; response: string } | null = null;
  return {
    sockets,
    storage,
    getWebSocketAutoResponse: () => webSocketAutoResponse,
    addSocket(ws: MockWS) {
      sockets.push(ws);
    },
    removeSocket(ws: MockWS) {
      const idx = sockets.indexOf(ws);
      if (idx !== -1) sockets.splice(idx, 1);
    },
    build() {
      return {
        id: { name: 'usr_legacy', toString: () => 'do-id-legacy' },
        getWebSockets(tag?: string): MockWS[] {
          if (!tag) return [...sockets];
          return sockets.filter(ws => ws._tags.includes(tag));
        },
        acceptWebSocket(ws: MockWS, tags: string[]) {
          ws._tags = tags;
          sockets.push(ws);
        },
        getTags(ws: MockWS) {
          return ws._tags;
        },
        setWebSocketAutoResponse(pair?: { request: string; response: string }) {
          webSocketAutoResponse = pair ?? null;
        },
        getWebSocketAutoResponse: () => webSocketAutoResponse,
        storage,
        // Auto-run waitUntil work so delayed readyPush / rename catch-up settle in tests.
        waitUntil: vi.fn((p: Promise<unknown>) => {
          void Promise.resolve(p).catch(() => undefined);
        }),
      };
    },
  };
}

/** Drain microtasks so waitUntil-scheduled async IIFEs settle. */
async function flushAsync(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

/**
 * The aggregate delivery coordinator wakes a device at most once per account
 * scope per `GLANCEABLE_DELIVERY_MIN_INTERVAL_MS`, deferring a change inside the
 * window to the Durable Object alarm. The glanceable cases below assert the
 * connection DO's own per-status-change trigger, so step the wall clock past
 * the window between heartbeats. An approval-carrying refresh uses the shorter
 * `GLANCEABLE_APPROVAL_MIN_INTERVAL_MS` floor instead, so `advance` steps the
 * clock by an exact amount. The windows themselves are covered by
 * `services/notifications/src/lib/glanceable-refresh.test.ts`.
 */
function useDeliveryWindowClock(): {
  tick: () => void;
  advance: (ms: number) => void;
} {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    tick: () => {
      now += GLANCEABLE_DELIVERY_MIN_INTERVAL_MS + 1_000;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeSession(
  id: string,
  status = 'busy',
  title = 'Test',
  parentSessionId?: string,
  platform?: string
) {
  const base = platform ? { id, status, title, platform } : { id, status, title };
  return parentSessionId ? { ...base, parentSessionId } : base;
}

function parseSent(ws: MockWS, callIndex = 0): unknown {
  const call = ws.send.mock.calls[callIndex];
  if (!call) throw new Error(`No send call at index ${callIndex}`);
  return JSON.parse(call[0] as string);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function allSent(ws: MockWS): Record<string, unknown>[] {
  return ws.send.mock.calls.map(c => {
    const parsed: unknown = JSON.parse(String(c[0]));
    if (!isRecord(parsed)) {
      throw new Error(`Expected JSON object but got: ${String(c[0])}`);
    }
    return parsed;
  });
}

/** Extract the correlationId that was sent to CLI for a given command. */
function getCorrelationId(cliWs: MockWS, callIndex = 0): string {
  const msgs = allSent(cliWs);
  const cmdMsgs = msgs.filter(m => m.type === 'command');
  const msg = cmdMsgs[callIndex];
  if (!msg) throw new Error(`No command call at index ${callIndex}`);
  return msg.id as string;
}

/** Instantiate a fresh DO with a mock context. Returns the DO and helpers. */
function setup(env: Partial<Env> = {}) {
  const mockCtx = createMockCtx();
  const ctx = mockCtx.build();
  // The relay fence is mocked at the module boundary, so a connection string satisfies the
  // queued event path without a database.
  const doInstance = new UserConnectionDO(
    ctx as never,
    {
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      ...env,
    } as Env
  );
  return { doInstance, ctx, mockCtx };
}

describe('viewer keepalive auto-response', () => {
  it('registers the static ping/pong pair on the Durable Object context', () => {
    const { mockCtx } = setup();
    expect(mockCtx.getWebSocketAutoResponse()).toEqual({
      request: VIEWER_PING_FRAME,
      response: VIEWER_PONG_FRAME,
    });
  });
});

describe('UTS CLI relay authorization', () => {
  it('only claims persisted personal sessions and stops routing at expiry', async () => {
    const fixture = await createUtsFixture();
    const issuedAt = Math.floor(Date.now() / 1000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(issuedAt * 1000);
    const token = await fixture.mint({
      aud: 'session-ingest',
      scope: 'session-ingest:live.connect',
      exp: issuedAt + 5,
    });
    const { kid } = decodeProtectedHeader(token);
    const { exp } = decodeJwt(token);
    if (exp === undefined) throw new Error('Missing fixture expiry');
    const { doInstance, mockCtx } = setup({
      ...databaseEnv(),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    });
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => ({
          rows: [{ id: 'personal', parent: null, root: 'personal', path: ['personal'] }],
        }),
      }) as never
    );
    addCliSocket(mockCtx, 'legacy', [makeSession('organization')]);
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal-cli',
      kiloUserId: 'fixture-user',
      sessions: [],
      grant: {
        kid,
        sid: FIXTURE_SESSION,
        issuedAt,
        expiresAt: exp * 1000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const confirmationId = crypto.randomUUID();
    const heartbeat = JSON.stringify({
      type: 'heartbeat',
      confirmationId,
      sessions: ['personal', 'organization', 'foreign', 'unknown'].map(id => makeSession(id)),
    });
    try {
      await doInstance.webSocketMessage(cli as never, heartbeat);
      expect(
        doInstance
          .getActiveSessions()
          .map(row => [row.id, row.connectionId])
          .sort()
      ).toEqual([
        ['organization', 'legacy'],
        ['personal', 'personal-cli'],
      ]);
      expect(allSent(cli)).toContainEqual({
        type: 'heartbeat_ack',
        confirmationId,
        confirmedSessionIds: ['personal'],
      });

      clock.mockReturnValue(exp * 1000);
      cli.send.mockClear();
      await doInstance.webSocketMessage(cli as never, heartbeat);
      expect(cli.send).not.toHaveBeenCalled();
      expect(cli.close).toHaveBeenCalledWith(4001, 'renew relay token');
      expect(doInstance.getActiveSessions().map(row => row.id)).toEqual(['organization']);

      const revoked = createMockWs(['cli', 'uts-cli'], {
        role: 'cli',
        connectionId: 'revoked-cli',
        kiloUserId: 'fixture-user',
        sessions: [],
        grant: {
          kid,
          sid: FIXTURE_REVOKED_SESSION,
          issuedAt,
          expiresAt: (issuedAt + 10) * 1000,
          personal: true,
        },
      });
      mockCtx.addSocket(revoked);
      await doInstance.webSocketMessage(revoked as never, heartbeat);
      expect(revoked.close).toHaveBeenCalledWith(4401, 'relay authorization failed');
      expect(revoked.send).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('does not let a row outside the personal lineage take a retained slot', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => ({
          rows: [{ id: 'eligible', parent: null, root: 'eligible', path: ['eligible'] }],
        }),
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const confirmationId = crypto.randomUUID();
    const sessions = [
      ...Array.from({ length: MAX_HEARTBEAT_SESSIONS }, (_, index) =>
        makeSession(`foreign-${index}`)
      ),
      makeSession('eligible'),
    ];
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({ type: 'heartbeat', confirmationId, sessions })
      );

      expect(doInstance.getActiveSessions().map(row => row.id)).toEqual(['eligible']);
      expect(allSent(cli)).toContainEqual({
        type: 'heartbeat_ack',
        confirmationId,
        confirmedSessionIds: ['eligible'],
      });
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('repeats a personal lineage read once when it fails at the transport and delivers the frame', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          if (reads === 1) throw new Error('Connection terminated unexpectedly');
          return { rows: [{ id: 'personal', parent: null, root: 'personal', path: ['personal'] }] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: {},
        })
      );

      expect(reads).toBe(2);
      expect(allSent(web)).toContainEqual(
        expect.objectContaining({ type: 'event', sessionId: 'personal' })
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'db_operation_retry',
          attempt: 1,
          operation: 'relay_lineage_read',
          reason: 'connection_lost',
        })
      );
    } finally {
      warn.mockRestore();
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('refuses the event frame when both personal lineage read attempts fail', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          throw new Error('Connection terminated unexpectedly');
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: {},
        })
      );

      expect(reads).toBe(2);
      expect(allSent(web).some(message => message.type === 'event')).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'Relay lineage lookup failed',
        expect.objectContaining({
          attempt: 2,
          operation: 'relay_lineage_read',
          sqlState: null,
          reason: 'connection_lost',
        })
      );
    } finally {
      warn.mockRestore();
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('does not repeat a personal lineage read that fails at the statement', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          throw Object.assign(new Error('Failed query'), { cause: { code: '57014' } });
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: {},
        })
      );

      expect(reads).toBe(1);
      expect(allSent(web).some(message => message.type === 'event')).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'Relay lineage lookup failed',
        expect.objectContaining({
          attempt: 1,
          operation: 'relay_lineage_read',
          sqlState: '57014',
          reason: 'statement_timeout',
        })
      );
    } finally {
      warn.mockRestore();
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('delivers a same-session burst larger than one relay batch', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const personalRow = { id: 'personal', parent: null, root: 'personal', path: ['personal'] };
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          return { rows: [personalRow] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    try {
      const frames = Array.from({ length: 65 }, (_, index) =>
        doInstance.webSocketMessage(
          cli as never,
          JSON.stringify({
            type: 'event',
            sessionId: 'personal',
            event: 'message.updated',
            data: { index },
          })
        )
      );
      await Promise.all(frames);

      expect(web.close).not.toHaveBeenCalled();
      expect(reads).toBe(1);
      const delivered = allSent(web).filter(message => message.type === 'event');
      expect(delivered).toHaveLength(65);
      expect(delivered.map(message => (message.data as { index: number }).index)).toEqual(
        Array.from({ length: 65 }, (_, index) => index)
      );
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('normalizes an oversized part update across a relay batch boundary without dropping it', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const personalRow = { id: 'personal', parent: null, root: 'personal', path: ['personal'] };
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => ({ rows: [personalRow] }),
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const waitGate = Promise.withResolvers<void>();
    vi.stubGlobal('scheduler', { wait: async () => waitGate.promise });
    try {
      const frames = Array.from({ length: 64 }, (_, index) =>
        doInstance.webSocketMessage(
          cli as never,
          JSON.stringify({
            type: 'event',
            sessionId: 'personal',
            event: 'message.updated',
            data: { index },
          })
        )
      );
      frames.push(
        doInstance.webSocketMessage(
          cli as never,
          JSON.stringify({
            type: 'event',
            sessionId: 'personal',
            event: 'message.part.updated',
            data: { text: 'x'.repeat(2 * 1024 * 1024 + 1) },
          })
        )
      );
      await flushAsync();
      waitGate.resolve();
      await Promise.all(frames);

      expect(web.close).not.toHaveBeenCalled();
      const delivered = allSent(web).filter(message => message.type === 'event');
      expect(delivered).toHaveLength(65);
      expect(
        delivered.slice(0, 64).map(message => (message.data as { index: number }).index)
      ).toEqual(Array.from({ length: 64 }, (_, index) => index));
      expect(delivered[64]).toMatchObject({
        type: 'event',
        sessionId: 'personal',
        event: 'session.transcript.invalidate',
        data: null,
      });
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
      vi.unstubAllGlobals();
    }
  });

  it('bounds the relay overflow queue and resyncs viewers instead of buffering without limit', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const personalRow = { id: 'personal', parent: null, root: 'personal', path: ['personal'] };
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => ({ rows: [personalRow] }),
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const waitGate = Promise.withResolvers<void>();
    vi.stubGlobal('scheduler', { wait: async () => waitGate.promise });
    try {
      const frames = Array.from({ length: 129 }, (_, index) =>
        doInstance.webSocketMessage(
          cli as never,
          JSON.stringify({
            type: 'event',
            sessionId: 'personal',
            event: 'message.updated',
            data: { index },
          })
        )
      );
      await flushAsync();
      await Promise.all(frames);
      waitGate.resolve();
      await flushAsync();

      expect(web.close).toHaveBeenCalledWith(1012, 'session stream resync required');
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
      vi.unstubAllGlobals();
    }
  });

  it('reads no personal lineage for an event with no subscribed viewer', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          return { rows: [] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: {},
        })
      );

      expect(reads).toBe(0);
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('shares one personal lineage read across concurrent outbound subscription notices', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const personalRow = { id: 'personal', parent: null, root: 'personal', path: ['personal'] };
    const lineage = Promise.withResolvers<{ rows: (typeof personalRow)[] }>();
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          return lineage.promise;
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValue({
      kiloSessionId: 'fixture-session',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const firstViewer = addWebSocket(mockCtx, 'viewer-1');
    const secondViewer = addWebSocket(mockCtx, 'viewer-2');
    try {
      const subscribing = [firstViewer, secondViewer].map(viewer =>
        doInstance.webSocketMessage(
          viewer as never,
          JSON.stringify({ type: 'subscribe', sessionId: 'personal' })
        )
      );
      await vi.waitFor(() => expect(reads).toBe(1));
      lineage.resolve({ rows: [personalRow] });
      await Promise.all(subscribing);
      await flushAsync();

      expect(reads).toBe(1);
      expect(
        allSent(cli).filter(
          message => message.type === 'subscribe' && message.sessionId === 'personal'
        )
      ).toHaveLength(2);
    } finally {
      verify.mockRestore();
      sessionAccessMocks.resolveAccessibleKiloSession.mockReset();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('drops a stale unsubscribe that a new viewer overtakes during the lineage retry', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const personalRow = { id: 'personal', parent: null, root: 'personal', path: ['personal'] };
    const repeatStarted = Promise.withResolvers<void>();
    const repeatFinish = Promise.withResolvers<{ rows: (typeof personalRow)[] }>();
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          if (reads === 2) throw new Error('Connection terminated unexpectedly');
          if (reads === 3) {
            repeatStarted.resolve();
            return repeatFinish.promise;
          }
          return { rows: [personalRow] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValue({
      kiloSessionId: 'fixture-session',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const firstViewer = addWebSocket(mockCtx, 'viewer-1');
    const secondViewer = addWebSocket(mockCtx, 'viewer-2');
    try {
      await doInstance.webSocketMessage(
        firstViewer as never,
        JSON.stringify({ type: 'subscribe', sessionId: 'personal' })
      );
      await flushAsync();
      expect(allSent(cli)).toContainEqual({ type: 'subscribe', sessionId: 'personal' });

      await doInstance.webSocketMessage(
        firstViewer as never,
        JSON.stringify({ type: 'unsubscribe', sessionId: 'personal' })
      );
      await repeatStarted.promise;
      await doInstance.webSocketMessage(
        secondViewer as never,
        JSON.stringify({ type: 'subscribe', sessionId: 'personal' })
      );
      await flushAsync();

      repeatFinish.resolve({ rows: [personalRow] });
      await flushAsync();

      const sent = allSent(cli).filter(message => message.sessionId === 'personal');
      expect(sent.filter(message => message.type === 'subscribe')).toHaveLength(2);
      expect(sent.filter(message => message.type === 'unsubscribe')).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'db_operation_retry', operation: 'relay_lineage_read' })
      );
    } finally {
      warn.mockRestore();
      verify.mockRestore();
      sessionAccessMocks.resolveAccessibleKiloSession.mockReset();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('keeps a subscription notice on a non-personal grant while the viewers move', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValue({
      kiloSessionId: 'fixture-session',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'granted-cli',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: false,
      },
    });
    mockCtx.addSocket(cli);
    const firstViewer = addWebSocket(mockCtx, 'viewer-1');
    const secondViewer = addWebSocket(mockCtx, 'viewer-2');
    try {
      await doInstance.webSocketMessage(
        firstViewer as never,
        JSON.stringify({ type: 'subscribe', sessionId: 'personal' })
      );
      await flushAsync();
      expect(allSent(cli)).toContainEqual({ type: 'subscribe', sessionId: 'personal' });

      // Hold the unsubscribe's grant check until the second viewer has subscribed.
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<{ ok: true }>();
      verify.mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
      });
      await doInstance.webSocketMessage(
        firstViewer as never,
        JSON.stringify({ type: 'unsubscribe', sessionId: 'personal' })
      );
      await entered.promise;
      await doInstance.webSocketMessage(
        secondViewer as never,
        JSON.stringify({ type: 'subscribe', sessionId: 'personal' })
      );
      await flushAsync();
      release.resolve({ ok: true });
      await flushAsync();

      const sent = allSent(cli).filter(message => message.sessionId === 'personal');
      expect(sent.filter(message => message.type === 'subscribe')).toHaveLength(2);
      expect(sent.filter(message => message.type === 'unsubscribe')).toHaveLength(1);
    } finally {
      verify.mockRestore();
      sessionAccessMocks.resolveAccessibleKiloSession.mockReset();
    }
  });

  it('routes a grandchild to its verified root and drops sends after an owner transfer', async () => {
    const { doInstance, mockCtx, ctx } = setup(databaseEnv());
    const db = drizzle(async () => ({ rows: [] }));
    let personal = true;
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => ({
          rows: personal
            ? [
                { id: 'root', parent: null, root: 'root', path: ['root'] },
                { id: 'child', parent: 'root', root: 'root', path: ['child', 'root'] },
                {
                  id: 'grandchild',
                  parent: 'child',
                  root: 'root',
                  path: ['grandchild', 'child', 'root'],
                },
              ]
            : [],
        }),
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [
        makeSession('root'),
        makeSession('child', 'idle', 'Child', 'root'),
        makeSession('grandchild', 'idle', 'Grandchild', 'child'),
      ],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const replacement = addCliSocket(mockCtx, 'replacement');
    const web = addWebSocket(mockCtx, 'viewer', ['root']);
    const event = JSON.stringify({
      type: 'event',
      sessionId: 'grandchild',
      parentSessionId: 'root',
      event: 'message.updated',
      data: {},
    });
    try {
      await doInstance.webSocketMessage(cli as never, event);
      expect(allSent(web)).toContainEqual(
        expect.objectContaining({ type: 'event', sessionId: 'grandchild', parentSessionId: 'root' })
      );
      web.send.mockClear();

      const entered = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<{ ok: true }>();
      verify.mockImplementation(() => {
        entered.resolve();
        return pending.promise;
      });
      const rename = doInstance.notifySessionRenamed('root', 'Updated');
      const lateEvent = doInstance.webSocketMessage(cli as never, event);
      await entered.promise;
      sendHeartbeat(doInstance, replacement, [makeSession('root')]);
      pending.resolve({ ok: true });
      await expect(rename).resolves.toEqual({ delivered: false });
      await lateEvent;
      expect(allSent(web).some(message => message.type === 'event')).toBe(false);
      expect(allSent(cli).some(message => message.event === 'session.renamed')).toBe(false);
      expect(ctx.storage.store.get('rename:root')).toMatchObject({ title: 'Updated' });

      sendHeartbeat(doInstance, replacement, []);
      const confirmationId = crypto.randomUUID();
      const heartbeat = JSON.stringify({
        type: 'heartbeat',
        confirmationId,
        sessions: [
          makeSession('root'),
          makeSession('child', 'idle', 'Child', 'root'),
          makeSession('grandchild', 'idle', 'Grandchild', 'child'),
        ],
      });
      await doInstance.webSocketMessage(cli as never, heartbeat);
      expect(allSent(cli)).toContainEqual({
        type: 'heartbeat_ack',
        confirmationId,
        confirmedSessionIds: ['root', 'child', 'grandchild'],
      });
      cli.send.mockClear();

      const checking = Promise.withResolvers<void>();
      const check = Promise.withResolvers<{ ok: true }>();
      verify.mockImplementation(() => {
        checking.resolve();
        return check.promise;
      });
      const finalEvent = doInstance.webSocketMessage(cli as never, event);
      const finalRename = doInstance.notifySessionRenamed('root', 'Moved');
      const finalClaim = doInstance.webSocketMessage(cli as never, heartbeat);
      await checking.promise;
      personal = false;
      relayFence.send.mockImplementationOnce(async (_db, _owner, _ids, _send, options) => {
        options?.onStalePersonalLineage?.(new Set(['grandchild']));
      });
      check.resolve({ ok: true });
      await expect(finalRename).resolves.toEqual({ delivered: false });
      await Promise.all([finalEvent, finalClaim]);
      expect(allSent(web).some(message => message.type === 'event')).toBe(false);
      expect(allSent(cli)).toContainEqual({
        type: 'heartbeat_ack',
        confirmationId,
        confirmedSessionIds: [],
      });
      expect(allSent(cli)).not.toContainEqual({
        type: 'system',
        event: 'session.renamed',
        data: { sessionId: 'root', title: 'Moved' },
      });
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('does not persist a rehydrated reply that expires while verifying its grant', async () => {
    const { doInstance, mockCtx, ctx } = setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const entered = Promise.withResolvers<void>();
    const authorized = Promise.withResolvers<{ ok: true }>();
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockImplementation(() => {
      entered.resolve();
      return authorized.promise;
    });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'restored-cli',
      kiloUserId: 'fixture-user',
      sessions: [],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(now / 1000),
        expiresAt: now + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const viewer = addWebSocket(mockCtx, 'viewer');
    const key = 'pendingCommand/fixture';
    await ctx.storage.put(key, {
      originalId: 'viewer-request',
      command: 'list_directories',
      targetConnectionId: 'restored-cli',
      targetGrantSid: FIXTURE_SESSION,
      expiresAt: now + 500,
      webConnectionId: 'viewer',
      state: 'pending',
    });
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({ type: 'response', id: 'fixture', result: { directories: [] } })
      );
      await entered.promise;
      clock.mockReturnValue(now + 500);
      authorized.resolve({ ok: true });
      await Promise.all(ctx.waitUntil.mock.calls.map(([task]) => task));
      expect(await ctx.storage.get(key)).toMatchObject({ state: 'done', error: expect.anything() });
      expect(await ctx.storage.get(key)).not.toHaveProperty('result');
      expect(allSent(viewer).filter(message => message.type === 'response')).toEqual([]);
    } finally {
      authorized.resolve({ ok: true });
      clock.mockRestore();
      verify.mockRestore();
    }
  });

  it('drops a fenced relay frame whose sending grant expired before the fence released', async () => {
    vi.stubGlobal('scheduler', { wait: async () => undefined });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    vi.mocked(getWorkerDb).mockReturnValue(drizzle(async () => ({ rows: [] })) as never);
    const { doInstance, mockCtx } = setup({
      ...databaseEnv(),
    });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'granted-cli',
      kiloUserId: 'usr_1',
      sessions: [],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(now / 1000),
        expiresAt: now + 60_000,
        personal: false,
      },
    });
    mockCtx.addSocket(cli);
    const viewer = addWebSocket(mockCtx, 'viewer', ['alpha']);
    const event = (id: string) =>
      JSON.stringify({ type: 'event', sessionId: 'alpha', event: 'message.updated', data: { id } });
    try {
      await doInstance.webSocketMessage(cli as never, event('live'));
      expect(allSent(viewer).filter(message => message.type === 'event')).toEqual([
        expect.objectContaining({ sessionId: 'alpha', data: { id: 'live' } }),
      ]);

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      relayFence.send.mockImplementationOnce(async (_db, _owner, _ids, send) => {
        entered.resolve();
        await release.promise;
        send(new Set());
      });
      const held = doInstance.webSocketMessage(cli as never, event('held'));
      await entered.promise;
      clock.mockReturnValue(now + 60_000);
      release.resolve();
      await held;
      expect(allSent(viewer).filter(message => message.type === 'event')).toEqual([
        expect.objectContaining({ sessionId: 'alpha', data: { id: 'live' } }),
      ]);
      expect(cli.close).toHaveBeenCalledWith(4001, 'renew relay token');
    } finally {
      clock.mockRestore();
      verify.mockRestore();
      vi.unstubAllGlobals();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('names the retirement fence failure that forced the viewer resync', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const cli = createMockWs(['cli'], {
      role: 'cli',
      connectionId: 'cli-1',
      kiloUserId: 'usr_1',
      sessions: [],
    });
    mockCtx.addSocket(cli);
    const viewer = addWebSocket(mockCtx, 'viewer', ['alpha']);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      relayFence.send.mockRejectedValueOnce(
        Object.assign(new Error('Failed query: select 1'), {
          name: 'DrizzleQueryError',
          cause: { code: '58000' },
        })
      );

      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'alpha',
          event: 'message.updated',
          data: { id: 'dropped' },
        })
      );

      expect(allSent(viewer).filter(message => message.type === 'event')).toEqual([]);
      expect(viewer.close).toHaveBeenCalledWith(1012, 'session stream resync required');
      // The line keeps its message for the monitor and now names the operation and the fault.
      expect(error).toHaveBeenCalledWith('Unable to relay live events; viewers must resync', {
        operation: 'relay_retirement_fence',
        errorClass: 'DrizzleQueryError',
        sqlState: '58000',
        reason: 'driver_error',
      });
    } finally {
      error.mockRestore();
    }
  });

  it('names a failed viewer write apart from a database failure', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const cli = createMockWs(['cli'], {
      role: 'cli',
      connectionId: 'cli-1',
      kiloUserId: 'usr_1',
      sessions: [],
    });
    mockCtx.addSocket(cli);
    const viewer = addWebSocket(mockCtx, 'viewer', ['alpha']);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const send = vi.spyOn(viewer, 'send').mockImplementationOnce(() => {
      throw new Error('socket is not open');
    });
    try {
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'alpha',
          event: 'message.updated',
          data: { id: 'undelivered' },
        })
      );

      // A released frame that a socket rejects is not a database fault, and the
      // viewer still has to resync because the frame is gone.
      expect(send).toHaveBeenCalledTimes(1);
      expect(viewer.close).toHaveBeenCalledWith(1012, 'session stream resync required');
      expect(error).toHaveBeenCalledWith('Unable to relay live events; viewers must resync', {
        operation: 'relay_frame_delivery',
        errorClass: 'Error',
      });
    } finally {
      send.mockRestore();
      error.mockRestore();
    }
  });

  it('reuses personal event lineage across sequential frames and invalidates it', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const personalRow = { id: 'personal', parent: null, root: 'personal', path: ['personal'] };
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          return { rows: [personalRow] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const sendEvent = (index: number) =>
      doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: { index },
        })
      );
    try {
      for (let index = 0; index < 5; index += 1) await sendEvent(index);
      expect(reads).toBe(1);
      expect(allSent(web).filter(message => message.type === 'event')).toHaveLength(5);

      await doInstance.clearSession('ancestor');
      // Clearing also authorizes the outbound unsubscribe notice on its fresh-read path.
      await flushAsync();
      expect(reads).toBe(2);
      await sendEvent(5);
      expect(reads).toBe(3);

      await doInstance.notifySessionEvent({
        type: 'session.deleted',
        data: {
          source: 'v2',
          sessionId: 'ancestor',
          parentSessionId: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'web',
          deletedAt: '2026-01-01T00:00:02.000Z',
        },
      });
      await sendEvent(6);
      expect(reads).toBe(4);
      expect(allSent(web).filter(message => message.type === 'event')).toHaveLength(7);
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('resolves personal lineage freshly when a cached root is stale', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    let currentRow: Record<string, unknown> = {
      id: 'personal',
      parent: null,
      root: 'personal',
      path: ['personal'],
    };
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          return { rows: [currentRow] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal'), makeSession('new-root')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const sendEvent = (parentSessionId: string | undefined, index: number) =>
      doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          event: 'message.updated',
          data: { index },
        })
      );
    try {
      await sendEvent(undefined, 0);
      expect(reads).toBe(1);

      currentRow = {
        id: 'personal',
        parent: 'new-root',
        root: 'new-root',
        path: ['personal', 'new-root'],
      };
      await sendEvent('new-root', 1);
      expect(reads).toBe(2);
      expect(
        allSent(web).filter(
          message => message.type === 'event' && (message.data as { index: number }).index === 1
        )
      ).toHaveLength(1);

      currentRow = {
        id: 'personal',
        parent: 'newer-root',
        root: 'newer-root',
        path: ['personal', 'newer-root'],
      };
      relayFence.send.mockImplementationOnce(async (_db, _owner, _ids, _send, options) => {
        options?.onStalePersonalLineage?.(new Set(['personal']));
      });
      await sendEvent('new-root', 2);
      expect(reads).toBe(3);
      expect(
        allSent(web).some(
          message => message.type === 'event' && (message.data as { index: number }).index === 2
        )
      ).toBe(false);
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('does not share an in-flight personal lineage read across different expected roots', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const oldRead = Promise.withResolvers<{ rows: Record<string, unknown>[] }>();
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          if (reads === 1) return oldRead.promise;
          return {
            rows: [
              {
                id: 'personal',
                parent: 'new-root',
                root: 'new-root',
                path: ['personal', 'new-root'],
              },
            ],
          };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal'), makeSession('new-root')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const sendEvent = (parentSessionId: string | undefined, index: number) =>
      doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          event: 'message.updated',
          data: { index },
        })
      );
    try {
      const first = sendEvent(undefined, 0);
      await vi.waitFor(() => expect(reads).toBe(1));
      const second = sendEvent('new-root', 1);
      await second;

      expect(reads).toBe(2);
      expect(
        allSent(web).filter(
          message => message.type === 'event' && (message.data as { index: number }).index === 1
        )
      ).toHaveLength(1);

      oldRead.resolve({
        rows: [{ id: 'personal', parent: null, root: 'personal', path: ['personal'] }],
      });
      await first;
      expect(allSent(web).filter(message => message.type === 'event')).toHaveLength(2);
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('lets a joined personal lineage read retry after a shared transient failure', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const firstAttempt = Promise.withResolvers<{ rows: Record<string, unknown>[] }>();
    let reads = 0;
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => {
          reads += 1;
          if (reads === 1) return firstAttempt.promise;
          if (reads === 2) throw new Error('Connection terminated unexpectedly');
          return { rows: [{ id: 'personal', parent: null, root: 'personal', path: ['personal'] }] };
        },
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const sendEvent = (index: number) =>
      doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: { index },
        })
      );
    try {
      const owner = sendEvent(0);
      await vi.waitFor(() => expect(reads).toBe(1));
      const joined = sendEvent(1);
      await flushAsync();
      firstAttempt.reject(new Error('Connection terminated unexpectedly'));
      await Promise.all([owner, joined]);

      expect(reads).toBe(3);
      const delivered = allSent(web).filter(message => message.type === 'event');
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ data: { index: 1 } });
    } finally {
      warn.mockRestore();
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
    }
  });

  it('validates every distinct personal witness for one session in a batch', async () => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    let currentRow: Record<string, unknown> = {
      id: 'personal',
      parent: null,
      root: 'personal',
      path: ['personal'],
    };
    const db = drizzle(async () => ({ rows: [] }));
    vi.mocked(getWorkerDb).mockReturnValue(
      Object.assign(db, {
        execute: async () => ({ rows: [currentRow] }),
      }) as never
    );
    const verify = vi.spyOn(relayAuth, 'checkCliRelayGrant').mockResolvedValue({ ok: true });
    const cli = createMockWs(['cli', 'uts-cli'], {
      role: 'cli',
      connectionId: 'personal',
      kiloUserId: 'fixture-user',
      sessions: [makeSession('personal'), makeSession('new-root')],
      grant: {
        sid: FIXTURE_SESSION,
        kid: 'uts-token-fixture',
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        personal: true,
      },
    });
    mockCtx.addSocket(cli);
    const web = addWebSocket(mockCtx, 'viewer', ['personal']);
    const waitGate = Promise.withResolvers<void>();
    vi.stubGlobal('scheduler', { wait: async () => waitGate.promise });
    let capturedWitnesses:
      | readonly {
          sessionId: string;
          witness: readonly { id: string; parent: string | null }[];
        }[]
      | undefined;
    relayFence.send.mockImplementationOnce(async (_db, _owner, _ids, send, options) => {
      capturedWitnesses = options?.personalLineageWitnesses;
      send(new Set());
    });
    try {
      const first = doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          event: 'message.updated',
          data: { index: 0 },
        })
      );
      await flushAsync();
      currentRow = {
        id: 'personal',
        parent: 'new-root',
        root: 'new-root',
        path: ['personal', 'new-root'],
      };
      const second = doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({
          type: 'event',
          sessionId: 'personal',
          parentSessionId: 'new-root',
          event: 'message.updated',
          data: { index: 1 },
        })
      );
      await flushAsync();
      waitGate.resolve();
      await Promise.all([first, second]);

      expect(web.close).not.toHaveBeenCalled();
      expect(capturedWitnesses).toEqual([
        { sessionId: 'personal', witness: [{ id: 'personal', parent: null }] },
        {
          sessionId: 'personal',
          witness: [
            { id: 'personal', parent: 'new-root' },
            { id: 'new-root', parent: null },
          ],
        },
      ]);
      expect(allSent(web).filter(message => message.type === 'event')).toHaveLength(2);
    } finally {
      verify.mockRestore();
      vi.mocked(getWorkerDb).mockReset();
      vi.unstubAllGlobals();
    }
  });
});

/** Route the `create_session` organization check to a member or a non-member. */
function setupOrganizationMembership(isMember: boolean) {
  vi.mocked(getWorkerDb).mockReturnValue(
    drizzle(async (sql: string) => {
      if (sql.includes('organization_memberships')) {
        // The lookup selects the direct role and the inherited role from one row over
        // the live organization; a non-member gets a row with no role.
        return { rows: [[isMember ? 'owner' : null, null]] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }) as never
  );
}

/** Env whose Hyperdrive binding supplies a connection string for that check. */
function databaseEnv(): Partial<Env> {
  return { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as Partial<Env>;
}

function pendingGlanceableKey(userId: string, organizationId: string | null): string {
  return `glanceable-pending:${JSON.stringify([userId, organizationId])}`;
}

function setupGlanceableDelivery(foreignSessionIds: string[] = []) {
  const messages: ExpoPushMessage[] = [];
  vi.mocked(getWorkerDb).mockReturnValue(
    drizzle(async (sql, params) => {
      if (sql.includes('from "cli_sessions_v2"')) {
        return {
          rows: foreignSessionIds.filter(id => params.includes(id)).map(id => [id, 'usr_2', null]),
        };
      }
      if (sql.includes('from "user_activity_tokens"')) return { rows: [] };
      if (sql.includes('from "user_push_tokens"'))
        return { rows: [['ExponentPushToken[ios]', null]] };
      throw new Error(`Unexpected query: ${sql}`);
    }) as never
  );
  vi.mocked(sendPushNotifications).mockImplementation(async incoming => {
    messages.push(...incoming);
    return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
  });
  const storage = makeStorageFake();
  const origin = 'https://app.kilo.ai';
  const token = 'fixture-glanceable-snapshot-token';
  const notificationEnv = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    KILO_WEB_API_BASE_URL: origin,
    STS: {
      mintTokens: async () => ({
        status: 'ok' as const,
        tokens: [
          {
            ...STS_WEB_GLANCEABLE_SNAPSHOT_READ,
            status: 'issued' as const,
            token,
            jti: 'fixture-glanceable-snapshot-jti',
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          },
        ],
      }),
    },
    EXPO_ACCESS_TOKEN: { get: async () => 'test-expo-token' },
    NOTIFICATION_CHANNEL_DO: {
      idFromName: (userId: string) => userId,
      get: () => channel,
    },
  };
  const channel = new NotificationChannelDO(
    {
      storage: {
        ...storage,
        transaction: async (fn: (tx: typeof storage) => Promise<unknown>) => fn(storage),
      },
      waitUntil(promise: Promise<unknown>) {
        void promise.catch(() => undefined);
      },
    } as never,
    notificationEnv as never
  );
  const service = new NotificationsService({} as never, notificationEnv as never);
  const env: Partial<Env> = { NOTIFICATIONS: service as never };
  const result = setup(env);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe(`${origin}/api/internal/glanceable-agents-snapshot`);
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`);
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request body');
    const scope = JSON.parse(init.body) as { userId: string; organizationId: string | null };
    return Response.json(
      buildGlanceableSnapshot({
        ...scope,
        sessions: result.doInstance.getActiveSessions(),
        now: Date.now(),
      })
    );
  });
  let drained = 0;
  async function flushDelivery() {
    await flushAsync();
    const calls = result.ctx.waitUntil.mock.calls;
    while (drained < calls.length) {
      const pending = calls.slice(drained);
      drained = calls.length;
      await Promise.all(pending.map(([promise]) => promise));
    }
  }
  return { ...result, env, messages, channel, channelStorage: storage, flushDelivery };
}

function connectWebSocket(doInstance: UserConnectionDO, connectionId: string): MockWS {
  const client = createMockWs();
  const server = createMockWs();
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = client;
      1 = server;
    }
  );
  vi.stubGlobal(
    'Response',
    class {
      constructor(_body?: BodyInit | null, _init?: ResponseInit) {}
    }
  );

  void doInstance.fetch(
    new Request(`http://local/web?connectionId=${connectionId}&kiloUserId=usr_1`, {
      headers: { Upgrade: 'websocket' },
    })
  );
  return server;
}

function connectCliSocket(doInstance: UserConnectionDO, connectionId: string): MockWS {
  const client = createMockWs();
  const server = createMockWs();
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = client;
      1 = server;
    }
  );
  vi.stubGlobal(
    'Response',
    class {
      constructor(_body?: BodyInit | null, _init?: ResponseInit) {}
    }
  );

  void doInstance.fetch(
    new Request(`http://local/cli?connectionId=${connectionId}`, {
      headers: { Upgrade: 'websocket' },
    })
  );
  return server;
}

/** Create a CLI WebSocket and add it to the context with proper attachment. */
function addCliSocket(
  mockCtx: ReturnType<typeof createMockCtx>,
  connectionId: string,
  sessions: Array<{
    id: string;
    status: string;
    title: string;
    platform?: string;
  }> = [],
  instance?: Instance,
  kiloUserId?: string,
  deviceSessionId?: string
): MockWS {
  const attachment: {
    role: 'cli';
    connectionId: string;
    sessions: typeof sessions;
    instance?: typeof instance;
    kiloUserId?: string;
    deviceSessionId?: string;
  } = { role: 'cli', connectionId, sessions };
  if (instance) attachment.instance = instance;
  if (kiloUserId) attachment.kiloUserId = kiloUserId;
  if (deviceSessionId) attachment.deviceSessionId = deviceSessionId;
  const ws = createMockWs(['cli'], attachment);
  mockCtx.addSocket(ws);
  return ws;
}

/** Create a web WebSocket and add it to the context. */
function addWebSocket(
  mockCtx: ReturnType<typeof createMockCtx>,
  connectionId = 'web-1',
  subscribedSessions: string[] = [],
  kiloUserId = 'usr_1',
  deviceSessionId?: string
): MockWS {
  const attachment = {
    role: 'web' as const,
    connectionId,
    subscribedSessions,
    kiloUserId,
    ...(deviceSessionId ? { deviceSessionId } : {}),
  };
  const ws = createMockWs(['web'], attachment);
  mockCtx.addSocket(ws);
  return ws;
}

/** Send a heartbeat from a CLI ws */
function sendHeartbeat(
  doInstance: UserConnectionDO,
  cliWs: MockWS,
  sessions: Array<{
    id: string;
    status: string;
    title: string;
    gitUrl?: string;
    gitBranch?: string;
    parentSessionId?: string;
    platform?: string;
    scheduledAt?: string | null;
    prLink?: {
      platform: string;
      prUrl: string;
      prNumber: number;
      headRef?: string;
      headSha?: string;
    };
  }>,
  options: {
    protocolVersion?: string;
    capabilities?: { attachments?: boolean; sessionClone?: boolean };
    instance?: Instance;
  } = {}
) {
  const msg = JSON.stringify({
    type: 'heartbeat',
    sessions,
    ...(options.protocolVersion ? { protocolVersion: options.protocolVersion } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options.instance ? { instance: options.instance } : {}),
  });
  void doInstance.webSocketMessage(cliWs as never, msg);
}

/** Send a subscribe from a web ws */
async function sendSubscribe(doInstance: UserConnectionDO, webWs: MockWS, sessionId: string) {
  const msg = JSON.stringify({ type: 'subscribe', sessionId });
  await doInstance.webSocketMessage(webWs as never, msg);
  await flushAsync();
}

/** Send an unsubscribe from a web ws */
function sendUnsubscribe(doInstance: UserConnectionDO, webWs: MockWS, sessionId: string) {
  const msg = JSON.stringify({ type: 'unsubscribe', sessionId });
  void doInstance.webSocketMessage(webWs as never, msg);
}

/** Send a viewer ping from a web ws */
function sendPing(doInstance: UserConnectionDO, webWs: MockWS, nonce: string) {
  const msg = JSON.stringify({ type: 'ping', nonce });
  void doInstance.webSocketMessage(webWs as never, msg);
}

/** Send a command from a web ws. Auto-flushes so durable-before-send
 * dispatch completes before callers inspect CLI state. */
async function sendCommand(
  doInstance: UserConnectionDO,
  webWs: MockWS,
  opts: {
    id: string;
    command: string;
    sessionId?: string;
    connectionId?: string;
    data?: unknown;
    mutationId?: string;
  }
): Promise<void> {
  const msg = JSON.stringify({ type: 'command', ...opts });
  await doInstance.webSocketMessage(webWs as never, msg);
  await flushAsync();
}

/** Send a response from a CLI ws. Durable-before-send means the live
 * response arrives after storage.put; flushAsync settles the waitUntil
 * promise in the test harness. */
async function sendCliResponse(
  doInstance: UserConnectionDO,
  cliWs: MockWS,
  opts: { id: string; result?: unknown; error?: unknown }
): Promise<void> {
  const msg = JSON.stringify({ type: 'response', ...opts });
  void doInstance.webSocketMessage(cliWs as never, msg);
  await flushAsync();
}

function createResultWithSerializedBytes(targetBytes: number): {
  padding: string;
} {
  const framingBytes = new TextEncoder().encode(JSON.stringify({ padding: '' })).byteLength;
  const result = { padding: 'x'.repeat(targetBytes - framingBytes) };
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength !== targetBytes) {
    throw new Error(`Result fixture does not serialize to ${targetBytes} bytes`);
  }
  return result;
}

function createUtf8OversizedResult(): { padding: string } {
  const framingBytes = JSON.stringify({ padding: '' }).length;
  const result = {
    padding: 'é'.repeat(Math.floor((MAX_CATALOG_RESULT_BYTES - framingBytes) / 2) + 1),
  };
  if (
    JSON.stringify(result).length >= MAX_CATALOG_RESULT_BYTES ||
    new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_CATALOG_RESULT_BYTES
  ) {
    throw new Error('UTF-8 catalog fixture does not cross the byte-only boundary');
  }
  return result;
}

/** Trigger CLI disconnect (awaits attention reset before broadcast). */
async function disconnectCli(doInstance: UserConnectionDO, cliWs: MockWS) {
  await doInstance.webSocketClose(cliWs as never, 0, '', false);
}

/** Trigger web disconnect */
function disconnectWeb(doInstance: UserConnectionDO, webWs: MockWS) {
  void doInstance.webSocketClose(webWs as never, 0, '', false);
}

describe('UserConnectionDO', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sessionIngestMocks.resetAttentionStatusOnCliDisconnect.mockReset();
    sessionIngestMocks.resetAttentionStatusOnCliDisconnect.mockResolvedValue(undefined);
    sessionIngestMocks.claimSessionReadyPush.mockReset();
    sessionIngestMocks.getSessionIngestDO.mockReset();
    sessionIngestMocks.getSessionIngestDO.mockReturnValue({
      resetAttentionStatusOnCliDisconnect: sessionIngestMocks.resetAttentionStatusOnCliDisconnect,
      claimSessionReadyPush: sessionIngestMocks.claimSessionReadyPush,
    });
    sessionAccessMocks.resolveAccessibleKiloSession.mockReset();
    sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    organizationSsoMocks.admitsInteractiveOrganizationCredential.mockReset();
    organizationSsoMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(true);
    organizationSsoMocks.readInteractiveOrganizationAccess.mockReset();
    organizationSsoMocks.readInteractiveOrganizationAccess.mockResolvedValue('admitted');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('notifySessionEvent', () => {
    it('broadcasts semantic session events to web sockets only', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const session = {
        source: 'v2' as const,
        sessionId: 'ses_12345678901234567890123456',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        title: 'Test',
        createdOnPlatform: 'web',
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        parentSessionId: null,
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        status: 'idle' as const,
        statusUpdatedAt: null,
      };

      const result = await doInstance.notifySessionEvent({
        type: 'session.created',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      });

      expect(result).toEqual({ delivered: 1 });
      expect(parseSent(webWs)).toEqual({
        type: 'system',
        event: 'session.created',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('broadcasts a live-state frame to every web socket of the owner', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addWebSocket(mockCtx, 'tab-1');
      const second = addWebSocket(mockCtx, 'tab-2');
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      const result = await doInstance.notifySessionEvent({
        type: 'cloud.wakeup.updated',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId: null,
        },
      });

      expect(result).toEqual({ delivered: 2 });
      for (const webWs of [first, second]) {
        expect(parseSent(webWs)).toEqual({
          type: 'system',
          event: 'cloud.wakeup.updated',
          data: {
            v: 1,
            cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
            organizationId: null,
          },
        });
      }
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('keeps organization live-state away from subscription-only web sockets', async () => {
      const organizationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      setupOrganizationMembership(true);
      const { doInstance, mockCtx } = setup();
      const browser = addWebSocket(mockCtx, 'browser');
      const restricted = createMockWs(['web'], {
        role: 'web',
        connectionId: 'restricted',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        replaced: 'subscription',
      });
      mockCtx.addSocket(restricted);
      const data = {
        v: 1 as const,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        organizationId,
      };

      const result = await doInstance.notifySessionEvent({ type: 'cloud.wakeup.updated', data });

      expect(result).toEqual({ delivered: 1 });
      expect(parseSent(browser)).toEqual({
        type: 'system',
        event: 'cloud.wakeup.updated',
        data,
      });
      expect(restricted.send).not.toHaveBeenCalled();

      vi.mocked(getWorkerDb).mockClear();
      const personal = await doInstance.notifySessionEvent({
        type: 'cloud.wakeup.updated',
        data: { ...data, organizationId: null },
      });
      expect(personal).toEqual({ delivered: 2 });
      expect(restricted.send).toHaveBeenCalledTimes(1);
      expect(getWorkerDb).not.toHaveBeenCalled();
    });

    it('fails closed for session and live-state events to a removed organization member', async () => {
      const organizationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      setupOrganizationMembership(false);
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);
      const session = {
        source: 'v2' as const,
        sessionId: 'ses_12345678901234567890123456',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        title: 'Org session',
        createdOnPlatform: 'web',
        organizationId,
        gitUrl: null,
        gitBranch: null,
        parentSessionId: null,
        worktreeId: null,
        status: 'idle' as const,
        statusUpdatedAt: null,
      };

      const sessionResult = await doInstance.notifySessionEvent({
        type: 'session.created',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      });
      const liveStateResult = await doInstance.notifySessionEvent({
        type: 'cloud.wakeup.updated',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId,
        },
      });

      expect(sessionResult).toEqual({ delivered: 0 });
      expect(liveStateResult).toEqual({ delivered: 0 });
      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('fails closed for an invalid organization id without querying membership', async () => {
      setupOrganizationMembership(true);
      vi.mocked(getWorkerDb).mockClear();
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);

      const result = await doInstance.notifySessionEvent({
        type: 'cloud.wakeup.updated',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId: 'org-1',
        },
      });

      expect(result).toEqual({ delivered: 0 });
      expect(webWs.send).not.toHaveBeenCalled();
      expect(getWorkerDb).not.toHaveBeenCalled();
    });

    it('skips membership lookup for an organization event with no eligible web socket', async () => {
      setupOrganizationMembership(false);
      vi.mocked(getWorkerDb).mockClear();
      const { doInstance, mockCtx } = setup();
      const restricted = createMockWs(['web'], {
        role: 'web',
        connectionId: 'restricted',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        replaced: 'subscription',
      });
      mockCtx.addSocket(restricted);

      const result = await doInstance.notifySessionEvent({
        type: 'cloud.wakeup.updated',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        },
      });

      expect(result).toEqual({ delivered: 0 });
      expect(restricted.send).not.toHaveBeenCalled();
      expect(getWorkerDb).not.toHaveBeenCalled();
    });

    it('broadcasts an organization session event to an active member', async () => {
      const organizationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      setupOrganizationMembership(true);
      vi.mocked(getWorkerDb).mockClear();
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);
      const session = {
        source: 'v2' as const,
        sessionId: 'ses_12345678901234567890123456',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        title: 'Org session',
        createdOnPlatform: 'web',
        organizationId,
        gitUrl: null,
        gitBranch: null,
        parentSessionId: null,
        worktreeId: null,
        status: 'idle' as const,
        statusUpdatedAt: null,
      };
      const event = {
        type: 'session.created' as const,
        data: { source: 'v2' as const, session, changedAt: session.updatedAt },
      };

      const result = await doInstance.notifySessionEvent(event);

      expect(result).toEqual({ delivered: 1 });
      expect(parseSent(webWs)).toEqual({
        type: 'system',
        event: 'session.created',
        data: event.data,
      });
      expect(getWorkerDb).toHaveBeenCalledTimes(1);
    });

    it('keeps an organization workspace update away from legacy sockets without SSO admission', async () => {
      const organizationId = '00000000-0000-4000-8000-000000000001';
      setupOrganizationMembership(true);
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
      const { doInstance, mockCtx } = setup();
      const browser = addWebSocket(mockCtx, 'browser');
      const legacy = createMockWs(['web'], {
        role: 'web',
        connectionId: 'legacy',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        legacyInteractive: true,
      });
      mockCtx.addSocket(legacy);
      const data = {
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        organizationId,
      };

      const result = await doInstance.notifySessionEvent({ type: 'workspace.updated', data });

      expect(result).toEqual({ delivered: 1 });
      expect(parseSent(browser)).toEqual({
        type: 'system',
        event: 'workspace.updated',
        data,
      });
      expect(legacy.send).not.toHaveBeenCalled();
    });

    it('does not send session frames after a viewer grant expires', async () => {
      const { doInstance, mockCtx } = setup();
      const cli = addCliSocket(mockCtx, 'cli-1');
      const legacy = addWebSocket(mockCtx, 'legacy');
      const expired = createMockWs(['web'], {
        role: 'web',
        connectionId: 'expired',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        grant: { sub: 'usr_1', sid: crypto.randomUUID(), issuedAt: 1, expiresAt: 2 },
      });
      mockCtx.addSocket(expired);
      sendHeartbeat(doInstance, cli, [makeSession('s1')]);
      expect(legacy.send).toHaveBeenCalled();
      expect(expired.send).not.toHaveBeenCalled();
      await doInstance.alarm();
      expect(expired.close).toHaveBeenCalledWith(1008, 'Sign-in ended');
      expect(legacy.close).not.toHaveBeenCalled();
    });

    it('closes a revoked UTS viewer even without an incoming viewer frame', async () => {
      const fixture = await createUtsFixture();
      const { doInstance, mockCtx } = setup({
        WORKER_ENV: 'development',
        UTS_FEED: fixture.feed,
      });
      const legacy = addWebSocket(mockCtx, 'legacy');
      const now = Math.floor(Date.now() / 1000);
      const revoked = createMockWs(['web'], {
        role: 'web',
        connectionId: 'revoked',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        grant: {
          sub: 'usr_1',
          sid: FIXTURE_REVOKED_SESSION,
          issuedAt: now - 10,
          expiresAt: now + 60,
        },
      });
      mockCtx.addSocket(revoked);
      await doInstance.alarm();
      const cli = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cli, [makeSession('s1')]);
      expect(revoked.close).toHaveBeenCalledWith(1008, 'Sign-in ended');
      expect(revoked.send).not.toHaveBeenCalled();
      expect(legacy.send).toHaveBeenCalled();
    });

    it('serves a UTS-scoped subscription socket frames but never commands, and ends it with its grant', async () => {
      const fixture = await createUtsFixture();
      const { doInstance, mockCtx } = setup({
        WORKER_ENV: 'development',
        UTS_FEED: fixture.feed,
      });
      const now = Math.floor(Date.now() / 1000);
      const subscription = (
        connectionId: string,
        sid: string,
        expiresAt: number,
        checkBy?: number
      ) =>
        createMockWs(['web'], {
          role: 'web',
          connectionId,
          subscribedSessions: [],
          kiloUserId: 'usr_1',
          replaced: 'subscription',
          grant: { sub: 'usr_1', sid, issuedAt: now - 10, expiresAt },
          ...(checkBy === undefined ? {} : { grantCheckBy: checkBy }),
        });
      const live = subscription('live', crypto.randomUUID(), now + 60, Date.now() + 30_000);
      const expired = subscription('expired', crypto.randomUUID(), now - 1, Date.now() + 30_000);
      const revoked = subscription('revoked', FIXTURE_REVOKED_SESSION, now + 60);
      for (const ws of [live, expired, revoked]) mockCtx.addSocket(ws);
      await doInstance.alarm();
      expect(expired.close).toHaveBeenCalledWith(1008, 'Sign-in ended');
      expect(revoked.close).toHaveBeenCalledWith(1008, 'Sign-in ended');
      expect(live.close).not.toHaveBeenCalled();

      const cli = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cli, [makeSession('s1')]);
      expect(live.send).toHaveBeenCalled();
      cli.send.mockClear();
      await sendSubscribe(doInstance, live, 's1');
      expect(allSent(cli)).toContainEqual(
        expect.objectContaining({ type: 'subscribe', sessionId: 's1' })
      );
      live.send.mockClear();
      await doInstance.webSocketMessage(
        cli as never,
        JSON.stringify({ type: 'event', sessionId: 's1', event: 'message.updated', data: {} })
      );
      await flushAsync();
      expect(JSON.stringify(allSent(live))).toContain('message.updated');

      live.send.mockClear();
      cli.send.mockClear();
      await sendCommand(doInstance, live, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      expect(parseSent(live)).toMatchObject({
        type: 'response',
        id: 'cmd-1',
        error: { code: 'COMMAND_NOT_ALLOWED' },
      });
      expect(cli.send).not.toHaveBeenCalled();
      for (const ws of [expired, revoked]) expect(ws.send).not.toHaveBeenCalled();
    });

    describe('scoped viewer boundary', () => {
      let signingFeed: Promise<UtsFixture> | undefined;

      async function openViewer(expiresIn: number) {
        const fixture = await (signingFeed ??= createUtsFixture('production'));
        const start = Math.floor(Date.now() / 1000) * 1000;
        const issuedAt = Math.floor(start / 1000);
        const expiresAt = issuedAt + expiresIn;
        const socket = setup({
          WORKER_ENV: fixture.environment,
          UTS_FEED: fixture.feed,
        });
        const sid = crypto.randomUUID();
        const viewer = createMockWs(['web'], {
          role: 'web',
          connectionId: 'scoped-viewer',
          subscribedSessions: [],
          kiloUserId: 'usr_1',
          grant: { sub: 'usr_1', sid, issuedAt, expiresAt },
          grantCheckBy: start + 30_000,
        });
        socket.mockCtx.addSocket(viewer);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
        return { ...socket, viewer, fixture, start, sid, expiresAt, clock };
      }

      it('does not restore a subscription whose grant ends during its database read', async () => {
        const { doInstance, mockCtx, viewer, expiresAt, clock } = await openViewer(10);
        const cli = addCliSocket(mockCtx, 'cli-1', [makeSession('s1')]);
        const entered = Promise.withResolvers<void>();
        const allowed = Promise.withResolvers<{ organizationId: null }>();
        sessionAccessMocks.resolveAccessibleKiloSession.mockImplementationOnce(async () => {
          entered.resolve();
          return await allowed.promise;
        });
        const subscribing = sendSubscribe(doInstance, viewer, 's1');
        await entered.promise;
        clock.mockReturnValue(expiresAt * 1000);
        await doInstance.alarm();
        allowed.resolve({ organizationId: null });
        await subscribing;

        expect(viewer.deserializeAttachment()).toMatchObject({
          replaced: true,
          subscribedSessions: [],
        });
        expect(allSent(cli)).not.toContainEqual({ type: 'subscribe', sessionId: 's1' });
      });

      it.each([undefined, 'durable-mutation'])(
        'removes an unsent command when the grant ends during persistence (%s)',
        async mutationId => {
          const { doInstance, ctx, mockCtx, viewer, expiresAt, clock } = await openViewer(10);
          const cli = addCliSocket(mockCtx, 'cli-1');
          const persisted = Promise.withResolvers<string>();
          const finished = Promise.withResolvers<void>();
          ctx.storage.put.mockImplementationOnce(async (key, value) => {
            ctx.storage.store.set(key, value);
            persisted.resolve(key);
            await finished.promise;
          });
          const sending = sendCommand(doInstance, viewer, {
            id: 'list',
            command: 'list_models',
            mutationId,
          });
          const key = await persisted.promise;
          expect(key).toMatch(/^pendingCommand\//);
          clock.mockReturnValue(expiresAt * 1000);
          await doInstance.alarm();
          finished.resolve();
          await sending;

          await vi.waitFor(() => expect(ctx.storage.store.has(key)).toBe(false));
          expect(allSent(cli).some(frame => frame.type === 'command')).toBe(false);
        }
      );

      it.each([
        { mutationId: undefined, expires: false },
        { mutationId: 'durable-disconnect', expires: false },
        { mutationId: 'durable-grant-ends', expires: true },
      ])(
        'preserves a terminal outcome committed before the final grant check ($mutationId)',
        async ({ mutationId, expires }) => {
          const { doInstance, ctx, mockCtx, viewer, clock, expiresAt } = await openViewer(10);
          const cli = addCliSocket(mockCtx, 'cli-1');
          const persisted = Promise.withResolvers<string>();
          const finished = Promise.withResolvers<void>();
          ctx.storage.put.mockImplementationOnce(async (key, value) => {
            ctx.storage.store.set(key, value);
            persisted.resolve(key);
            await finished.promise;
          });
          const sending = sendCommand(doInstance, viewer, {
            id: 'list',
            command: 'list_models',
            mutationId,
          });
          const key = await persisted.promise;
          await disconnectCli(doInstance, cli);
          expect(ctx.storage.store.get(key)).toMatchObject({
            state: 'done',
            error: 'CLI disconnected',
          });
          if (expires) clock.mockReturnValue(expiresAt * 1000);
          finished.resolve();
          await sending;
          await flushAsync();

          expect(ctx.storage.store.get(key)).toMatchObject({
            state: 'done',
            error: 'CLI disconnected',
          });
          expect(allSent(cli).some(frame => frame.type === 'command')).toBe(false);
        }
      );

      it('does not renew delivery using a cached copy of the same signed head', async () => {
        const { doInstance, viewer, fixture, start, clock } = await openViewer(90);
        clock.mockReturnValue(start + 28_000);
        fixture.setHeadAgeSeconds(28);
        try {
          await doInstance.alarm();
          expect(viewer.close).not.toHaveBeenCalled();
          expect(viewer.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 30_000 });
          clock.mockReturnValue(start + 30_000);
          await doInstance.alarm();
          expect(viewer.close).toHaveBeenCalledWith(1013, 'Sign-in unavailable');
        } finally {
          fixture.setHeadAgeSeconds(0);
        }
      });

      it('refuses a command during refresh backoff after another viewer loads its revocation', async () => {
        const { doInstance, mockCtx, viewer, fixture, start, sid, clock } = await openViewer(90);
        const cli = addCliSocket(mockCtx, 'cli-1');
        const { kid } = decodeProtectedHeader(
          await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.connect' })
        );
        if (!kid) throw new Error('Missing fixture signing key');
        const keyedViewer = createMockWs(['web'], {
          role: 'web',
          connectionId: 'keyed-viewer',
          subscribedSessions: [],
          kiloUserId: 'usr_1',
          grant: {
            sub: 'usr_1',
            sid: crypto.randomUUID(),
            issuedAt: start / 1000,
            expiresAt: start / 1000 + 90,
            kid,
          },
          grantCheckBy: start + 26_000,
        });
        mockCtx.addSocket(keyedViewer);
        clock.mockReturnValue(start + 20_000);
        fixture.setHeadAgeSeconds(20);
        try {
          await doInstance.alarm();
          expect(viewer.deserializeAttachment()).toMatchObject({ grantRetryAt: start + 25_000 });

          clock.mockReturnValue(start + 21_000);
          fixture.setHeadAgeSeconds(0);
          await fixture.setRevokedSessions([sid]);
          await fixture.setRevokedKids([kid]);
          const other = createMockWs(['web'], {
            role: 'web',
            connectionId: 'other-viewer',
            subscribedSessions: [],
            kiloUserId: 'usr_1',
            grant: {
              sub: 'usr_1',
              sid: crypto.randomUUID(),
              issuedAt: start / 1000,
              expiresAt: start / 1000 + 90,
            },
            grantCheckBy: start + 31_000,
          });
          mockCtx.addSocket(other);
          await doInstance.webSocketMessage(
            other as never,
            JSON.stringify({ type: 'ping', nonce: 'refresh-feed' })
          );
          expect(other.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 51_000 });

          const calls = fixture.calls.head;
          await sendCommand(doInstance, viewer, { id: 'list', command: 'list_models' });
          expect(viewer.close).toHaveBeenCalledWith(1008, 'Sign-in ended');
          expect(allSent(cli).some(frame => frame.type === 'command')).toBe(false);
          expect(fixture.calls.head).toBe(calls);
          await doInstance.alarm();
          expect(keyedViewer.close).toHaveBeenCalledWith(1008, 'Sign-in ended');
        } finally {
          fixture.setHeadAgeSeconds(0);
          await fixture.setRevokedSessions([]);
          await fixture.setRevokedKids([]);
        }
      });

      it('extends delivery to the latest signed head rather than the fetch time', async () => {
        const { doInstance, viewer, fixture, start, clock } = await openViewer(90);
        clock.mockReturnValue(start + 28_000);
        fixture.setHeadAgeSeconds(5);
        try {
          await doInstance.alarm();
          expect(viewer.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 53_000 });
          expect(viewer.close).not.toHaveBeenCalled();
        } finally {
          fixture.setHeadAgeSeconds(0);
        }
      });

      it('retries an unavailable feed within the signed lease without closing the viewer', async () => {
        const { doInstance, ctx, mockCtx, viewer, fixture, start, clock } = await openViewer(90);
        const cli = addCliSocket(mockCtx, 'cli-1');
        await doInstance.webSocketMessage(
          viewer as never,
          JSON.stringify({ type: 'ping', nonce: 'warm' })
        );
        expect(allSent(viewer)).toContainEqual({ type: 'pong', nonce: 'warm' });
        fixture.setAvailable(false);
        try {
          clock.mockReturnValue(start + 20_000);
          sendHeartbeat(doInstance, cli, [makeSession('s1')]);
          await flushAsync();
          expect(ctx.storage.setAlarm).toHaveBeenLastCalledWith(start + 20_000);
          await doInstance.alarm();
          expect(viewer.close).not.toHaveBeenCalled();
          expect(ctx.storage.setAlarm).toHaveBeenLastCalledWith(start + 25_000);
          await doInstance.webSocketMessage(
            viewer as never,
            JSON.stringify({ type: 'ping', nonce: 'during-retry' })
          );
          expect(allSent(viewer)).toContainEqual({ type: 'pong', nonce: 'during-retry' });

          fixture.setAvailable(true);
          clock.mockReturnValue(start + 25_000);
          await doInstance.alarm();
          expect(viewer.close).not.toHaveBeenCalled();
          expect(viewer.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 55_000 });
        } finally {
          fixture.setAvailable(true);
        }
      });

      it('keeps a lease renewed by a concurrent check when an earlier refresh fails', async () => {
        const { doInstance, viewer, start, clock } = await openViewer(90);
        const refused = Promise.withResolvers<RecordCheckResult>();
        vi.spyOn(utsGate, 'checkUtsSession')
          .mockImplementationOnce(() => refused.promise)
          .mockResolvedValueOnce({ ok: true, feedHeadAt: start + 20_000 });
        clock.mockReturnValue(start + 20_000);
        const earlier = doInstance.alarm();
        await doInstance.alarm();
        refused.resolve({ ok: false, status: 503, reason: 'revocation_unavailable' });
        await earlier;

        expect(viewer.close).not.toHaveBeenCalled();
        expect(viewer.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 50_000 });
      });
    });

    it('persists authoritative idle over a question heartbeat before broadcasting and after hibernation', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      const changedAt = '2026-10-22T10:00:02.000Z';
      const snapshotsAtDelivery: Array<Array<{ id: string; status: string }>> = [];
      webWs.send.mockImplementation(() => {
        snapshotsAtDelivery.push(doInstance.getActiveSessions());
        const restored = new UserConnectionDO(ctx as never, {} as Env);
        snapshotsAtDelivery.push(restored.getActiveSessions());
      });

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: changedAt,
          changedAt,
        },
      });

      expect(snapshotsAtDelivery).toMatchObject([
        [{ id: 's1', status: 'idle' }],
        [{ id: 's1', status: 'idle' }],
      ]);
      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', status: 'idle' }]);
      const restored = new UserConnectionDO(ctx as never, {} as Env);
      expect(restored.getActiveSessions()).toMatchObject([{ id: 's1', status: 'idle' }]);
      expect(allSent(webWs).at(-1)).toMatchObject({
        event: 'session.status.updated',
        data: { sessionId: 's1', status: 'idle' },
      });
    });

    it('allows a later undated heartbeat to raise a genuine new question after authoritative idle', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      const changedAt = '2026-10-22T10:00:02.000Z';
      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: changedAt,
          changedAt,
        },
      });
      const restored = new UserConnectionDO(ctx as never, {} as Env);

      sendHeartbeat(restored, cliWs, [makeSession('s1', 'question')]);

      expect(restored.getActiveSessions()).toMatchObject([{ id: 's1', status: 'question' }]);
      expect(allSent(webWs).at(-1)).toMatchObject({
        event: 'sessions.heartbeat',
        data: { sessions: [{ id: 's1', status: 'question' }] },
      });
      expect(new UserConnectionDO(ctx as never, {} as Env).getActiveSessions()).toMatchObject([
        { id: 's1', status: 'question' },
      ]);
    });

    it('preserves distinct same-millisecond explicit transitions in arrival order after hibernation', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: '2026-10-22T10:00:02.000Z',
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });
      webWs.send.mockClear();
      const restored = new UserConnectionDO(ctx as never, {} as Env);

      const result = await restored.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'busy',
          status: 'question',
          statusUpdatedAt: '2026-10-22T10:00:02.000Z',
          changedAt: '2026-10-22T10:00:04.000Z',
        },
      });

      expect(result).toEqual({ delivered: 1 });
      expect(allSent(webWs)).toMatchObject([
        { event: 'session.status.updated', data: { sessionId: 's1', status: 'question' } },
      ]);
      expect(restored.getActiveSessions()).toMatchObject([{ id: 's1', status: 'question' }]);
    });

    it('updates full-row child statuses without erasing another live child raise', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [
        { ...makeSession('root', 'scheduled'), scheduledAt: '2026-10-22T11:00:00.000Z' },
        makeSession('child-1', 'question', 'First child', 'root'),
        makeSession('child-2', 'permission', 'Second child', 'root'),
      ]);
      for (const [sessionId, changedAt] of [
        ['child-2', '2026-10-22T10:00:02.000Z'],
        ['child-1', '2026-10-22T10:00:03.000Z'],
      ]) {
        await doInstance.notifySessionEvent({
          type: 'session.status.updated',
          data: {
            source: 'v2',
            session: {
              source: 'v2',
              sessionId,
              createdAt: '2026-10-22T10:00:00.000Z',
              updatedAt: changedAt,
              title: 'Child',
              createdOnPlatform: 'linux',
              organizationId: null,
              gitUrl: null,
              gitBranch: null,
              parentSessionId: 'root',
              status: 'idle',
              statusUpdatedAt: changedAt,
            },
            previousStatus: sessionId === 'child-2' ? 'permission' : 'question',
            status: 'idle',
            statusUpdatedAt: changedAt,
            changedAt,
          },
        });
        const restored = new UserConnectionDO(ctx as never, {} as Env);
        expect(restored.getActiveSessions()).toMatchObject([
          { id: 'root', status: sessionId === 'child-2' ? 'question' : 'scheduled' },
        ]);
        expect(allSent(webWs).at(-1)).toMatchObject({
          event: 'session.status.updated',
          data: {
            sessionId: 'root',
            status: sessionId === 'child-2' ? 'question' : 'scheduled',
            statusUpdatedAt: null,
            ...(sessionId === 'child-1' ? { scheduledAt: '2026-10-22T11:00:00.000Z' } : {}),
          },
        });
      }
    });

    it('keeps independent child attention when the root itself becomes idle', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [
        makeSession('root', 'question'),
        makeSession('child', 'permission', 'Child', 'root'),
      ]);
      webWs.send.mockClear();

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 'root',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: '2026-10-22T10:00:02.000Z',
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });

      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 'root', status: 'permission' }]);
      expect(new UserConnectionDO(ctx as never, {} as Env).getActiveSessions()).toMatchObject([
        { id: 'root', status: 'permission' },
      ]);
      expect(allSent(webWs)).toMatchObject([
        {
          event: 'session.status.updated',
          data: { sessionId: 'root', status: 'permission', statusUpdatedAt: null },
        },
      ]);
    });

    it('keeps the live snapshot and the broadcast when attachment persistence fails', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      webWs.send.mockClear();
      vi.spyOn(cliWs, 'serializeAttachment').mockImplementation(() => {
        throw new Error('Attachment too large');
      });

      const result = await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });

      expect(result).toEqual({ delivered: 1 });
      expect(allSent(webWs).at(-1)).toMatchObject({
        event: 'session.status.updated',
        data: { sessionId: 's1', status: 'idle' },
      });
      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', status: 'idle' }]);
      // The recovered snapshot keeps the last persisted status: the next
      // heartbeat rewrites the attachment with the live list.
      expect(new UserConnectionDO(ctx as never, {} as Env).getActiveSessions()).toMatchObject([
        { id: 's1', status: 'question' },
      ]);
    });

    it('updates only the current owner when another connected CLI retains an old session row', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const firstCli = addCliSocket(mockCtx, 'cli-1');
      const currentCli = addCliSocket(mockCtx, 'cli-2');
      sendHeartbeat(doInstance, firstCli, [makeSession('s1', 'question')]);
      sendHeartbeat(doInstance, currentCli, [makeSession('s1', 'permission')]);

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'permission',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });

      expect(doInstance.getActiveSessions()).toMatchObject([
        { id: 's1', status: 'idle', connectionId: 'cli-2' },
      ]);
      expect(new UserConnectionDO(ctx as never, {} as Env).getActiveSessions()).toMatchObject([
        { id: 's1', status: 'idle', connectionId: 'cli-2' },
      ]);
      expect(firstCli.deserializeAttachment()).toMatchObject({
        sessions: [{ id: 's1', status: 'question' }],
      });
    });

    it('persists into the open replacement when a closing socket retains the same connection id', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const oldCli = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, oldCli, [makeSession('s1', 'question')]);
      oldCli.readyState = WebSocket.CLOSING;
      const replacement = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, replacement, [makeSession('s1', 'question')]);

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });
      mockCtx.removeSocket(oldCli);
      mockCtx.addSocket(oldCli);
      expect(new UserConnectionDO(ctx as never, {} as Env).getActiveSessions()).toMatchObject([
        { id: 's1', status: 'idle' },
      ]);
      mockCtx.removeSocket(oldCli);

      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', status: 'idle' }]);
      expect(new UserConnectionDO(ctx as never, {} as Env).getActiveSessions()).toMatchObject([
        { id: 's1', status: 'idle' },
      ]);
    });

    it('does not clear the current root owner attention when a former owner child resolves', async () => {
      const { doInstance, mockCtx } = setup();
      const firstCli = addCliSocket(mockCtx, 'cli-1');
      const currentCli = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, firstCli, [
        makeSession('root', 'idle'),
        makeSession('old-child', 'permission', 'Old child', 'root'),
      ]);
      sendHeartbeat(doInstance, currentCli, [
        makeSession('root', 'busy'),
        makeSession('current-child', 'question', 'Current child', 'root'),
      ]);
      webWs.send.mockClear();

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 'old-child',
          previousStatus: 'permission',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });

      expect(doInstance.getActiveSessions()).toMatchObject([
        { id: 'root', status: 'question', connectionId: 'cli-2' },
      ]);
      expect(allSent(webWs)).toMatchObject([
        { event: 'session.status.updated', data: { sessionId: 'old-child', status: 'idle' } },
      ]);
    });

    it('clears unknown authoritative status and obsolete scheduled wake times without inventing idle', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [
        {
          ...makeSession('s1', 'scheduled'),
          scheduledAt: '2026-10-22T11:00:00.000Z',
        },
      ]);

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'scheduled',
          status: null,
          statusUpdatedAt: null,
          changedAt: '2026-10-22T10:00:03.000Z',
        },
      });

      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', status: '' }]);
      const restored = new UserConnectionDO(ctx as never, {} as Env);
      expect(restored.getActiveSessions()).toMatchObject([{ id: 's1', status: '' }]);
      expect(restored.getActiveSessions()[0]).not.toHaveProperty('scheduledAt');
    });

    it('rejects invalid session event payloads without broadcasting', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);

      await expect(
        doInstance.notifySessionEvent({
          type: 'session.created',
          data: { source: 'v1' },
        } as never)
      ).rejects.toThrow();
      expect(webWs.send).not.toHaveBeenCalled();
    });
  });

  describe('hasActiveCliSession', () => {
    it('tracks whether a connected CLI heartbeat currently owns the session', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      expect(doInstance.hasActiveCliSession('ses_1')).toBe(false);

      sendHeartbeat(doInstance, cliWs, [makeSession('ses_1')]);

      expect(doInstance.hasActiveCliSession('ses_1')).toBe(true);

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      expect(doInstance.hasActiveCliSession('ses_1')).toBe(false);
    });

    it('reconstructs live session ownership from a hibernated CLI attachment', async () => {
      const { doInstance, mockCtx } = setup();
      addCliSocket(mockCtx, 'cli-1', [makeSession('ses_1')]);

      expect(doInstance.hasActiveCliSession('ses_1')).toBe(true);
    });
  });

  describe('glanceable aggregate transitions', () => {
    it('delivers rowless personal busy, retry, attention-clear, and idle heartbeats through the real coordinator', async () => {
      const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const clock = useDeliveryWindowClock();
      for (const status of ['busy', 'retry', 'question', 'busy', 'idle']) {
        clock.tick();
        sendHeartbeat(doInstance, cliWs, [makeSession('s1', status)]);
        await flushDelivery();
      }
      expect(messages.map(message => message.data)).toMatchObject([
        { status: 'happy', running: 1, needsInput: 0, idle: 0 },
        // The retry and the question deliver the same counts, because one
        // orange state covers both, but each still delivers: the coordinator
        // resends on a root status change, not on a count change.
        { status: 'happy', running: 0, needsInput: 1, idle: 0 },
        { status: 'happy', running: 0, needsInput: 1, idle: 0 },
        { status: 'happy', running: 1, needsInput: 0, idle: 0 },
        // Idle is a count, not an empty aggregate.
        { status: 'happy', running: 0, needsInput: 0, idle: 1 },
      ]);
      expect(messages.every(message => message._contentAvailable && !message.body)).toBe(true);
      expect(
        messages.every(
          message =>
            message.data?.scopeKey ===
            buildOpaqueScopeKey({ userId: 'usr_1', organizationId: null })
        )
      ).toBe(true);
      expect(messages.every(message => message.data?.organizationBound === false)).toBe(true);
    });

    it('coalesces a permission move inside the short approval floor and delivers it past it', async () => {
      const { doInstance, mockCtx, messages, channel, channelStorage, flushDelivery } =
        setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const clock = useDeliveryWindowClock();
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      await flushDelivery();
      expect(messages).toHaveLength(1);

      // No clock advance: inside the short approval floor. The move is
      // coalesced into a pending record that keeps the approval flag, so its
      // trailing delivery cannot be bounced by the floor it was deferred out of.
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'permission')]);
      await flushDelivery();
      expect(messages).toHaveLength(1);
      const pending = (await channelStorage.get(pendingGlanceableKey('usr_1', null))) as
        | { dueAt: number; approvalChanged?: boolean }
        | undefined;
      expect(pending).toMatchObject({
        userId: 'usr_1',
        organizationId: null,
        approvalChanged: true,
      });
      const delivery = (await channelStorage.get(
        `glanceable:${JSON.stringify(['usr_1', null])}:delivery`
      )) as { deliveredAt: number } | undefined;
      if (!delivery) throw new Error('Expected a shipped delivery record');
      // The floor is measured from the last delivery, so the Approve control
      // can never lag the full 10 s window.
      expect(pending?.dueAt).toBe(delivery.deliveredAt + GLANCEABLE_APPROVAL_MIN_INTERVAL_MS);
      expect(channelStorage.setAlarm).toHaveBeenCalledWith(pending?.dueAt);

      // Past the floor the pending record delivers on the alarm that was armed
      // for it: both counts land without the full window elapsing.
      clock.advance(GLANCEABLE_APPROVAL_MIN_INTERVAL_MS + 1);
      await channel.alarm();
      await flushDelivery();
      expect(messages.map(message => message.data)).toMatchObject([
        { needsInput: 1, needsApproval: 0 },
        { needsInput: 1, needsApproval: 1 },
      ]);
    });

    it('defers a counts-only move inside the delivery window and arms the trailing alarm', async () => {
      const { doInstance, mockCtx, messages, channelStorage, flushDelivery } =
        setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const clock = useDeliveryWindowClock();
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushDelivery();
      expect(messages).toHaveLength(1);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'idle')]);
      await flushDelivery();
      // Deferred to the trailing alarm, not delivered on the spot.
      expect(messages).toHaveLength(1);
      // The deferral is stored and the alarm is armed at its deadline. Without
      // both, the trailing delivery that lands the final counts never runs and
      // the deferral is a silent drop.
      const pending = (await channelStorage.get(pendingGlanceableKey('usr_1', null))) as
        | { dueAt: number }
        | undefined;
      expect(pending).toMatchObject({ userId: 'usr_1', organizationId: null });
      expect(channelStorage.setAlarm).toHaveBeenCalledWith(pending?.dueAt);
    });

    it('does not authorize a foreign-owned row from a real authenticated heartbeat', async () => {
      const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery(['foreign']);
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('foreign')]);
      await flushDelivery();
      expect(messages).toEqual([]);
      expect(allSent(cliWs)).toContainEqual({ type: 'heartbeat_ack' });
    });

    it('names only the heartbeating connection rows in the glanceable refresh', async () => {
      const { doInstance, mockCtx, env, flushDelivery } = setupGlanceableDelivery();
      const service = env.NOTIFICATIONS as unknown as NotificationsService;
      const refreshParams: unknown[] = [];
      service.refreshGlanceableSessions = (async (params: unknown) => {
        refreshParams.push(params);
      }) as never;
      const clock = useDeliveryWindowClock();
      clock.tick();
      const cliA = addCliSocket(mockCtx, 'cli-a', [], undefined, 'usr_1');
      const cliB = addCliSocket(mockCtx, 'cli-b', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliA, [makeSession('a1')]);
      sendHeartbeat(doInstance, cliB, [makeSession('b1')]);
      await flushDelivery();
      refreshParams.length = 0;

      clock.tick();
      sendHeartbeat(doInstance, cliA, [makeSession('a1', 'idle')]);
      await flushDelivery();

      // Only the row whose status moved is named. The other connection's rows
      // are not part of this heartbeat's diff, so they cannot be named.
      expect(refreshParams).toEqual([
        { userId: 'usr_1', cliSessionIds: ['a1'], approvalChangedSessionIds: [] },
      ]);
    });

    it('requests the approval refresh when a session moves to another connection out of permission', async () => {
      const { doInstance, mockCtx, env, flushDelivery } = setupGlanceableDelivery();
      const service = env.NOTIFICATIONS as unknown as NotificationsService;
      const refreshParams: unknown[] = [];
      service.refreshGlanceableSessions = (async (params: unknown) => {
        refreshParams.push(params);
      }) as never;
      const cliA = addCliSocket(mockCtx, 'cli-a', [], undefined, 'usr_1');
      const cliB = addCliSocket(mockCtx, 'cli-b', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliA, [makeSession('s1', 'permission')]);
      await flushDelivery();
      refreshParams.length = 0;

      // The session changes hands while it moves out of `permission`: the
      // previous effective status belongs to the other connection's row.
      sendHeartbeat(doInstance, cliB, [makeSession('s1', 'idle')]);
      await flushDelivery();

      expect(refreshParams).toEqual([
        { userId: 'usr_1', cliSessionIds: ['s1'], approvalChangedSessionIds: ['s1'] },
      ]);
    });

    it('requests the approval refresh when a duplicate root row moves into permission', async () => {
      const { doInstance, mockCtx, env, flushDelivery } = setupGlanceableDelivery();
      const service = env.NOTIFICATIONS as unknown as NotificationsService;
      const refreshParams: unknown[] = [];
      service.refreshGlanceableSessions = (async (params: unknown) => {
        refreshParams.push(params);
      }) as never;
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'idle')]);
      await flushDelivery();
      refreshParams.length = 0;

      // A CLI can advertise the same session once per viewer plus its own
      // status row, so one heartbeat carries the id twice. The row that moves
      // into `permission` must still be named when a later row for the same id
      // repeats the previous status.
      sendHeartbeat(doInstance, cliWs, [
        makeSession('s1', 'permission'),
        makeSession('s1', 'idle'),
      ]);
      await flushDelivery();

      expect(refreshParams).toEqual([
        { userId: 'usr_1', cliSessionIds: ['s1'], approvalChangedSessionIds: ['s1'] },
      ]);
    });

    it('requests the approval refresh when another connection clears a raise on a permission root', async () => {
      const { doInstance, mockCtx, env, flushDelivery } = setupGlanceableDelivery();
      const service = env.NOTIFICATIONS as unknown as NotificationsService;
      const refreshParams: unknown[] = [];
      service.refreshGlanceableSessions = (async (params: unknown) => {
        refreshParams.push(params);
      }) as never;
      const cliA = addCliSocket(mockCtx, 'cli-a', [], undefined, 'usr_1');
      const cliB = addCliSocket(mockCtx, 'cli-b', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliA, [makeSession('root', 'permission')]);
      sendHeartbeat(doInstance, cliB, [makeSession('child', 'question', 'Child', 'root')]);
      await flushDelivery();
      refreshParams.length = 0;

      // Clearing the child raise returns the effective status to the root's own
      // `permission`, which the Approve control reads.
      sendHeartbeat(doInstance, cliB, [makeSession('child', 'busy', 'Child', 'root')]);
      await flushDelivery();

      expect(refreshParams).toEqual([
        { userId: 'usr_1', cliSessionIds: ['root'], approvalChangedSessionIds: ['root'] },
      ]);
    });

    it('resends only when a reorder, rename, or child attention changes the roots', async () => {
      const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const clock = useDeliveryWindowClock();
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2', 'retry')]);
      await flushDelivery();
      // A reorder and a rename leave every root status unchanged: no resend.
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [makeSession('s2', 'retry', 'Renamed'), makeSession('s1')]);
      await flushDelivery();
      // A child raise hoists NEEDS INPUT onto its root, so the counts change.
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [
        makeSession('s1'),
        makeSession('s2', 'retry'),
        makeSession('child', 'question', 'Child', 's1'),
      ]);
      await flushDelivery();
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [
        makeSession('s1'),
        makeSession('s2', 'retry'),
        makeSession('child', 'busy', 'Child', 's1'),
      ]);
      await flushDelivery();
      expect(messages.map(message => message.data)).toMatchObject([
        { running: 1, needsInput: 1, idle: 0 },
        { running: 0, needsInput: 2, idle: 0 },
        { running: 1, needsInput: 1, idle: 0 },
      ]);
    });

    it('ignores child-only heartbeats and disconnects', async () => {
      const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('child', 'busy', 'Child', 'parent')]);
      await flushDelivery();
      await disconnectCli(doInstance, cliWs);
      await flushDelivery();
      expect(messages).toEqual([]);
    });

    it('uses the persisted heartbeat attachment before delivery and after hibernation', async () => {
      const { doInstance, mockCtx, ctx, env, messages, flushDelivery } = setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'retry')]);
      await flushDelivery();
      const restored = new UserConnectionDO(ctx as never, env as Env);
      expect(restored.getActiveSessions()).toMatchObject([{ id: 's1', status: 'retry' }]);
      sendHeartbeat(restored, cliWs, [makeSession('s1', 'retry')]);
      await flushDelivery();
      expect(messages.map(message => message.data)).toMatchObject([{ running: 0, needsInput: 1 }]);
    });

    it('delivers an empty aggregate when a root disappears from the heartbeat', async () => {
      const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const clock = useDeliveryWindowClock();
      clock.tick();
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushDelivery();
      clock.tick();
      sendHeartbeat(doInstance, cliWs, []);
      await flushDelivery();
      expect(messages.map(message => message.data)).toMatchObject([
        { running: 1 },
        { status: 'empty', running: 0, needsInput: 0, idle: 0 },
      ]);
    });

    it.each([true, false])(
      'delivers disconnect without clearing the raise (socket still listed: %s)',
      async listed => {
        const { doInstance, mockCtx, ctx, messages, flushDelivery } = setupGlanceableDelivery();
        const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
        const clock = useDeliveryWindowClock();
        clock.tick();
        sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
        await flushDelivery();
        messages.length = 0;
        if (!listed) mockCtx.removeSocket(cliWs);
        // The disconnect's empty aggregate is a counts-only change and the
        // preceding heartbeat consumed the delivery window, so step the clock
        // past it; otherwise the refresh is deferred to the alarm.
        clock.tick();
        await disconnectCli(doInstance, cliWs);
        await flushDelivery();
        // The raise is held, not cleared: no delegate write happens on the
        // disconnect, so the disconnect broadcast does not wait for one.
        expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
        expect(ctx.storage.store.has('attentionReset:s1')).toBe(true);
        expect(messages.map(message => message.data)).toMatchObject([
          { status: 'empty', running: 0, needsInput: 0, idle: 0 },
        ]);
      }
    );

    it('names the owning root when a disconnecting CLI owned a permission subagent', async () => {
      // A subagent raise carries `permission` on the child row and is only
      // hoisted onto its root for display. The disconnect caller names root ids
      // in `cliSessionIds`, so naming the child id in `approvalChangedSessionIds`
      // would be unknown to the server's batch query, which resolves it to the
      // personal scope — the org scope whose permission cleared would lose the
      // delivery-window exemption and the Approve control would lag a window.
      const { doInstance, mockCtx, env, flushDelivery } = setupGlanceableDelivery();
      const service = env.NOTIFICATIONS as unknown as NotificationsService;
      const refreshParams: unknown[] = [];
      const spy = async (params: unknown) => {
        refreshParams.push(params);
      };
      service.refreshGlanceableSessions = spy as never;
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [
        makeSession('root'),
        makeSession('child', 'permission', 'Child', 'root'),
      ]);
      await flushDelivery();
      refreshParams.length = 0; // the heartbeat's own refresh is a different case
      await disconnectCli(doInstance, cliWs);
      await flushDelivery();
      // The named ids must stay a subset of `cliSessionIds`: the root owns the
      // child's raise, so it is the root's scope that actually moved.
      expect(refreshParams).toEqual([
        { userId: 'usr_1', cliSessionIds: ['root'], approvalChangedSessionIds: ['root'] },
      ]);
    });

    it.each(['cli-1', 'cli-2'])(
      'does not send a stale close after replacement by %s',
      async replacementId => {
        const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery();
        const oldCli = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
        sendHeartbeat(doInstance, oldCli, [makeSession('s1')]);
        await flushDelivery();
        const nextCli = addCliSocket(mockCtx, replacementId, [], undefined, 'usr_1');
        sendHeartbeat(doInstance, nextCli, [makeSession('s1')]);
        await flushDelivery();
        mockCtx.removeSocket(oldCli);
        await disconnectCli(doInstance, oldCli);
        await flushDelivery();
        expect(messages.map(message => message.data)).toMatchObject([{ running: 1 }]);
        expect(doInstance.getActiveSessions()).toMatchObject([
          { id: 's1', connectionId: replacementId },
        ]);
      }
    );

    it('never infers user identity for legacy sockets', async () => {
      const { doInstance, mockCtx, messages, flushDelivery } = setupGlanceableDelivery();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushDelivery();
      await disconnectCli(doInstance, cliWs);
      await flushDelivery();
      expect(messages).toEqual([]);
    });

    it('keeps heartbeat state and acknowledgement when aggregate transport fails', async () => {
      const { doInstance, mockCtx } = setup({
        NOTIFICATIONS: {
          refreshGlanceableSessions: async () => {
            throw new Error('transport unavailable');
          },
        } as unknown as Env['NOTIFICATIONS'],
      });
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'retry')]);
      await flushAsync();
      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', status: 'retry' }]);
      expect(allSent(cliWs)).toContainEqual({ type: 'heartbeat_ack' });
    });
  });

  describe('heartbeat processing', () => {
    it('updates session ownership and persists attachment', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      addWebSocket(mockCtx, 'web-1');

      const sessions = [makeSession('s1'), makeSession('s2')];
      sendHeartbeat(doInstance, cliWs, sessions);

      const att = cliWs.deserializeAttachment() as { sessions: unknown[] };
      expect(att.sessions).toEqual(sessions);
    });

    it('removes session ownership when session disappears from heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      const webWs2 = addWebSocket(mockCtx, 'web-2');
      await sendCommand(doInstance, webWs2, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's2',
      });
      const resp = parseSent(webWs2);
      expect(resp).toMatchObject({
        type: 'response',
        id: 'cmd-1',
        error: 'Session owner not found',
      });
    });

    it('fails an in-flight command when the session owner changes', async () => {
      const { doInstance, mockCtx } = setup();
      const firstOwner = addCliSocket(mockCtx, 'cli-1');
      const nextOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, nextOwner, []);
      firstOwner.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(firstOwner);
      webWs.send.mockClear();

      sendHeartbeat(doInstance, nextOwner, [makeSession('s1')]);
      await flushAsync();

      // The owner-change heartbeat broadcasts sessions.heartbeat and also fires
      // the SESSION_OWNER_CHANGED error response for the in-flight command. The
      // test cares about the latter; find it by type+id.
      expect(allSent(webWs).find(m => m.type === 'response' && m.id === 'cmd-1')).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
      await sendCliResponse(doInstance, firstOwner, {
        id: correlationId,
        result: 'late',
      });
      // The late sendCliResponse is filtered (the pending entry was already
      // removed by the owner-change path) so webWs sees exactly the two
      // messages produced by the owner-change heartbeat itself: the broadcast
      // sessions.heartbeat and the SESSION_OWNER_CHANGED error response.
      expect(webWs.send).toHaveBeenCalledTimes(2);
    });

    it('replays existing web subscriptions when a session gets a new CLI owner', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const cli2 = addCliSocket(mockCtx, 'cli-2');
      addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cli1, [makeSession('s1')]);

      const webWs = mockCtx.sockets.find(s => s._tags.includes('web'))!;
      await sendSubscribe(doInstance, webWs, 's1');

      cli1.send.mockClear();
      cli2.send.mockClear();

      sendHeartbeat(doInstance, cli2, [makeSession('s1')]);

      const cli2Msgs = allSent(cli2);
      expect(cli2Msgs).toContainEqual({ type: 'subscribe', sessionId: 's1' });
    });

    it('broadcasts heartbeat to every web socket regardless of subscription', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const cli2 = addCliSocket(mockCtx, 'cli-2');
      const subWeb = addWebSocket(mockCtx, 'web-sub');
      const otherWeb = addWebSocket(mockCtx, 'web-other');

      sendHeartbeat(doInstance, cli1, [makeSession('s1')]);
      sendHeartbeat(doInstance, cli2, [makeSession('s2')]);

      await sendSubscribe(doInstance, subWeb, 's1');
      await sendSubscribe(doInstance, otherWeb, 's2');
      subWeb.send.mockClear();
      otherWeb.send.mockClear();

      sendHeartbeat(doInstance, cli1, [makeSession('s1')]);

      expect(subWeb.send).toHaveBeenCalledTimes(1);
      expect(parseSent(subWeb)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: { connectionId: 'cli-1' },
      });
      expect(otherWeb.send).toHaveBeenCalledTimes(1);
      expect(parseSent(otherWeb)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: { connectionId: 'cli-1' },
      });
    });

    it('delivers one heartbeat per web socket (delivery count equals ws count)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const web1 = addWebSocket(mockCtx, 'web-1');
      const web2 = addWebSocket(mockCtx, 'web-2');
      const web3 = addWebSocket(mockCtx, 'web-3');

      // No subscriptions — the broadcast must still hit every web socket.
      web1.send.mockClear();
      web2.send.mockClear();
      web3.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      expect(web1.send).toHaveBeenCalledTimes(1);
      expect(web2.send).toHaveBeenCalledTimes(1);
      expect(web3.send).toHaveBeenCalledTimes(1);

      for (const ws of [web1, web2, web3]) {
        const sent = parseSent(ws) as {
          data: { connectionId: string; sessions: unknown[] };
        };
        expect(sent).toMatchObject({
          type: 'system',
          event: 'sessions.heartbeat',
          data: { connectionId: 'cli-1', sessions: [{ id: 's1' }] },
        });
      }
    });

    it('forwards the CLI-reported protocolVersion to every web socket', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        protocolVersion: '1',
      });
      await sendSubscribe(doInstance, webWs, 's1');
      webWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        protocolVersion: '1',
      });

      expect(parseSent(webWs)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: { connectionId: 'cli-1', protocolVersion: '1' },
      });
    });

    it('omits protocolVersion for a legacy CLI that never reports one', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, webWs, 's1');
      webWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      const sent = parseSent(webWs) as { data: Record<string, unknown> };
      expect(sent.data).not.toHaveProperty('protocolVersion');
    });

    it('broadcasts removed-session information to every web socket (no subscriber special-case)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const subWeb = addWebSocket(mockCtx, 'web-sub');
      const otherWeb = addWebSocket(mockCtx, 'web-other');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, subWeb, 's1');
      subWeb.send.mockClear();
      otherWeb.send.mockClear();

      sendHeartbeat(doInstance, cliWs, []);

      expect(subWeb.send).toHaveBeenCalledTimes(1);
      expect(parseSent(subWeb)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: { connectionId: 'cli-1', sessions: [] },
      });
      expect(otherWeb.send).toHaveBeenCalledTimes(1);
      expect(parseSent(otherWeb)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: { connectionId: 'cli-1', sessions: [] },
      });
    });

    it('delivers heartbeat to web sockets that are not subscribed to anything', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: { connectionId: 'cli-1', sessions: [{ id: 's1' }] },
      });
    });

    it('schedules stale alarm on heartbeat', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushAsync();
      expect(ctx.storage.setAlarm).toHaveBeenCalled();
    });

    it('sends heartbeat_ack to CLI socket', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      const msgs = allSent(cliWs);
      expect(msgs).toContainEqual({ type: 'heartbeat_ack' });
    });

    it('keeps the device session binding across heartbeats so revocation can close the CLI', async () => {
      const { doInstance, mockCtx } = setup();
      const deviceSessionId = '11111111-1111-4111-8111-111111111111';
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1', deviceSessionId);

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions: [makeSession('s1')] })
      );

      expect(cliWs.deserializeAttachment()).toMatchObject({ deviceSessionId });
      expect(doInstance.closeDeviceSockets(deviceSessionId)).toBe(1);
      expect(cliWs.close).toHaveBeenCalledWith(1000, 'device session revoked');
    });

    it('rejects a heartbeat session prLink above the PostgreSQL int4 range', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        sendHeartbeat(doInstance, cliWs, [
          {
            id: 's1',
            status: 'busy',
            title: 'PR session',
            gitUrl: 'https://github.com/o/r',
            prLink: {
              platform: 'github',
              prUrl: 'https://github.com/o/r/pull/42',
              prNumber: 2_147_483_648,
            },
          },
        ]);

        expect(doInstance.getActiveSessions()).toEqual([]);
        expect(allSent(webWs).filter(message => message.event === 'sessions.heartbeat')).toEqual(
          []
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('broadcasts a heartbeat session prLink to web sockets', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [
        {
          id: 's1',
          status: 'busy',
          title: 'PR session',
          gitUrl: 'https://github.com/o/r',
          prLink: { platform: 'github', prUrl: 'https://github.com/o/r/pull/42', prNumber: 42 },
        },
      ]);

      expect(parseSent(webWs)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
        data: {
          connectionId: 'cli-1',
          sessions: [
            {
              id: 's1',
              prLink: {
                platform: 'github',
                prUrl: 'https://github.com/o/r/pull/42',
                prNumber: 42,
              },
            },
          ],
        },
      });
    });

    it('drops a heartbeat prLink whose URL names another repo', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [
        {
          id: 's1',
          status: 'busy',
          title: 'Wrong PR session',
          gitUrl: 'https://github.com/acme/widgets',
          prLink: {
            platform: 'github',
            prUrl: 'https://github.com/someone-else/widgets/pull/7',
            prNumber: 7,
          },
        },
      ]);
      await flushAsync();

      const heartbeat = allSent(webWs).find(
        (msg: { event?: string }) => msg.event === 'sessions.heartbeat'
      ) as { data: { sessions: Array<Record<string, unknown>> } };
      expect(heartbeat.data.sessions[0]).not.toHaveProperty('prLink');
      expect(doInstance.getActiveSessions()[0]).not.toHaveProperty('prLink');
    });

    it('drops a heartbeat prLink when the session reports no repository', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        {
          id: 's1',
          status: 'busy',
          title: 'Legacy PR session',
          prLink: { platform: 'github', prUrl: 'https://github.com/o/r/pull/42', prNumber: 42 },
        },
      ]);

      expect(doInstance.getActiveSessions()[0]).not.toHaveProperty('prLink');
    });

    it('projects capabilities.attachments=true on every aggregateSessions row when the owning CLI advertises it', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')], {
        capabilities: { attachments: true },
      });

      const rows = doInstance.getActiveSessions();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.capabilities).toEqual({ attachments: true });
      }
    });

    it('projects the latest connection capabilities onto every sessions.heartbeat row', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);
      await sendSubscribe(doInstance, webWs, 's1');
      webWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')], {
        capabilities: { attachments: true },
      });

      expect(parseSent(webWs)).toMatchObject({
        data: {
          sessions: [
            { id: 's1', capabilities: { attachments: true } },
            { id: 's2', capabilities: { attachments: true } },
          ],
        },
      });

      webWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);
      expect(parseSent(webWs)).toMatchObject({
        data: { sessions: [{ id: 's1' }, { id: 's2' }] },
      });
      const legacyRows = (parseSent(webWs) as { data: { sessions: Record<string, unknown>[] } })
        .data.sessions;
      expect(legacyRows.every(row => !Object.hasOwn(row, 'capabilities'))).toBe(true);

      webWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')], {
        capabilities: { attachments: false },
      });
      expect(parseSent(webWs)).toMatchObject({
        data: {
          sessions: [
            { id: 's1', capabilities: { attachments: false } },
            { id: 's2', capabilities: { attachments: false } },
          ],
        },
      });
    });

    it('omits capabilities from aggregateSessions rows when the latest heartbeat omits the field (legacy CLI)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: true },
      });
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      const rows = doInstance.getActiveSessions();
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('capabilities');
    });

    it('omits capabilities from sessions.heartbeat event envelope when the latest heartbeat omits the field', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: true },
      });
      await sendSubscribe(doInstance, webWs, 's1');
      webWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      const sent = parseSent(webWs) as { data: Record<string, unknown> };
      expect(sent.data).not.toHaveProperty('capabilities');
    });

    it('flips capabilities.attachments from true to false on the next heartbeat (CLI revocation)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: true },
      });
      expect(doInstance.getActiveSessions()[0].capabilities).toEqual({
        attachments: true,
      });

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: false },
      });

      const rows = doInstance.getActiveSessions();
      expect(rows).toHaveLength(1);
      expect(rows[0].capabilities).toEqual({ attachments: false });
    });

    it('flips capabilities.attachments from absent to true when a legacy CLI starts advertising it', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      const legacy = doInstance.getActiveSessions();
      expect(legacy[0]).not.toHaveProperty('capabilities');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: true },
      });

      const upgraded = doInstance.getActiveSessions();
      expect(upgraded[0].capabilities).toEqual({ attachments: true });
    });

    it('flips capabilities.attachments from false to true on the next heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: false },
      });
      expect(doInstance.getActiveSessions()[0].capabilities).toEqual({
        attachments: false,
      });

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')], {
        capabilities: { attachments: true },
      });

      expect(doInstance.getActiveSessions()[0].capabilities).toEqual({
        attachments: true,
      });
    });

    it('projects the same owning-connection capabilities on every session row of a multi-session heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')], {
        capabilities: { attachments: false },
      });

      const rows = doInstance.getActiveSessions();
      expect(rows).toHaveLength(2);
      expect(rows[0].capabilities).toEqual({ attachments: false });
      expect(rows[1].capabilities).toEqual({ attachments: false });
    });

    it('reconstructs capabilities from a hibernated CLI attachment', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = createMockWs(['cli'], {
        role: 'cli',
        connectionId: 'cli-hiber',
        sessions: [makeSession('s1')],
        capabilities: { attachments: true },
      });
      mockCtx.addSocket(cliWs);

      const rows = doInstance.getActiveSessions();
      expect(rows).toHaveLength(1);
      expect(rows[0].capabilities).toEqual({ attachments: true });
    });
  });

  describe('stale connection eviction', () => {
    it('closes stale connection after timeout', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      vi.spyOn(Date, 'now')
        .mockReturnValueOnce(Date.now() + 31_000) // for ensureState check
        .mockReturnValue(Date.now() + 31_000); // for alarm's Date.now()

      await doInstance.alarm();

      expect(cliWs.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
    });

    it('reschedules alarm if other live connections remain', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const staleCli = addCliSocket(mockCtx, 'stale-1');
      const freshCli = addCliSocket(mockCtx, 'fresh-1');

      sendHeartbeat(doInstance, staleCli, [makeSession('s1')]);
      sendHeartbeat(doInstance, freshCli, [makeSession('s2')]);

      ctx.storage.setAlarm.mockClear();

      const now = Date.now();
      const staleTime = now + 31_000;
      vi.spyOn(Date, 'now').mockReturnValue(staleTime);

      sendHeartbeat(doInstance, freshCli, [makeSession('s2')]);
      ctx.storage.setAlarm.mockClear();

      await doInstance.alarm();

      expect(staleCli.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
      expect(freshCli.close).not.toHaveBeenCalled();
      expect(ctx.storage.setAlarm).toHaveBeenCalled();
    });

    it('does not evict connection with recent heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

      await doInstance.alarm();

      expect(cliWs.close).not.toHaveBeenCalled();
    });
  });

  describe('alarm failure boundaries', () => {
    it('keeps checking the remaining viewers and backs off the one that threw', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      const now = Math.floor(start / 1000);
      const viewer = (connectionId: string) =>
        createMockWs(['web'], {
          role: 'web',
          connectionId,
          subscribedSessions: [],
          kiloUserId: 'usr_1',
          grant: {
            sub: 'usr_1',
            sid: crypto.randomUUID(),
            issuedAt: now - 10,
            expiresAt: now + 600,
          },
          grantCheckBy: start + 10_000,
        });
      const failing = viewer('failing');
      const checked = viewer('checked');
      mockCtx.addSocket(failing);
      mockCtx.addSocket(checked);
      const healthy = Promise.withResolvers<RecordCheckResult>();
      const check = vi
        .spyOn(utsGate, 'checkUtsSession')
        .mockRejectedValueOnce(new Error('feed down'))
        .mockReturnValueOnce(healthy.promise);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      ctx.storage.setAlarm.mockClear();

      const alarm = doInstance.alarm();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      // The healthy viewer's check is still pending, so its lease is untouched.
      expect(checked.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 10_000 });

      healthy.resolve({ ok: true, feedHeadAt: start + 60_000 });
      await alarm;

      expect(checked.deserializeAttachment()).toMatchObject({ grantCheckBy: start + 90_000 });
      expect(failing.deserializeAttachment()).toMatchObject({ grantRetryAt: start + 5_000 });
      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(start + 5_000);
      expect(error).toHaveBeenCalledWith('Web grant recheck failed', { errorClass: 'Error' });
      expect(failing.close).not.toHaveBeenCalled();
      error.mockRestore();
      clock.mockRestore();
    });

    it('closes a viewer whose retry state cannot be stored and backs off the next one', async () => {
      const { doInstance, mockCtx } = setup();
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      const now = Math.floor(start / 1000);
      const viewer = (connectionId: string) =>
        createMockWs(['web'], {
          role: 'web',
          connectionId,
          subscribedSessions: [],
          kiloUserId: 'usr_1',
          grant: {
            sub: 'usr_1',
            sid: crypto.randomUUID(),
            issuedAt: now - 10,
            expiresAt: now + 600,
          },
          grantCheckBy: start + 10_000,
        });
      const failing = viewer('failing');
      const next = viewer('next');
      failing.serializeAttachment = () => {
        throw new Error('attachment too large');
      };
      mockCtx.addSocket(failing);
      mockCtx.addSocket(next);
      const check = vi.spyOn(utsGate, 'checkUtsSession').mockRejectedValue(new Error('feed down'));
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await doInstance.alarm();

      expect(check).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledWith('Failed to defer web grant retry', {
        errorClass: 'Error',
      });
      expect(failing.close).toHaveBeenCalledWith(1011, 'Grant state unavailable');
      expect(next.deserializeAttachment()).toMatchObject({ grantRetryAt: start + 5_000 });
      error.mockRestore();
      clock.mockRestore();
    });

    it('re-arms the alarm and keeps running later phases when one phase throws', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushAsync();
      ctx.storage.setAlarm.mockClear();

      const proto = UserConnectionDO.prototype as unknown as {
        recheckWebGrants(now: number): Promise<void>;
        fireReadyPushes(now: number): Promise<void>;
        firePendingAttentionResets(now: number): Promise<void>;
      };
      vi.spyOn(proto, 'recheckWebGrants').mockRejectedValue(new Error('phase down'));
      const ready = vi.spyOn(proto, 'fireReadyPushes').mockResolvedValue(undefined);
      const resets = vi.spyOn(proto, 'firePendingAttentionResets').mockResolvedValue(undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await doInstance.alarm();

      expect(ready).toHaveBeenCalledTimes(1);
      expect(resets).toHaveBeenCalledTimes(1);
      expect(ctx.storage.setAlarm).toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        'User connection alarm phase failed',
        expect.objectContaining({
          phase: 'recheck_web_grants',
          errorClass: 'Error',
        })
      );
      error.mockRestore();
    });

    it('logs bounded state counters and a hashed object id before and after a phase fails', async () => {
      const { doInstance, mockCtx } = setup();
      const start = 1_700_000_000_000;
      let currentTime = start;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
      const secretTitle = 'Secret Title Not For Logs';
      const secretSessionId = 'ses_secret_session_not_for_logs';
      const secondSecretSessionId = 'ses_secret_session_two_not_for_logs';
      const rows = [
        makeSession(secretSessionId, 'busy', secretTitle),
        makeSession(secondSecretSessionId, 'busy', secretTitle),
      ];
      const cliA = createMockWs(['cli'], {
        role: 'cli',
        connectionId: 'cli_secret_a_not_for_logs',
        sessions: rows,
        kiloUserId: 'usr_secret_user_not_for_logs',
      });
      mockCtx.addSocket(cliA);
      const cliB = createMockWs(['cli'], {
        role: 'cli',
        connectionId: 'cli_secret_b_not_for_logs',
        sessions: rows,
        kiloUserId: 'usr_secret_user_not_for_logs',
      });
      mockCtx.addSocket(cliB);
      const utsCli = createMockWs(['cli', 'uts-cli'], {
        role: 'cli',
        connectionId: 'uts_cli_secret_c_not_for_logs',
        sessions: [],
        kiloUserId: 'usr_secret_user_not_for_logs',
      });
      mockCtx.addSocket(utsCli);
      addWebSocket(mockCtx, 'web_secret_connection_one', [secretSessionId]);
      addWebSocket(mockCtx, 'web_secret_connection_two', [secretSessionId]);

      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
        pendingAttentionResetAt: Map<string, number>;
        pendingCommands: Map<string, { expiresAt: number }>;
        completedCorrelationIds: Set<string>;
        pendingInitialCommandWrites: Set<string>;
        terminalDuringInitialWrite: Map<string, unknown>;
      };
      const future = start + 60_000;
      internal.readyPushFireAt.set('ready-secret-session', future);
      internal.pendingAttentionResetAt.set('attention-secret-session', future);
      internal.pendingCommands.set('correlation-secret', { expiresAt: future });
      internal.completedCorrelationIds.add('completed-secret-correlation');
      internal.pendingInitialCommandWrites.add('initial-write-secret-correlation');
      internal.terminalDuringInitialWrite.set('terminal-secret-correlation', {});

      const proto = UserConnectionDO.prototype as unknown as {
        rebuildQueueMirrors(): Promise<unknown>;
        recheckWebGrants(now: number): Promise<void>;
        fireReadyPushes(now: number): Promise<void>;
        firePendingAttentionResets(now: number): Promise<void>;
      };
      const events: string[] = [];
      vi.spyOn(proto, 'rebuildQueueMirrors').mockImplementation(async () => {
        events.push('phase:queue_mirrors');
        return undefined;
      });
      vi.spyOn(proto, 'recheckWebGrants').mockImplementation(async () => {
        currentTime += 1_234;
        throw new Error('phase down');
      });
      vi.spyOn(proto, 'fireReadyPushes').mockResolvedValue(undefined);
      vi.spyOn(proto, 'firePendingAttentionResets').mockResolvedValue(undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const logCalls: Array<{ message: unknown; fields: unknown }> = [];
      const log = vi.spyOn(console, 'log').mockImplementation((message, fields) => {
        logCalls.push({ message, fields });
        events.push(`log:${String(message)}`);
      });

      await doInstance.alarm();

      const expectedFingerprint = createHash('sha256')
        .update('do-id-legacy')
        .digest('hex')
        .slice(0, 16);
      const expectedCounters = {
        socketsByTag: { cli: 3, 'uts-cli': 1, web: 2 },
        liveCliSockets: 3,
        connectionSessions: 3,
        connectionSessionsRowCount: 4,
        sessionOwners: 2,
        readyPushFireAt: 1,
        pendingAttentionResetAt: 1,
        pendingCommands: 1,
        completedCorrelationIds: 1,
        pendingInitialCommandWrites: 1,
        terminalDuringInitialWrite: 1,
        webSubscriptions: 1,
      };
      const reconstruction = logCalls.find(
        call => call.message === 'User connection alarm reconstruction started'
      );
      expect(reconstruction?.fields).toEqual({
        stage: 'state_reconstruction',
        objectFingerprint: expectedFingerprint,
      });
      const reconstructionIndex = events.indexOf(
        'log:User connection alarm reconstruction started'
      );
      const reconstructedIndex = events.indexOf('log:State reconstructed after hibernation');
      const startedIndex = events.indexOf('log:User connection alarm started');
      const firstPhaseIndex = events.indexOf('phase:queue_mirrors');
      expect(reconstructionIndex).toBeGreaterThanOrEqual(0);
      expect(reconstructionIndex).toBeLessThan(reconstructedIndex);
      expect(reconstructedIndex).toBeLessThan(startedIndex);
      expect(startedIndex).toBeLessThan(firstPhaseIndex);
      const started = logCalls.find(call => call.message === 'User connection alarm started');
      expect(started?.fields).toEqual({
        objectFingerprint: expectedFingerprint,
        ...expectedCounters,
      });
      const failure = error.mock.calls.find(
        ([message]) => message === 'User connection alarm phase failed'
      );
      expect(failure).toBeDefined();
      expect(failure?.[1]).toEqual({
        phase: 'recheck_web_grants',
        durationMs: 1_234,
        errorClass: 'Error',
        objectFingerprint: expectedFingerprint,
        ...expectedCounters,
      });
      for (const logged of [reconstruction?.fields, started?.fields, failure?.[1]]) {
        const serialized = JSON.stringify(logged);
        for (const raw of [
          'do-id-legacy',
          'usr_legacy',
          'usr_secret_user_not_for_logs',
          secretSessionId,
          secondSecretSessionId,
          secretTitle,
          'cli_secret_a_not_for_logs',
          'cli_secret_b_not_for_logs',
          'uts_cli_secret_c_not_for_logs',
          'web_secret_connection_one',
          'web_secret_connection_two',
          'ready-secret-session',
          'attention-secret-session',
          'correlation-secret',
        ]) {
          expect(serialized).not.toContain(raw);
        }
      }
      log.mockRestore();
      error.mockRestore();
      clock.mockRestore();
    });

    it('tracks warm socket accepts, heartbeat replacements, and disconnects in alarm logs', async () => {
      const { doInstance } = setup();
      expect(doInstance.getActiveSessions()).toEqual([]);
      const startedLogs: Array<Record<string, unknown>> = [];
      const log = vi.spyOn(console, 'log').mockImplementation((message, fields) => {
        if (message === 'User connection alarm started' && typeof fields === 'object' && fields) {
          startedLogs.push(fields as Record<string, unknown>);
        }
      });
      try {
        const cli = connectCliSocket(doInstance, 'cli-1');
        const web = connectWebSocket(doInstance, 'web-1');
        await flushAsync();

        await doInstance.alarm();
        expect(startedLogs.at(-1)).toMatchObject({
          socketsByTag: { cli: 1, 'uts-cli': 0, web: 1 },
          liveCliSockets: 1,
          connectionSessions: 0,
          connectionSessionsRowCount: 0,
          sessionOwners: 0,
          webSubscriptions: 0,
        });

        sendHeartbeat(doInstance, cli, [
          makeSession('ses_one', 'busy', 'One'),
          makeSession('ses_two', 'busy', 'Two'),
        ]);
        await flushAsync();
        await doInstance.alarm();
        expect(startedLogs.at(-1)).toMatchObject({
          socketsByTag: { cli: 1, 'uts-cli': 0, web: 1 },
          liveCliSockets: 1,
          connectionSessions: 1,
          connectionSessionsRowCount: 2,
          sessionOwners: 2,
        });

        sendHeartbeat(doInstance, cli, [makeSession('ses_two', 'busy', 'Two')]);
        await flushAsync();
        await doInstance.alarm();
        expect(startedLogs.at(-1)).toMatchObject({
          socketsByTag: { cli: 1, 'uts-cli': 0, web: 1 },
          liveCliSockets: 1,
          connectionSessions: 1,
          connectionSessionsRowCount: 1,
          sessionOwners: 1,
        });

        await sendSubscribe(doInstance, web, 'ses_two');
        await disconnectCli(doInstance, cli);
        await doInstance.alarm();
        expect(startedLogs.at(-1)).toMatchObject({
          socketsByTag: { cli: 0, 'uts-cli': 0, web: 1 },
          liveCliSockets: 0,
          connectionSessions: 0,
          connectionSessionsRowCount: 0,
          sessionOwners: 0,
          webSubscriptions: 1,
        });

        await doInstance.webSocketClose(web as never, 1000, 'done', true);
        await doInstance.alarm();
        expect(startedLogs.at(-1)).toMatchObject({
          socketsByTag: { cli: 0, 'uts-cli': 0, web: 0 },
          liveCliSockets: 0,
          connectionSessions: 0,
          connectionSessionsRowCount: 0,
          sessionOwners: 0,
          webSubscriptions: 0,
        });
      } finally {
        log.mockRestore();
      }
    });

    it('logs a failed queue read as its alarm phase and still runs the later phases', async () => {
      const { doInstance, ctx } = setup();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      await ctx.storage.put('readyPush:ses_read', {
        kiloUserId: 'usr_1',
        title: 'Read',
        fireAt: now - 1,
        attempts: 0,
      });
      await ctx.storage.put('attentionReset:ses_hold', {
        kiloUserId: 'usr_1',
        dueAt: now - 1,
        connectionId: 'cli-gone',
      });
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      ctx.storage.get.mockRejectedValueOnce(new Error('storage down'));

      await doInstance.alarm();

      expect(error).toHaveBeenCalledWith(
        'User connection alarm phase failed',
        expect.objectContaining({
          phase: 'ready_pushes',
          errorClass: 'Error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain('Failed to list readyPush entries');
      // The later phase still ran, and the failed tick is re-armed for a retry.
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).toHaveBeenCalledWith(
        'usr_1',
        'ses_hold'
      );
      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now);
      error.mockRestore();
    });

    it('rethrows a failed alarm write after both schedulers run', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const internal = doInstance as unknown as {
        readyPushRebuilt: boolean;
        attentionResetsRebuilt: boolean;
      };
      // The mirrors are already rebuilt, so re-arming schedules no background re-lists.
      internal.readyPushRebuilt = true;
      internal.attentionResetsRebuilt = true;
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushAsync();

      const proto = UserConnectionDO.prototype as unknown as {
        scheduleNextAlarmNow(now: number): Promise<void>;
        scheduleDurablePendingAlarmNow(): Promise<void>;
      };
      const next = vi.spyOn(proto, 'scheduleNextAlarmNow');
      const durable = vi.spyOn(proto, 'scheduleDurablePendingAlarmNow');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      ctx.storage.setAlarm.mockRejectedValue(new Error('alarm write failed'));

      await expect(doInstance.alarm()).rejects.toThrow('alarm write failed');

      expect(next).toHaveBeenCalledTimes(1);
      expect(durable).toHaveBeenCalledTimes(1);
      expect(ctx.storage.setAlarm).toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith('Failed to schedule the next alarm', {
        errorClass: 'Error',
      });
      error.mockRestore();
    });

    it('awaits a cold ready-push read before a rejected alarm write', async () => {
      const { doInstance, ctx } = setup();
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      await ctx.storage.put('readyPush:ses_cold', {
        kiloUserId: 'usr_1',
        title: 'Cold',
        fireAt: now + 2_000,
        attempts: 0,
      });
      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
        readyPushRebuilt: boolean;
        scheduleNextAlarmNow(at: number): Promise<void>;
      };
      expect(internal.readyPushRebuilt).toBe(false);
      expect(internal.readyPushFireAt.size).toBe(0);
      ctx.storage.setAlarm.mockRejectedValue(new Error('alarm write failed'));

      const scheduling = internal.scheduleNextAlarmNow(now);
      await expect(scheduling).rejects.toThrow('alarm write failed');

      // The read landed before the write: the future durable entry produced the candidate.
      expect(internal.readyPushRebuilt).toBe(true);
      expect(internal.readyPushFireAt.get('ses_cold')).toBe(now + 2_000);
      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now + 2_000);
      clock.mockRestore();
    });

    it('arms from the attention mirror when the ready-push rebuild fails', async () => {
      const { doInstance, ctx } = setup();
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      await ctx.storage.put('attentionReset:s1', {
        kiloUserId: 'usr_1',
        dueAt: now - 1,
        connectionId: 'cli-1',
      });
      const internal = doInstance as unknown as {
        readyPushRebuilt: boolean;
        attentionResetsRebuilt: boolean;
        pendingAttentionResetAt: Map<string, number>;
        scheduleNextAlarmNow(at: number): Promise<void>;
      };
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // The ready-push prefix read fails; the attention read that follows it succeeds.
      ctx.storage.list.mockRejectedValueOnce(new Error('readyPush read failed'));
      ctx.storage.setAlarm.mockClear();

      await expect(internal.scheduleNextAlarmNow(now)).rejects.toThrow('readyPush read failed');

      // The independent attention rebuild still ran and its due hold armed the alarm.
      expect(internal.attentionResetsRebuilt).toBe(true);
      expect(internal.pendingAttentionResetAt.get('s1')).toBe(now - 1);
      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now);
      // The failed gate stays false for the next schedule to retry.
      expect(internal.readyPushRebuilt).toBe(false);
      expect(error).toHaveBeenCalledWith('Failed to rebuild readyPush mirror', {
        errorClass: 'Error',
      });

      error.mockRestore();
      clock.mockRestore();
    });

    it('does not arm the alarm for a viewer that is closing', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const now = Math.floor(Date.now() / 1000);
      const closing = createMockWs(['web'], {
        role: 'web',
        connectionId: 'closing',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        grant: {
          sub: 'usr_1',
          sid: crypto.randomUUID(),
          issuedAt: now - 10,
          expiresAt: now + 600,
        },
        grantCheckBy: Date.now() - 1,
      });
      closing.readyState = WebSocket.CLOSING;
      mockCtx.addSocket(closing);
      ctx.storage.setAlarm.mockClear();

      await doInstance.alarm();

      expect(ctx.storage.setAlarm).not.toHaveBeenCalled();
    });
  });

  describe('subscribe/unsubscribe', () => {
    it('sends subscribe to owning CLI when web subscribes', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      await sendSubscribe(doInstance, webWs, 's1');

      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toEqual({ type: 'subscribe', sessionId: 's1' });
    });

    it('sends the active session list when web subscribes after the socket is open', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'busy', 'Fix bug')]);
      webWs.send.mockClear();
      await sendSubscribe(doInstance, webWs, 's1');

      expect(parseSent(webWs)).toEqual({
        type: 'system',
        event: 'sessions.list',
        data: {
          sessions: [
            {
              id: 's1',
              status: 'busy',
              title: 'Fix bug',
              connectionId: 'cli-1',
            },
          ],
        },
      });
    });

    it('broadcasts subscribe to all CLIs when no owner found', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const cli2 = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendSubscribe(doInstance, webWs, 's1');

      expect(cli1.send).toHaveBeenCalled();
      expect(cli2.send).toHaveBeenCalled();
      expect(parseSent(cli1)).toEqual({ type: 'subscribe', sessionId: 's1' });
      expect(parseSent(cli2)).toEqual({ type: 'subscribe', sessionId: 's1' });
    });

    it('duplicate subscribe is idempotent for attachment', async () => {
      const { doInstance, mockCtx } = setup();
      addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendSubscribe(doInstance, webWs, 's1');
      await sendSubscribe(doInstance, webWs, 's1');

      const att = webWs.deserializeAttachment() as {
        subscribedSessions: string[];
      };
      expect(att.subscribedSessions).toEqual(['s1']);
    });

    it('answers a subscribe for a session the socket already holds from that subscription', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, webWs, 's1');

      sessionAccessMocks.resolveAccessibleKiloSession.mockClear();
      webWs.send.mockClear();
      cliWs.send.mockClear();

      await sendSubscribe(doInstance, webWs, 's1');

      expect(sessionAccessMocks.resolveAccessibleKiloSession).not.toHaveBeenCalled();
      expect(webWs.send).not.toHaveBeenCalled();
      expect(cliWs.send).not.toHaveBeenCalled();
      expect(webWs.deserializeAttachment()).toMatchObject({ subscribedSessions: ['s1'] });
    });

    it('rechecks access for a subscribe that follows an unsubscribe', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, webWs, 's1');
      sendUnsubscribe(doInstance, webWs, 's1');
      await flushAsync();

      sessionAccessMocks.resolveAccessibleKiloSession.mockClear();
      webWs.send.mockClear();
      await sendSubscribe(doInstance, webWs, 's1');

      expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledTimes(1);
      expect(allSent(webWs).filter(m => m.event === 'sessions.list')).toHaveLength(1);
    });

    it('unsubscribe sends to CLI when last subscriber leaves', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      await sendSubscribe(doInstance, webWs, 's1');
      cliWs.send.mockClear();

      sendUnsubscribe(doInstance, webWs, 's1');

      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toEqual({
        type: 'unsubscribe',
        sessionId: 's1',
      });
    });

    it('unsubscribe does not send to CLI when other subscribers remain', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const web1 = addWebSocket(mockCtx, 'web-1');
      const web2 = addWebSocket(mockCtx, 'web-2');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      await sendSubscribe(doInstance, web1, 's1');
      await sendSubscribe(doInstance, web2, 's1');
      cliWs.send.mockClear();

      sendUnsubscribe(doInstance, web1, 's1');
      expect(cliWs.send).not.toHaveBeenCalled();

      sendUnsubscribe(doInstance, web2, 's1');
      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toEqual({
        type: 'unsubscribe',
        sessionId: 's1',
      });
    });
  });

  describe('viewer liveness', () => {
    it('replies to a viewer ping with the matching nonce only', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'viewer-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      ctx.storage.setAlarm.mockClear();
      cliWs.send.mockClear();
      webWs.send.mockClear();

      sendPing(doInstance, webWs, 'nonce-1');

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toEqual({ type: 'pong', nonce: 'nonce-1' });
      expect(doInstance.getActiveSessions()).toEqual([
        { id: 's1', status: 'busy', title: 'Test', connectionId: 'cli-1' },
      ]);
      expect(cliWs.send).not.toHaveBeenCalled();
      expect(ctx.storage.setAlarm).not.toHaveBeenCalled();
      expect(webWs.deserializeAttachment()).toEqual({
        role: 'web',
        connectionId: 'viewer-1',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
      });
    });
  });

  describe('workspace update batches', () => {
    const worktreeIds = [
      'worktree_11111111-1111-4111-8111-111111111111',
      'worktree_22222222-2222-4222-8222-222222222222',
    ];

    it('broadcasts existing workspace frames only to current viewers and counts sockets', async () => {
      const { doInstance, mockCtx } = setup();
      const cli = addCliSocket(mockCtx, 'cli');
      const first = addWebSocket(mockCtx, 'first');
      const second = addWebSocket(mockCtx, 'second');
      const replaced = addWebSocket(mockCtx, 'replaced');
      replaced.serializeAttachment({
        role: 'web',
        connectionId: 'replaced',
        subscribedSessions: [],
        replaced: true,
      });

      expect(await doInstance.notifyWorkspaceUpdates(worktreeIds)).toEqual({ delivered: 2 });
      for (const viewer of [first, second]) {
        expect(viewer.send).toHaveBeenCalledTimes(2);
        expect(worktreeIds.map((_, index) => parseSent(viewer, index))).toEqual(
          worktreeIds.map(worktreeId => ({
            type: 'system',
            event: 'workspace.updated',
            data: { worktreeId },
          }))
        );
      }
      expect(cli.send).not.toHaveBeenCalled();
      expect(replaced.send).not.toHaveBeenCalled();
    });

    it('broadcasts the maximum batch without changing the workspace event format', async () => {
      const { doInstance, mockCtx } = setup();
      const web = addWebSocket(mockCtx, 'web');
      const ids = Array.from(
        { length: 200 },
        (_, index) => `worktree_${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`
      );
      expect(await doInstance.notifyWorkspaceUpdates(ids)).toEqual({ delivered: 1 });
      expect(web.send).toHaveBeenCalledTimes(200);
      expect(parseSent(web, 199)).toEqual({
        type: 'system',
        event: 'workspace.updated',
        data: { worktreeId: ids[199] },
      });
    });

    it('continues delivering the complete batch when another viewer send fails', async () => {
      const { doInstance, mockCtx } = setup();
      const failed = addWebSocket(mockCtx, 'failed');
      const healthy = addWebSocket(mockCtx, 'healthy');
      failed.send.mockImplementationOnce(() => {
        throw new Error('socket unavailable');
      });

      expect(await doInstance.notifyWorkspaceUpdates(worktreeIds)).toEqual({ delivered: 1 });
      expect(healthy.send).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['invalid'],
      [worktreeIds[0], worktreeIds[0]],
      Array.from(
        { length: 201 },
        (_, index) => `worktree_${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`
      ),
    ])('rejects invalid batches before any fanout %#', async (...ids) => {
      const { doInstance, mockCtx } = setup();
      const web = addWebSocket(mockCtx, 'web');
      await expect(doInstance.notifyWorkspaceUpdates(ids)).rejects.toThrow();
      expect(web.send).not.toHaveBeenCalled();
    });

    it('does not count empty batches as deliveries', async () => {
      const { doInstance, mockCtx } = setup();
      const web = addWebSocket(mockCtx, 'web');
      expect(await doInstance.notifyWorkspaceUpdates([])).toEqual({ delivered: 0 });
      expect(web.send).not.toHaveBeenCalled();
    });

    it('keeps organization workspace updates away from legacy sockets without SSO admission', async () => {
      const organizationId = '00000000-0000-4000-8000-000000000001';
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);
      const { doInstance, mockCtx } = setup();
      const browser = addWebSocket(mockCtx, 'browser');
      const legacy = createMockWs(['web'], {
        role: 'web',
        connectionId: 'legacy',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        legacyInteractive: true,
      });
      mockCtx.addSocket(legacy);

      expect(await doInstance.notifyWorkspaceUpdates([worktreeIds[0]], organizationId)).toEqual({
        delivered: 1,
      });
      expect(parseSent(browser)).toEqual({
        type: 'system',
        event: 'workspace.updated',
        data: { worktreeId: worktreeIds[0] },
      });
      expect(legacy.send).not.toHaveBeenCalled();
    });
  });

  describe('viewer connection identity', () => {
    it('replaces an older web viewer with the same connectionId and broadcasts only to its replacement', async () => {
      const { doInstance, mockCtx } = setup();
      const oldWeb = connectWebSocket(doInstance, 'viewer-1');
      oldWeb.send.mockClear();

      const newWeb = connectWebSocket(doInstance, 'viewer-1');
      newWeb.send.mockClear();

      expect(oldWeb.close).toHaveBeenCalledWith(1000, 'replaced by reconnect');

      await doInstance.notifySessionEvent({
        type: 'session.deleted',
        data: {
          source: 'v2',
          sessionId: 's1',
          parentSessionId: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'web',
          deletedAt: '2026-01-01T00:00:02.000Z',
        },
      });

      expect(oldWeb.send).not.toHaveBeenCalled();
      expect(newWeb.send).toHaveBeenCalledTimes(1);
      expect(mockCtx.sockets.filter(socket => socket._tags.includes('web'))).toHaveLength(2);
    });

    it('does not migrate old subscriptions when replacing a viewer', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      const oldWeb = connectWebSocket(doInstance, 'viewer-1');
      await sendSubscribe(doInstance, oldWeb, 's1');
      cliWs.send.mockClear();

      const newWeb = connectWebSocket(doInstance, 'viewer-1');

      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toEqual({
        type: 'unsubscribe',
        sessionId: 's1',
      });
      expect(newWeb.deserializeAttachment()).toEqual({
        role: 'web',
        connectionId: 'viewer-1',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
      });
    });

    it('ignores messages from a viewer that has been replaced', async () => {
      const { doInstance } = setup();
      const oldWeb = connectWebSocket(doInstance, 'viewer-1');
      connectWebSocket(doInstance, 'viewer-1');
      oldWeb.send.mockClear();

      sendPing(doInstance, oldWeb, 'stale-ping');

      expect(oldWeb.send).not.toHaveBeenCalled();
    });

    it('keeps distinct viewer identities connected for independent broadcasts', async () => {
      const { doInstance } = setup();
      const firstWeb = connectWebSocket(doInstance, 'viewer-1');
      const secondWeb = connectWebSocket(doInstance, 'viewer-2');
      firstWeb.send.mockClear();
      secondWeb.send.mockClear();

      await doInstance.notifySessionEvent({
        type: 'session.deleted',
        data: {
          source: 'v2',
          sessionId: 's1',
          parentSessionId: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'web',
          deletedAt: '2026-01-01T00:00:02.000Z',
        },
      });

      expect(firstWeb.close).not.toHaveBeenCalled();
      expect(firstWeb.send).toHaveBeenCalledTimes(1);
      expect(secondWeb.send).toHaveBeenCalledTimes(1);
    });

    it('does not replace a CLI socket when a viewer connectionId collides', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'shared-id');

      connectWebSocket(doInstance, 'shared-id');

      expect(cliWs.close).not.toHaveBeenCalled();
    });
  });

  describe('CLI disconnect', () => {
    it('cleans up session ownership and broadcasts cli.disconnected', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      expect(webWs.send).toHaveBeenCalled();
      const msgs = allSent(webWs);
      const disconnectMsg = msgs.find(
        (m: Record<string, unknown>) => m.type === 'system' && m.event === 'cli.disconnected'
      );
      expect(disconnectMsg).toEqual({
        type: 'system',
        event: 'cli.disconnected',
        data: { connectionId: 'cli-1' },
      });

      const web2 = addWebSocket(mockCtx, 'web-2');
      await sendCommand(doInstance, web2, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      expect(parseSent(web2)).toMatchObject({
        type: 'response',
        error: 'Session owner not found',
      });
    });

    it('sends error responses for pending commands on disconnect', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      const msgs = allSent(webWs);
      const errorResp = msgs.find(
        (m: Record<string, unknown>) => m.type === 'response' && m.id === 'cmd-1'
      );
      expect(errorResp).toMatchObject({
        type: 'response',
        id: 'cmd-1',
        error: 'CLI disconnected',
      });
    });

    it('reports owner change when an owner-fenced command target disconnects', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
    });

    it('fails pending commands as soon as their target socket is replaced', async () => {
      const { doInstance, mockCtx } = setup();
      const firstCli = connectCliSocket(doInstance, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstCli, [makeSession('s1')]);
      firstCli.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      webWs.send.mockClear();

      connectCliSocket(doInstance, 'cli-1');

      await flushAsync();

      expect(firstCli.close).toHaveBeenCalledWith(1000, 'replaced by reconnect');
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
    });

    it('sends error for connection-routed pending commands on CLI disconnect', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-conn',
        command: 'list_models',
        connectionId: 'cli-1',
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      const msgs = allSent(webWs);
      const errorResp = msgs.find(
        (m: Record<string, unknown>) => m.type === 'response' && m.id === 'cmd-conn'
      );
      expect(errorResp).toMatchObject({
        type: 'response',
        id: 'cmd-conn',
        error: 'CLI disconnected',
      });
    });

    it('sends error for fallback-routed pending commands on CLI disconnect', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-fallback',
        command: 'list_models',
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      const msgs = allSent(webWs);
      const errorResp = msgs.find(
        (m: Record<string, unknown>) => m.type === 'response' && m.id === 'cmd-fallback'
      );
      expect(errorResp).toMatchObject({
        type: 'response',
        id: 'cmd-fallback',
        error: 'CLI disconnected',
      });
    });

    it('reconnecting CLI — old socket close does not destroy state', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cli1, [makeSession('s1')]);

      const cli2 = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cli2, [makeSession('s1')]);

      // CLI1's close event fires (stale socket), but cli2 still holds the connectionId
      // DON'T remove cli2 from sockets — cli2 is the replacement
      // Just remove cli1 to simulate it being closed
      mockCtx.removeSocket(cli1);
      await disconnectCli(doInstance, cli1);

      cli2.send.mockClear();
      await sendSubscribe(doInstance, webWs, 's1');
      expect(cli2.send).toHaveBeenCalled();
      expect(parseSent(cli2)).toEqual({ type: 'subscribe', sessionId: 's1' });
    });

    it('reconnecting CLI — commands sent to replacement socket are not spuriously failed', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cli1, [makeSession('s1')]);

      // cli2 connects with the same connectionId (reconnect).
      // In production, closeStaleSocket removes cli1 before cli2 is accepted.
      // Simulate that by removing cli1 from the socket list first.
      mockCtx.removeSocket(cli1);
      const cli2 = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cli2, [makeSession('s1')]);

      cli2.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-new',
        command: 'send_message',
        sessionId: 's1',
      });
      expect(cli2.send).toHaveBeenCalled();
      const correlationId = getCorrelationId(cli2);

      webWs.send.mockClear();

      await disconnectCli(doInstance, cli1);

      const errorMsgs = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'cmd-new' && m.error
      );
      expect(errorMsgs).toHaveLength(0);

      webWs.send.mockClear();
      await sendCliResponse(doInstance, cli2, { id: correlationId, result: 'ok' });

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-new',
        result: 'ok',
      });
    });

    it('reconnecting CLI — pending commands from old socket get error responses', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cli1, [makeSession('s1')]);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();

      const cli2 = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cli2, [makeSession('s1')]);

      // cli1's close event fires — cmd-1 was sent on cli1's wire, cli2 never saw it
      mockCtx.removeSocket(cli1);
      await disconnectCli(doInstance, cli1);

      const msgs = allSent(webWs);
      const errorResp = msgs.find(
        (m: Record<string, unknown>) => m.type === 'response' && m.id === 'cmd-1'
      );
      expect(errorResp).toMatchObject({
        type: 'response',
        id: 'cmd-1',
        error: 'CLI disconnected',
      });
    });

    it('holds attention for owned sessions for the CLI absence window on disconnect', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('s-question', 'question'),
        makeSession('s-busy', 'busy'),
      ]);
      webWs.send.mockClear();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      // Leave the socket in getWebSockets() — matches workerd during webSocketClose.
      await disconnectCli(doInstance, cliWs);

      // A dropped socket is not proof the CLI is gone: the raise is held, not
      // cleared, so the user can still answer once the CLI is back.
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
      expect(sessionIngestMocks.getSessionIngestDO).not.toHaveBeenCalled();
      expect(ctx.storage.store.get('attentionReset:s-question')).toEqual({
        kiloUserId: 'usr_1',
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS,
        connectionId: 'cli-1',
      });
      expect(ctx.storage.store.get('attentionReset:s-busy')).toMatchObject({
        kiloUserId: 'usr_1',
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS,
      });
      expect(allSent(webWs).some(m => m.type === 'system' && m.event === 'cli.disconnected')).toBe(
        true
      );
    });

    it('releases ownership and defers attention for a session the cap cut before disconnect', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const others = Array.from({ length: MAX_HEARTBEAT_SESSIONS - 1 }, (_, index) =>
        makeSession(`ses-other-${index}`)
      );
      const owners = Reflect.get(doInstance, 'sessionOwners') as Map<string, string>;

      sendHeartbeat(doInstance, cliWs, [makeSession('ses-cut'), ...others]);
      await flushAsync();
      expect(owners.get('ses-cut')).toBe('cli-1');

      // The next heartbeat still advertises the session, but the cap cuts it
      // from the retained rows.
      sendHeartbeat(doInstance, cliWs, [...others, makeSession('ses-new'), makeSession('ses-cut')]);
      await flushAsync();
      expect(owners.get('ses-cut')).toBe('cli-1');

      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      await disconnectCli(doInstance, cliWs);

      expect(owners.has('ses-cut')).toBe(false);
      expect(ctx.storage.store.get('attentionReset:ses-cut')).toEqual({
        kiloUserId: 'usr_1',
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS,
        connectionId: 'cli-1',
      });
    });

    it('holds attention when the closing socket is still listed in getWebSockets (workerd)', async () => {
      // Production wrangler/workerd keeps the closing WebSocket in getWebSockets()
      // during webSocketClose. Matching connectionId without excluding self would
      // treat every disconnect as a stale reconnect and skip the attention hold.
      // Prior unit tests always called removeSocket first, so they never caught this.
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s-question', 'question')]);
      webWs.send.mockClear();
      sessionIngestMocks.getSessionIngestDO.mockClear();
      sessionIngestMocks.resetAttentionStatusOnCliDisconnect.mockClear();

      // Do NOT removeSocket — mirrors workerd during webSocketClose.
      expect(mockCtx.sockets).toContain(cliWs);
      await disconnectCli(doInstance, cliWs);

      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
      expect(ctx.storage.store.has('attentionReset:s-question')).toBe(true);
      expect(allSent(webWs).some(m => m.type === 'system' && m.event === 'cli.disconnected')).toBe(
        true
      );
    });

    it('reconstructs a lone closing owner after hibernation before scheduling disconnect cleanup', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const otherCli = addCliSocket(mockCtx, 'cli-other');
      const webWs = addWebSocket(mockCtx);
      sendHeartbeat(doInstance, cliWs, [makeSession('s-question', 'question')]);
      sendHeartbeat(doInstance, otherCli, [makeSession('s-other', 'busy')]);
      webWs.send.mockClear();
      cliWs.readyState = WebSocket.CLOSING;
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const restored = new UserConnectionDO(ctx as never, {} as Env);

      await disconnectCli(restored, cliWs);

      expect(ctx.storage.store.get('attentionReset:s-question')).toEqual({
        kiloUserId: 'usr_1',
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS,
        connectionId: 'cli-1',
      });
      expect(ctx.storage.store.has('attentionReset:s-other')).toBe(false);
      expect(restored.getActiveSessions()).toMatchObject([
        { id: 's-other', status: 'busy', connectionId: 'cli-other' },
      ]);
      expect(allSent(webWs)).toContainEqual({
        type: 'system',
        event: 'cli.disconnected',
        data: { connectionId: 'cli-1' },
      });
    });

    it('does not hold attention when kiloUserId is missing on the attachment', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      expect(sessionIngestMocks.getSessionIngestDO).not.toHaveBeenCalled();
      expect(ctx.storage.store.size).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        'Skipping attention status reset on CLI disconnect: missing kiloUserId on attachment',
        { ownedSessionCount: 1 }
      );
      expect(allSent(webWs).some(m => m.type === 'system' && m.event === 'cli.disconnected')).toBe(
        true
      );
    });

    it('does not hold attention for sessions owned by another live connection', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const cli2 = addCliSocket(mockCtx, 'cli-2', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cli1, [makeSession('s1', 'question')]);
      sendHeartbeat(doInstance, cli2, [makeSession('s1', 'question')]);
      webWs.send.mockClear();
      sessionIngestMocks.getSessionIngestDO.mockClear();
      sessionIngestMocks.resetAttentionStatusOnCliDisconnect.mockClear();

      mockCtx.removeSocket(cli1);
      await disconnectCli(doInstance, cli1);

      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(false);
      expect(allSent(webWs).some(m => m.type === 'system' && m.event === 'cli.disconnected')).toBe(
        true
      );
    });

    it('stale reconnect close does not hold attention status', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const cli2 = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');

      sendHeartbeat(doInstance, cli1, [makeSession('s1', 'question')]);
      sendHeartbeat(doInstance, cli2, [makeSession('s1', 'question')]);
      sessionIngestMocks.getSessionIngestDO.mockClear();
      sessionIngestMocks.resetAttentionStatusOnCliDisconnect.mockClear();

      mockCtx.removeSocket(cli1);
      await disconnectCli(doInstance, cli1);

      expect(sessionIngestMocks.getSessionIngestDO).not.toHaveBeenCalled();
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(false);
    });

    it('clears held attention once the CLI absence window elapses', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      vi.spyOn(Date, 'now').mockReturnValue(now + CLI_ABSENCE_ATTENTION_RESET_MS - 1_000);
      await doInstance.alarm();
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(true);

      vi.spyOn(Date, 'now').mockReturnValue(now + CLI_ABSENCE_ATTENTION_RESET_MS + 1);
      await doInstance.alarm();

      expect(sessionIngestMocks.getSessionIngestDO).toHaveBeenCalledWith(expect.anything(), {
        kiloUserId: 'usr_1',
        sessionId: 's1',
      });
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).toHaveBeenCalledWith(
        'usr_1',
        's1'
      );
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(false);
    });

    it('keeps held attention when a live CLI re-owns the session within the window', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(true);

      const reconnected = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, reconnected, [makeSession('s1', 'question')]);
      await flushAsync();

      expect(ctx.storage.store.has('attentionReset:s1')).toBe(false);

      vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
      await doInstance.alarm();
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
    });

    it('re-arms a held clear whose delegate write failed instead of dropping it', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'question')]);
      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      sessionIngestMocks.resetAttentionStatusOnCliDisconnect.mockRejectedValueOnce(
        new Error('db down for session s1 user usr_1 token sk-live-SECRETVALUE')
      );
      vi.spyOn(Date, 'now').mockReturnValue(now + CLI_ABSENCE_ATTENTION_RESET_MS + 1);
      await doInstance.alarm();

      expect(ctx.storage.store.get('attentionReset:s1')).toMatchObject({
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS + 1 + 5_000,
      });
      expect(error).toHaveBeenCalledWith(
        'Failed to reset attention status after the CLI absence window',
        { dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS + 1 + 5_000, errorClass: 'Error' }
      );
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/\bs1\b|usr_1|SECRETVALUE/);
    });

    it('keeps the alarm when a held attention reset outlives its in-memory mirror', async () => {
      const { ctx } = setup();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      // The hold was written durably, then the DO was evicted: every in-memory
      // set is gone while the KV entry (the source of truth) remains.
      await ctx.storage.put('attentionReset:s1', {
        kiloUserId: 'usr_1',
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS,
        connectionId: 'cli-1',
      });
      const revived = new UserConnectionDO(ctx as never, {} as Env);

      // Any later RPC that clears an unrelated session must not drop the alarm
      // the durable hold is waiting on.
      await revived.clearSession('s-other');

      expect(ctx.storage.deleteAlarm).not.toHaveBeenCalled();
      // The hold is still armed, so the durable entry cannot strand.
      await flushAsync();
      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now + CLI_ABSENCE_ATTENTION_RESET_MS);

      // The hold still fires once its window elapses.
      vi.spyOn(Date, 'now').mockReturnValue(now + CLI_ABSENCE_ATTENTION_RESET_MS + 1);
      await revived.alarm();
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).toHaveBeenCalledWith(
        'usr_1',
        's1'
      );
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(false);
    });

    it('arms the alarm for a durable held reset whose mirror was lost', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      await ctx.storage.put('attentionReset:s1', {
        kiloUserId: 'usr_1',
        dueAt: now + 5_000,
        connectionId: 'cli-1',
      });
      const internal = doInstance as unknown as {
        pendingAttentionResetAt: Map<string, number>;
      };
      expect(internal.pendingAttentionResetAt.size).toBe(0);

      // A wake that only ends in scheduleNextAlarm must re-list KV: the durable
      // hold has to get the alarm that fires it.
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      ctx.storage.setAlarm.mockClear();
      sendHeartbeat(doInstance, cliWs, []);
      await flushAsync();

      expect(internal.pendingAttentionResetAt.get('s1')).toBe(now + 5_000);
      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now + 5_000);
    });

    it('durably cancels a held reset when a reconnect re-owns the session after eviction', async () => {
      const { mockCtx, ctx } = setup();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      // The hold was written durably, then the DO was evicted: the in-memory
      // mirror is empty until `scheduleNextAlarm`'s asynchronous re-list.
      await ctx.storage.put('attentionReset:s1', {
        kiloUserId: 'usr_1',
        dueAt: now + CLI_ABSENCE_ATTENTION_RESET_MS,
        connectionId: 'cli-1',
      });
      const revived = new UserConnectionDO(ctx as never, {} as Env);
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');

      sendHeartbeat(revived, cliWs, [makeSession('s1', 'question')]);
      await flushAsync();

      // The reconnect must delete the durable hold even though the mirror had
      // no entry when the cancel ran, and the re-list must not re-arm it.
      expect(ctx.storage.store.has('attentionReset:s1')).toBe(false);

      vi.spyOn(Date, 'now').mockReturnValue(now + CLI_ABSENCE_ATTENTION_RESET_MS + 1);
      await revived.alarm();
      expect(sessionIngestMocks.resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
    });
  });

  describe('web disconnect', () => {
    it('removes from all subscription sets', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);
      await sendSubscribe(doInstance, webWs, 's1');
      await sendSubscribe(doInstance, webWs, 's2');

      mockCtx.removeSocket(webWs);
      disconnectWeb(doInstance, webWs);

      const cliEventMsg = JSON.stringify({
        type: 'event',
        sessionId: 's1',
        event: 'message.updated',
        data: {},
      });
      void doInstance.webSocketMessage(cliWs as never, cliEventMsg);
    });

    it('sends unsubscribe to CLI when last subscriber leaves', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, webWs, 's1');
      cliWs.send.mockClear();

      mockCtx.removeSocket(webWs);
      disconnectWeb(doInstance, webWs);

      const msgs = allSent(cliWs);
      const unsub = msgs.find((m: Record<string, unknown>) => m.type === 'unsubscribe');
      expect(unsub).toEqual({ type: 'unsubscribe', sessionId: 's1' });
    });

    it('cleans up pending commands from disconnecting web socket', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);

      mockCtx.removeSocket(webWs);
      disconnectWeb(doInstance, webWs);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: 'ok' });
    });
  });

  describe('command routing', () => {
    it('routes web command to correct CLI by sessionId', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
        data: { text: 'hello' },
      });

      expect(cliWs.send).toHaveBeenCalledTimes(1);
      const sent = parseSent(cliWs) as Record<string, unknown>;
      expect(sent).toMatchObject({
        type: 'command',
        command: 'send_message',
        sessionId: 's1',
        data: { text: 'hello' },
      });
      expect(typeof sent.id).toBe('string');
      expect(sent.id).not.toBe('cmd-1');
    });

    it('routes CLI response to correct web socket with original id', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });

      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { success: true },
      });

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result: { success: true },
      });
    });

    it('sanitizes a relay-shaped CLI error before forwarding it to web', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'cli',
          message: 'Command failed',
        },
      });
    });

    it('preserves CLI string errors for old-CLI compatibility', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_models',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'unknown command: list_models',
      });
    });

    it('accepts a pending response only from the targeted CLI socket', async () => {
      const { doInstance, mockCtx } = setup();
      const targetCli = addCliSocket(mockCtx, 'cli-1');
      const otherCli = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, targetCli, [makeSession('s1')]);
      sendHeartbeat(doInstance, otherCli, []);
      targetCli.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(targetCli);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, otherCli, {
        id: correlationId,
        result: 'wrong-owner',
      });
      expect(webWs.send).not.toHaveBeenCalled();

      await sendCliResponse(doInstance, targetCli, {
        id: correlationId,
        result: 'ok',
      });
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result: 'ok',
      });
    });

    it('rejects a duplicate in-flight list_models request for the same viewer session and owner', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-2',
        error: {
          source: 'relay',
          code: 'CATALOG_REQUEST_PENDING',
          message: 'Model catalog request already pending',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(1);
    });

    it('expires pending commands before handling another command', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });

      vi.mocked(Date.now).mockReturnValue(now + 35_001);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'COMMAND_EXPIRED',
          message: 'Command expired',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(2);
    });

    it('does not postpone pending-command expiry when heartbeats reschedule the alarm', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });

      ctx.storage.setAlarm.mockClear();
      vi.mocked(Date.now).mockReturnValue(now + 20_000);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now + 35_000);
    });

    it('expires pending commands during alarm processing', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);

      vi.mocked(Date.now).mockReturnValue(now + 34_000);
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      webWs.send.mockClear();
      vi.mocked(Date.now).mockReturnValue(now + 35_001);

      await doInstance.alarm();

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'COMMAND_EXPIRED',
          message: 'Command expired',
        },
      });
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: 'late' });
      expect(webWs.send).toHaveBeenCalledTimes(1);
    });

    it('rejects commands after reaching the global pending-command cap', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      for (let index = 0; index < 128; index++) {
        await sendCommand(doInstance, webWs, {
          id: `cmd-${index}`,
          command: 'send_message',
          sessionId: 's1',
        });
      }

      await sendCommand(doInstance, webWs, {
        id: 'cmd-over-cap',
        command: 'send_message',
        sessionId: 's1',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-over-cap',
        error: {
          source: 'relay',
          code: 'PENDING_COMMAND_LIMIT',
          message: 'Too many pending commands',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(128);
    });

    it('accepts a list_models result at exactly 512 KiB', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();
      const result = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result,
      });
    });

    it('rejects a list_models result one byte over 512 KiB', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1),
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CATALOG_TOO_LARGE',
          message: 'Model catalog response is too large',
        },
      });
    });

    it('rejects a multibyte list_models result over 512 KiB', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: createUtf8OversizedResult(),
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CATALOG_TOO_LARGE',
          message: 'Model catalog response is too large',
        },
      });
    });

    it('returns error when CLI not found for session', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 'unknown-session',
      });

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'Session owner not found',
      });
    });

    it('rejects a stale expected session owner without forwarding', async () => {
      const { doInstance, mockCtx } = setup();
      const currentOwner = addCliSocket(mockCtx, 'cli-1');
      const staleOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, currentOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, staleOwner, []);
      currentOwner.send.mockClear();
      staleOwner.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
        connectionId: 'cli-2',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
      expect(currentOwner.send).not.toHaveBeenCalled();
      expect(staleOwner.send).not.toHaveBeenCalled();
    });

    it('routes command by connectionId to specific CLI', async () => {
      const { doInstance, mockCtx } = setup();
      const cli1 = addCliSocket(mockCtx, 'cli-1');
      const cli2 = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cli1, []);
      sendHeartbeat(doInstance, cli2, []);
      cli1.send.mockClear();
      cli2.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        connectionId: 'cli-2',
      });

      expect(cli1.send).not.toHaveBeenCalled();
      expect(cli2.send).toHaveBeenCalledTimes(1);
    });

    it('two web sockets with the same command id each get the correct response', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const web1 = addWebSocket(mockCtx, 'web-1');
      const web2 = addWebSocket(mockCtx, 'web-2');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      await sendCommand(doInstance, web1, {
        id: 'dup-id',
        command: 'send_message',
        sessionId: 's1',
      });
      const corr1 = getCorrelationId(cliWs, 0);

      await sendCommand(doInstance, web2, {
        id: 'dup-id',
        command: 'send_message',
        sessionId: 's1',
      });
      const corr2 = getCorrelationId(cliWs, 1);

      expect(corr1).not.toBe(corr2);

      web1.send.mockClear();
      web2.send.mockClear();

      await sendCliResponse(doInstance, cliWs, { id: corr1, result: 'result-1' });
      await sendCliResponse(doInstance, cliWs, { id: corr2, result: 'result-2' });

      expect(parseSent(web1)).toEqual({
        type: 'response',
        id: 'dup-id',
        result: 'result-1',
      });
      expect(parseSent(web2)).toEqual({
        type: 'response',
        id: 'dup-id',
        result: 'result-2',
      });
    });

    it('routes to first CLI when no sessionId or connectionId given', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();

      await sendCommand(doInstance, webWs, { id: 'cmd-1', command: 'list_models' });
      expect(cliWs.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('command allowlist', () => {
    const ALLOWED = [
      'send_message',
      'interrupt',
      'question_reply',
      'question_reject',
      'permission_respond',
      'suggestion_accept',
      'suggestion_dismiss',
      'list_models',
      'list_commands',
      'list_directories',
      'list_agents',
      'send_command',
      'create_session',
      'exit_cli',
    ];

    it('forwards every allowed viewer command to the owning CLI', async () => {
      for (const command of ALLOWED) {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1');
        const webWs = addWebSocket(mockCtx, 'web-1');

        sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
        cliWs.send.mockClear();

        await sendCommand(doInstance, webWs, {
          id: 'cmd-1',
          command,
          sessionId: 's1',
          data: command === 'exit_cli' ? { protocolVersion: 1 } : { hello: 'world' },
        });

        expect(cliWs.send).toHaveBeenCalledTimes(1);
        const sent = parseSent(cliWs) as Record<string, unknown>;
        expect(sent).toMatchObject({
          type: 'command',
          command,
          sessionId: 's1',
        });
        expect(typeof sent.id).toBe('string');
        expect(sent.id).not.toBe('cmd-1');
      }
    });

    it('allows subscription frames but rejects commands from a subscription-only socket', async () => {
      const { doInstance, mockCtx } = setup();
      const cli = addCliSocket(mockCtx, 'cli-1');
      const web = createMockWs(['web'], {
        role: 'web',
        connectionId: 'read-only',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        replaced: 'subscription',
      });
      mockCtx.addSocket(web);
      sendHeartbeat(doInstance, cli, [makeSession('s1')]);
      cli.send.mockClear();
      await sendSubscribe(doInstance, web, 's1');
      expect(parseSent(cli)).toMatchObject({ type: 'subscribe', sessionId: 's1' });
      cli.send.mockClear();
      web.send.mockClear();
      await sendCommand(doInstance, web, { id: 'cmd-1', command: 'send_message', sessionId: 's1' });
      expect(parseSent(web)).toMatchObject({
        type: 'response',
        id: 'cmd-1',
        error: { code: 'COMMAND_NOT_ALLOWED' },
      });
      expect(cli.send).not.toHaveBeenCalled();
    });

    it('rejects a non-allowlisted command with structured COMMAND_NOT_ALLOWED', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'eval',
        sessionId: 's1',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'COMMAND_NOT_ALLOWED',
          message: 'Command is not allowed',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('rejects a non-allowlisted command even when targeting a known session owner via connectionId', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'shell',
        sessionId: 's1',
        connectionId: 'cli-1',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'COMMAND_NOT_ALLOWED',
          message: 'Command is not allowed',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('rejects a non-allowlisted command with an unknown session before owner resolution', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'eval',
        sessionId: 'unknown-session',
      });

      // COMMAND_NOT_ALLOWED wins over "Session owner not found".
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'COMMAND_NOT_ALLOWED',
          message: 'Command is not allowed',
        },
      });
    });

    it('does not allocate a pending entry or forward a disallowed command', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'eval',
        sessionId: 's1',
      });
      const sent = parseSent(webWs) as Record<string, unknown>;
      expect(sent).toMatchObject({ type: 'response', id: 'cmd-1' });
      expect(sent.id).toBe('cmd-1');

      // The CLI must not have received any command envelope, and the DO must
      // not have allocated a pending slot, so a follow-up CLI response for a
      // fabricated correlation id is a no-op.
      expect(cliWs.send).not.toHaveBeenCalled();
      await sendCliResponse(doInstance, cliWs, { id: 'fabricated', result: 'noop' });
      expect(webWs.send).toHaveBeenCalledTimes(1);
    });

    it('still rejects an owner-fenced allowed command with SESSION_OWNER_CHANGED', async () => {
      const { doInstance, mockCtx } = setup();
      const currentOwner = addCliSocket(mockCtx, 'cli-1');
      const staleOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, currentOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, staleOwner, []);
      currentOwner.send.mockClear();
      staleOwner.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
        connectionId: 'cli-2',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
      expect(currentOwner.send).not.toHaveBeenCalled();
      expect(staleOwner.send).not.toHaveBeenCalled();
    });
  });

  describe('list_commands dedupe and size cap', () => {
    it('rejects a duplicate in-flight list_commands request for the same viewer session and owner', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-2',
        error: {
          source: 'relay',
          code: 'CATALOG_REQUEST_PENDING',
          message: 'Model catalog request already pending',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(1);
    });

    it('treats list_models and list_commands as distinct for dedupe purposes', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });

      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(2);
    });

    it('accepts a list_commands result at exactly 512 KiB', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();
      const result = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result,
      });
    });

    it('rejects a list_commands result one byte over 512 KiB', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1),
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CATALOG_TOO_LARGE',
          message: 'Model catalog response is too large',
        },
      });
    });

    it('rejects a multibyte list_commands result over 512 KiB', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: createUtf8OversizedResult(),
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CATALOG_TOO_LARGE',
          message: 'Model catalog response is too large',
        },
      });
    });
  });

  describe('old CLI upgrade-required mapping', () => {
    it('maps "unknown command: list_commands" to CLI_UPGRADE_REQUIRED with slash message', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_commands',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
        },
      });
    });

    it('maps "unknown command: list_directories" to CLI_UPGRADE_REQUIRED with slash message', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_directories',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1, path: 'src' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_directories',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
        },
      });
    });

    it('maps "unknown command: list_agents" to CLI_UPGRADE_REQUIRED', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_agents',
        connectionId: 'cli-1',
        data: { protocolVersion: 1, directory: 'src' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_agents',
      });

      expect(parseSent(webWs)).toMatchObject({
        type: 'response',
        id: 'cmd-1',
        error: { source: 'relay', code: 'CLI_UPGRADE_REQUIRED' },
      });
    });

    it('maps "unknown command: send_command" to CLI_UPGRADE_REQUIRED with slash message', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_command',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { command: 'init' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: send_command',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
        },
      });
    });

    it('maps "unknown command: exit_cli" to CLI_UPGRADE_REQUIRED with slash message', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: exit_cli',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
        },
      });
    });

    it('maps "unknown command: create_session" to CLI_UPGRADE_REQUIRED with create_session message', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { title: 'New session' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: create_session',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'CLI_UPGRADE_REQUIRED',
          message:
            'Creating remote sessions from mobile requires a newer Kilo CLI. Update Kilo CLI and reconnect.',
        },
      });
    });

    it('preserves "unknown command: list_models" because list_models is not in the upgrade-required set', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_models',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'unknown command: list_models',
      });
    });

    it('preserves an unrelated CLI string error for send_command', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_command',
        sessionId: 's1',
        data: { command: 'init' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'session not ready',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'session not ready',
      });
    });

    it('does not match a longer error that merely starts with "unknown command: list_commands"', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_commands: try again',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'unknown command: list_commands: try again',
      });
    });

    it('preserves a longer exit_cli unknown-command error', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: exit_cli: session not ready',
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'unknown command: exit_cli: session not ready',
      });
    });
  });

  describe('send_command / create_session negative coverage', () => {
    it('forwards two in-flight same-owner/same-session send_command requests without deduping', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_command',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { command: 'init' },
      });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'send_command',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { command: 'plan' },
      });

      const cliCommands = allSent(cliWs).filter(message => message.type === 'command');
      expect(cliCommands).toHaveLength(2);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'send_command',
        sessionId: 's1',
        data: { command: 'init' },
      });
      expect(cliCommands[1]).toMatchObject({
        type: 'command',
        command: 'send_command',
        sessionId: 's1',
        data: { command: 'plan' },
      });
      expect(cliCommands[0].id).not.toBe(cliCommands[1].id);
      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('forwards two in-flight create_session requests without deduping', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { title: 'First session' },
      });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { title: 'Second session' },
      });

      const cliCommands = allSent(cliWs).filter(message => message.type === 'command');
      expect(cliCommands).toHaveLength(2);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'create_session',
        data: { title: 'First session' },
      });
      expect(cliCommands[1]).toMatchObject({
        type: 'command',
        command: 'create_session',
        data: { title: 'Second session' },
      });
      expect(cliCommands[0].id).not.toBe(cliCommands[1].id);
      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('relays a send_command result over 512 KiB unchanged', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_command',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { command: 'init' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const result = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result,
      });
    });

    it('relays a create_session result over 512 KiB unchanged', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { title: 'Big session' },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const result = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result,
      });
    });
  });

  describe('web socket UTS grant organization SSO rechecks', () => {
    const ORG_ID = '00000000-0000-4000-8000-000000000001';
    const SESSION_ID = 'ses_12345678901234567890123456';
    const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';

    function requireSso(
      _db: unknown,
      params: { amr?: readonly string[]; ssoOrganizationId?: string },
      expectedOrganizationId?: string
    ): boolean {
      return (
        params.amr?.includes('sso') === true &&
        (expectedOrganizationId === undefined ||
          params.ssoOrganizationId === expectedOrganizationId)
      );
    }

    async function setupGrantSocket(
      attachment: Record<string, unknown> = {},
      cliSessions = [makeSession(SESSION_ID)]
    ) {
      const fixture = await createUtsFixture();
      const { doInstance, mockCtx } = setup({
        WORKER_ENV: 'development',
        UTS_FEED: fixture.feed,
      });
      const cli = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cli, cliSessions);
      cli.send.mockClear();
      const now = Math.floor(Date.now() / 1000);
      const web = createMockWs(['web'], {
        role: 'web',
        connectionId: 'web-grant',
        subscribedSessions: [],
        kiloUserId: 'usr_1',
        grant: {
          sub: 'usr_1',
          sid: crypto.randomUUID(),
          issuedAt: now - 10,
          expiresAt: now + 60,
        },
        grantCheckBy: Date.now() + 30_000,
        ...attachment,
      });
      mockCtx.addSocket(web);
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValue({
        kiloSessionId: SESSION_ID,
        organizationId: ORG_ID,
        cloudAgentSessionScopeId: null,
      });
      return { fixture, doInstance, mockCtx, cli, web };
    }

    it('denies subscription for a non-SSO UTS grant socket on an SSO-required session', async () => {
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockImplementation(
        async (_db, params) => requireSso(_db, params)
      );
      const { doInstance, cli, web } = await setupGrantSocket({
        legacySsoOrganizationId: 'org_legacy_must_not_synthesize_sso',
      });

      await sendSubscribe(doInstance, web, SESSION_ID);

      expect(allSent(cli).filter(message => message.type === 'subscribe')).toHaveLength(0);
      expect(web.send).not.toHaveBeenCalled();
      expect(web._attachment).toMatchObject({ subscribedSessions: [] });
      expect(organizationSsoMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
        expect.anything(),
        {
          organizationId: ORG_ID,
          amr: undefined,
        }
      );
    });

    it('admits subscription for an SSO-authenticated UTS grant socket with matching provenance', async () => {
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockImplementation(
        async (_db, params) => requireSso(_db, params, 'org_workos_match')
      );
      const { doInstance, cli, web } = await setupGrantSocket({
        grantSsoAuthenticated: true,
        grantSsoOrganizationId: 'org_workos_match',
      });

      await sendSubscribe(doInstance, web, SESSION_ID);

      expect(allSent(cli)).toContainEqual(
        expect.objectContaining({ type: 'subscribe', sessionId: SESSION_ID })
      );
      expect(parseSent(web)).toMatchObject({
        type: 'system',
        event: 'sessions.list',
      });
      expect(organizationSsoMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
        expect.anything(),
        {
          organizationId: ORG_ID,
          amr: ['sso'],
          ssoOrganizationId: 'org_workos_match',
        }
      );
    });

    it('denies subscription when the UTS grant SSO provenance names another organization', async () => {
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockImplementation(
        async (_db, params) => requireSso(_db, params, 'org_workos_match')
      );
      const { doInstance, cli, web } = await setupGrantSocket({
        grantSsoAuthenticated: true,
        grantSsoOrganizationId: 'org_workos_other',
      });

      await sendSubscribe(doInstance, web, SESSION_ID);

      expect(allSent(cli).filter(message => message.type === 'subscribe')).toHaveLength(0);
      expect(web.send).not.toHaveBeenCalled();
      expect(organizationSsoMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
        expect.anything(),
        {
          organizationId: ORG_ID,
          amr: ['sso'],
          ssoOrganizationId: 'org_workos_other',
        }
      );
    });

    it('rejects a command from a non-SSO UTS grant socket before forwarding it to the CLI', async () => {
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockImplementation(
        async (_db, params) => requireSso(_db, params)
      );
      const { doInstance, cli, web } = await setupGrantSocket();

      await sendCommand(doInstance, web, {
        id: 'cmd-sso',
        command: 'send_message',
        sessionId: SESSION_ID,
      });

      expect(parseSent(web)).toEqual({
        type: 'response',
        id: 'cmd-sso',
        error: {
          source: 'relay',
          code: 'SESSION_ACCESS_DENIED',
          message: 'You no longer have access to this session',
        },
      });
      expect(allSent(cli).filter(message => message.type === 'command')).toHaveLength(0);
    });

    it('rejects a connection-scoped organization create for a non-SSO UTS grant socket', async () => {
      organizationSsoMocks.readInteractiveOrganizationAccess.mockResolvedValue('sso_required');
      const { doInstance, cli, web } = await setupGrantSocket();

      await sendCommand(doInstance, web, {
        id: 'cmd-create',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { orgId: ORG_ID, title: 'Org session' },
      });

      expect(parseSent(web)).toEqual({
        type: 'response',
        id: 'cmd-create',
        error: {
          source: 'relay',
          code: 'ORGANIZATION_ACCESS_DENIED',
          message: 'You do not have access to this organization',
        },
      });
      expect(allSent(cli).filter(message => message.type === 'command')).toHaveLength(0);
      expect(organizationSsoMocks.readInteractiveOrganizationAccess).toHaveBeenCalledWith(
        expect.anything(),
        {
          kiloUserId: 'usr_1',
          organizationId: ORG_ID,
          amr: undefined,
        }
      );
    });

    it('delivers organization broadcasts only to admitted UTS grant proofs and deduplicates policy reads', async () => {
      setupOrganizationMembership(true);
      const { doInstance, mockCtx } = setup(databaseEnv());
      const bare = addWebSocket(mockCtx, 'bare');
      const now = Math.floor(Date.now() / 1000);
      const grantAttachment = (connectionId: string, extra: Record<string, unknown> = {}) =>
        createMockWs(['web'], {
          role: 'web',
          connectionId,
          subscribedSessions: [],
          kiloUserId: 'usr_1',
          grant: {
            sub: 'usr_1',
            sid: crypto.randomUUID(),
            issuedAt: now - 10,
            expiresAt: now + 60,
          },
          grantCheckBy: Date.now() + 30_000,
          ...extra,
        });
      const denied = grantAttachment('denied');
      const deniedDuplicate = grantAttachment('denied-duplicate');
      const admitted = grantAttachment('admitted', {
        grantSsoAuthenticated: true,
        grantSsoOrganizationId: 'org_workos_match',
      });
      for (const ws of [denied, deniedDuplicate, admitted]) mockCtx.addSocket(ws);
      organizationSsoMocks.admitsInteractiveOrganizationCredential.mockImplementation(
        async (_db, params) => requireSso(_db, params, 'org_workos_match')
      );

      const result = await doInstance.notifyWorkspaceUpdates([WORKTREE_ID], ORG_ID);

      expect(result).toEqual({ delivered: 2 });
      expect(bare.send).toHaveBeenCalledTimes(1);
      expect(admitted.send).toHaveBeenCalledTimes(1);
      expect(denied.send).not.toHaveBeenCalled();
      expect(deniedDuplicate.send).not.toHaveBeenCalled();
      expect(organizationSsoMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(2);
      expect(organizationSsoMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
        expect.anything(),
        {
          organizationId: ORG_ID,
          amr: undefined,
        }
      );
      expect(organizationSsoMocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
        expect.anything(),
        {
          organizationId: ORG_ID,
          amr: ['sso'],
          ssoOrganizationId: 'org_workos_match',
        }
      );
    });
  });

  describe('create_session organization scope', () => {
    const ORG_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const OTHER_ORG_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

    it('forwards a create_session for an organization the user belongs to', async () => {
      setupOrganizationMembership(true);
      const { doInstance, mockCtx } = setup(databaseEnv());
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { orgId: ORG_ID, title: 'Org session' },
      });

      const cliCommands = allSent(cliWs).filter(message => message.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'create_session',
        data: { orgId: ORG_ID, title: 'Org session' },
      });
      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('refuses a create_session for an organization the user does not belong to', async () => {
      setupOrganizationMembership(false);
      const { doInstance, mockCtx } = setup(databaseEnv());
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { orgId: ORG_ID, title: 'Org session' },
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'ORGANIZATION_ACCESS_DENIED',
          message: 'You do not have access to this organization',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(0);
    });

    it('refuses a create_session whose organization id is not a uuid', async () => {
      const { doInstance, mockCtx } = setup(databaseEnv());
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      vi.mocked(getWorkerDb).mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { orgId: 'not-a-uuid', title: 'Org session' },
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'ORGANIZATION_ACCESS_DENIED',
          message: 'You do not have access to this organization',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(0);
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
    });

    it('forwards a create_session without an organization id', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, []);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      vi.mocked(getWorkerDb).mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        connectionId: 'cli-1',
        data: { title: 'Personal session' },
      });

      const cliCommands = allSent(cliWs).filter(message => message.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'create_session',
        data: { title: 'Personal session' },
      });
      expect(webWs.send).not.toHaveBeenCalled();
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
    });

    it('forwards a session-scoped create whose organization matches the session', async () => {
      const { doInstance, mockCtx } = setup(databaseEnv());
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      vi.mocked(getWorkerDb).mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce({
        kiloSessionId: 's1',
        organizationId: ORG_ID,
        cloudAgentSessionScopeId: null,
      });

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1, orgId: ORG_ID },
      });

      const cliCommands = allSent(cliWs).filter(message => message.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'create_session',
        sessionId: 's1',
        data: { protocolVersion: 1, orgId: ORG_ID },
      });
      expect(webWs.send).not.toHaveBeenCalled();
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
    });

    it('refuses a session-scoped create for a different organization', async () => {
      const { doInstance, mockCtx } = setup(databaseEnv());
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce({
        kiloSessionId: 's1',
        organizationId: ORG_ID,
        cloudAgentSessionScopeId: null,
      });

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1, orgId: OTHER_ORG_ID },
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'ORGANIZATION_ACCESS_DENIED',
          message: 'You do not have access to this organization',
        },
      });
      expect(allSent(cliWs).filter(message => message.type === 'command')).toHaveLength(0);
    });

    it('forwards a session-scoped create for a session reached through a parent organization', async () => {
      setupOrganizationMembership(false);
      const { doInstance, mockCtx } = setup(databaseEnv());
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      vi.mocked(getWorkerDb).mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce({
        kiloSessionId: 's1',
        organizationId: ORG_ID,
        cloudAgentSessionScopeId: null,
      });

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'create_session',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1, orgId: ORG_ID },
      });

      const cliCommands = allSent(cliWs).filter(message => message.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'create_session',
        sessionId: 's1',
        data: { protocolVersion: 1, orgId: ORG_ID },
      });
      expect(webWs.send).not.toHaveBeenCalled();
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
    });
  });

  describe('exit_cli routing and relay policy', () => {
    it.each([
      { label: 'missing sessionId', input: { data: { protocolVersion: 1 } } },
      { label: 'missing data', input: { sessionId: 's1' } },
      {
        label: 'wrong protocol version',
        input: { sessionId: 's1', data: { protocolVersion: 2 } },
      },
      {
        label: 'extra data field',
        input: { sessionId: 's1', data: { protocolVersion: 1, extra: true } },
      },
      { label: 'null data', input: { sessionId: 's1', data: null } },
      {
        label: 'array data',
        input: { sessionId: 's1', data: [{ protocolVersion: 1 }] },
      },
      {
        label: 'primitive data',
        input: { sessionId: 's1', data: 'protocolVersion=1' },
      },
    ])('rejects $label before routing or pending allocation', async ({ input }) => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        ...input,
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'INVALID_COMMAND',
          message: 'Invalid command',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
      expect(Reflect.get(doInstance, 'pendingCommands')).toEqual(new Map());
    });

    it('routes exit_cli to the selected session owner with its data unchanged', async () => {
      const { doInstance, mockCtx } = setup();
      const selectedOwner = addCliSocket(mockCtx, 'cli-1');
      const otherCli = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, selectedOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, otherCli, [makeSession('s2')]);
      selectedOwner.send.mockClear();
      otherCli.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });

      expect(allSent(selectedOwner).filter(message => message.type === 'command')).toEqual([
        expect.objectContaining({
          type: 'command',
          command: 'exit_cli',
          sessionId: 's1',
          data: { protocolVersion: 1 },
        }),
      ]);
      expect(otherCli.send).not.toHaveBeenCalled();
    });

    it('rejects exit_cli when the selected owner snapshot is stale', async () => {
      const { doInstance, mockCtx } = setup();
      const currentOwner = addCliSocket(mockCtx, 'cli-1');
      const staleOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, currentOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, staleOwner, []);
      currentOwner.send.mockClear();
      staleOwner.send.mockClear();
      webWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-2',
        data: { protocolVersion: 1 },
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
      expect(currentOwner.send).not.toHaveBeenCalled();
      expect(staleOwner.send).not.toHaveBeenCalled();
    });

    it('rejects exit_cli when the session has no owner', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        data: { protocolVersion: 1 },
      });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'Session owner not found',
      });
    });

    it('does not dedupe concurrent exit_cli requests', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-2',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });

      const commands = allSent(cliWs).filter(message => message.type === 'command');
      expect(commands).toHaveLength(2);
      expect(commands[0].id).not.toBe(commands[1].id);
      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('relays an exit_cli result over 512 KiB unchanged', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      const correlationId = getCorrelationId(cliWs);
      const result = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result });

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result,
      });
    });

    it('resolves exit_cli successfully when heartbeat drops the session', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, []);

      await flushAsync();

      expect(allSent(webWs).find(m => m.type === 'response' && m.id === 'cmd-1')).toEqual({
        type: 'response',
        id: 'cmd-1',
        result: {},
      });
      expect(
        allSent(webWs).some(
          m =>
            m.type === 'response' &&
            m.id === 'cmd-1' &&
            isRecord(m.error) &&
            m.error.code === 'SESSION_OWNER_CHANGED'
        )
      ).toBe(false);

      const responsesBeforeLateAck = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'cmd-1'
      ).length;
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: {} });
      expect(allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-1')).toHaveLength(
        responsesBeforeLateAck
      );
    });

    it('resolves exit_cli successfully when the owning socket closes', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        result: {},
      });
    });

    it.each(['list_models', 'send_message'] as const)(
      'still fails %s with SESSION_OWNER_CHANGED when heartbeat drops the session',
      async command => {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1');
        const webWs = addWebSocket(mockCtx, 'web-1');

        sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
        cliWs.send.mockClear();
        webWs.send.mockClear();
        await sendCommand(doInstance, webWs, {
          id: 'cmd-1',
          command,
          sessionId: 's1',
          connectionId: 'cli-1',
        });
        webWs.send.mockClear();

        sendHeartbeat(doInstance, cliWs, []);

        await flushAsync();

        expect(allSent(webWs).find(m => m.type === 'response' && m.id === 'cmd-1')).toEqual({
          type: 'response',
          id: 'cmd-1',
          error: {
            source: 'relay',
            code: 'SESSION_OWNER_CHANGED',
            message: 'Session owner changed',
          },
        });
      }
    );

    it('still fails exit_cli with SESSION_OWNER_CHANGED on genuine takeover', async () => {
      const { doInstance, mockCtx } = setup();
      const firstOwner = addCliSocket(mockCtx, 'cli-1');
      const nextOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, nextOwner, []);
      firstOwner.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      webWs.send.mockClear();

      sendHeartbeat(doInstance, nextOwner, [makeSession('s1')]);

      await flushAsync();

      expect(allSent(webWs).find(m => m.type === 'response' && m.id === 'cmd-1')).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
    });

    it('still fails exit_cli with SESSION_OWNER_CHANGED when socket is replaced by reconnect', async () => {
      const { doInstance, mockCtx } = setup();
      const firstCli = connectCliSocket(doInstance, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstCli, [makeSession('s1')]);
      firstCli.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'exit_cli',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      webWs.send.mockClear();

      connectCliSocket(doInstance, 'cli-1');

      await flushAsync();

      expect(firstCli.close).toHaveBeenCalledWith(1000, 'replaced by reconnect');
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
    });
  });

  describe('CLI event forwarding', () => {
    it('forwards events to subscribed web sockets only', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const subWeb = addWebSocket(mockCtx, 'web-sub');
      const otherWeb = addWebSocket(mockCtx, 'web-other');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, subWeb, 's1');
      subWeb.send.mockClear();
      otherWeb.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 's1',
        event: 'message.updated',
        data: { id: 'msg-1' },
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      expect(subWeb.send).toHaveBeenCalledTimes(1);
      expect(parseSent(subWeb)).toEqual({
        type: 'event',
        sessionId: 's1',
        event: 'message.updated',
        data: { id: 'msg-1' },
      });
      expect(otherWeb.send).not.toHaveBeenCalled();
    });

    it('sends child events to both direct child subscribers and parent subscribers', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const parentWeb = addWebSocket(mockCtx, 'web-parent');
      const childWeb = addWebSocket(mockCtx, 'web-child');

      sendHeartbeat(doInstance, cliWs, [makeSession('parent-session')]);
      await sendSubscribe(doInstance, parentWeb, 'parent-session');
      await sendSubscribe(doInstance, childWeb, 'child-session-1');
      parentWeb.send.mockClear();
      childWeb.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 'child-session-1',
        parentSessionId: 'parent-session',
        event: 'message.updated',
        data: { id: 'msg-1' },
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      expect(parentWeb.send).toHaveBeenCalledTimes(1);
      expect(childWeb.send).toHaveBeenCalledTimes(1);
      const expected = {
        type: 'event',
        sessionId: 'child-session-1',
        parentSessionId: 'parent-session',
        event: 'message.updated',
        data: { id: 'msg-1' },
      };
      expect(parseSent(parentWeb)).toEqual(expected);
      expect(parseSent(childWeb)).toEqual(expected);
    });

    it('deduplicates when same socket subscribes to both child and parent', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('parent-session')]);
      await sendSubscribe(doInstance, webWs, 'parent-session');
      await sendSubscribe(doInstance, webWs, 'child-session-1');
      webWs.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 'child-session-1',
        parentSessionId: 'parent-session',
        event: 'message.updated',
        data: { id: 'msg-1' },
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      expect(webWs.send).toHaveBeenCalledTimes(1);
    });

    it('routes child event to parent session subscribers via parentSessionId', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('parent-session')]);
      await sendSubscribe(doInstance, webWs, 'parent-session');
      webWs.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 'child-session-1',
        parentSessionId: 'parent-session',
        event: 'message.updated',
        data: { id: 'msg-child-1' },
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toEqual({
        type: 'event',
        sessionId: 'child-session-1',
        parentSessionId: 'parent-session',
        event: 'message.updated',
        data: { id: 'msg-child-1' },
      });
    });

    it('drops child event when neither sessionId nor parentSessionId has subscribers', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('other-session')]);
      await sendSubscribe(doInstance, webWs, 'other-session');
      webWs.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 'child-session-1',
        parentSessionId: 'unknown-parent',
        event: 'message.updated',
        data: { id: 'msg-child-1' },
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('events without parentSessionId still route normally (backward compat)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, webWs, 's1');
      webWs.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 's1',
        event: 'message.updated',
        data: { id: 'msg-1' },
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toEqual({
        type: 'event',
        sessionId: 's1',
        event: 'message.updated',
        data: { id: 'msg-1' },
      });
    });

    it('child event does not include parentSessionId when not set', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendSubscribe(doInstance, webWs, 's1');
      webWs.send.mockClear();

      const eventMsg = JSON.stringify({
        type: 'event',
        sessionId: 's1',
        event: 'session.status',
        data: {},
      });
      await doInstance.webSocketMessage(cliWs as never, eventMsg);

      const sent = parseSent(webWs);
      expect(sent).not.toHaveProperty('parentSessionId');
    });
  });

  describe('broadcast resilience', () => {
    it('one closed socket does not abort send to other web sockets', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const failWeb = addWebSocket(mockCtx, 'web-fail');
      const okWeb = addWebSocket(mockCtx, 'web-ok');

      failWeb.send.mockClear();
      okWeb.send.mockClear();

      failWeb.send.mockImplementation(() => {
        throw new Error('socket closed');
      });

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      expect(okWeb.send).toHaveBeenCalledTimes(1);
      expect(parseSent(okWeb)).toMatchObject({
        type: 'system',
        event: 'sessions.heartbeat',
      });
    });
  });

  describe('ensureState (hibernation recovery)', () => {
    it('reconstructs sessionOwners and connectionSessions from CLI attachments', async () => {
      const { doInstance, mockCtx } = setup();

      const sessions = [makeSession('s1'), makeSession('s2')];
      addCliSocket(mockCtx, 'cli-1', sessions);
      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendSubscribe(doInstance, webWs, 's1');

      const web2 = addWebSocket(mockCtx, 'web-2');
      await sendCommand(doInstance, web2, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });

      const cliWs = mockCtx.sockets.find(s => s._tags.includes('cli'));
      expect(cliWs?.send).toHaveBeenCalled();
      const cliMsgs = allSent(cliWs!);
      const cmdMsg = cliMsgs.find((m: Record<string, unknown>) => m.type === 'command');
      expect(cmdMsg).toMatchObject({
        type: 'command',
        command: 'send_message',
      });
    });

    it('reconstructs webSubscriptions from web attachments', async () => {
      const { doInstance, mockCtx } = setup();

      const cliWs = addCliSocket(mockCtx, 'cli-1', [makeSession('s1')]);
      const webWs = addWebSocket(mockCtx, 'web-1', ['s1']);

      const triggerMsg = JSON.stringify({
        type: 'event',
        sessionId: 's1',
        event: 'test',
        data: {},
      });
      await doInstance.webSocketMessage(cliWs as never, triggerMsg);

      expect(webWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(webWs)).toMatchObject({
        type: 'event',
        sessionId: 's1',
      });
    });

    it('does not restore subscriptions from a viewer already replaced before hibernation', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [makeSession('s1')]);
      const replacedWeb = addWebSocket(mockCtx, 'web-old', ['s1']);
      replacedWeb.serializeAttachment({
        role: 'web',
        connectionId: 'web-old',
        subscribedSessions: ['s1'],
        replaced: true,
      });

      void doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({
          type: 'event',
          sessionId: 's1',
          event: 'test',
          data: {},
        })
      );

      expect(replacedWeb.send).not.toHaveBeenCalled();
    });

    it('evicts a hibernated web socket with no subscribedSessions and preserves healthy sockets', async () => {
      const { doInstance, mockCtx } = setup();
      const corruptWeb = createMockWs(['web'], {
        role: 'web',
        connectionId: 'web-corrupt',
        kiloUserId: 'usr_1',
      });
      mockCtx.addSocket(corruptWeb);
      const healthyCli = addCliSocket(mockCtx, 'cli-healthy', [makeSession('s-healthy')]);
      const healthyWeb = addWebSocket(mockCtx, 'web-healthy', ['s-healthy']);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        expect(doInstance.getActiveSessions()).toEqual([
          { id: 's-healthy', status: 'busy', title: 'Test', connectionId: 'cli-healthy' },
        ]);
        expect(corruptWeb.close).toHaveBeenCalledWith(1011, 'corrupt attachment');
        expect(warn).toHaveBeenCalledWith(
          'Evicting WebSocket with corrupt attachment',
          expect.objectContaining({ reason: expect.stringContaining('subscribedSessions') })
        );

        await doInstance.webSocketMessage(
          healthyCli as never,
          JSON.stringify({ type: 'event', sessionId: 's-healthy', event: 'test', data: {} })
        );
        expect(healthyWeb.send).toHaveBeenCalledTimes(1);
        expect(corruptWeb.send).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('evicts a hibernated web socket whose attachment deserialization throws and preserves healthy sockets', async () => {
      const { doInstance, mockCtx } = setup();
      const corruptWeb = createMockWs(['web']);
      corruptWeb.deserializeAttachment = () => {
        throw new Error('secret attachment bytes');
      };
      mockCtx.addSocket(corruptWeb);
      const healthyCli = addCliSocket(mockCtx, 'cli-healthy', [makeSession('s-healthy')]);
      const healthyWeb = addWebSocket(mockCtx, 'web-healthy', ['s-healthy']);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        expect(doInstance.getActiveSessions()).toEqual([
          { id: 's-healthy', status: 'busy', title: 'Test', connectionId: 'cli-healthy' },
        ]);
        expect(corruptWeb.close).toHaveBeenCalledWith(1011, 'corrupt attachment');
        expect(warn).toHaveBeenCalledWith(
          'Evicting WebSocket with corrupt attachment',
          expect.objectContaining({ reason: 'deserialize_threw:Error' })
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret attachment bytes');

        await doInstance.webSocketMessage(
          healthyCli as never,
          JSON.stringify({ type: 'event', sessionId: 's-healthy', event: 'test', data: {} })
        );
        expect(healthyWeb.send).toHaveBeenCalledTimes(1);
        expect(corruptWeb.send).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps stored attachment prLink metadata within shared bounds and preserves extra keys', () => {
      const { doInstance, mockCtx } = setup();
      const prLink = {
        platform: 'github',
        prUrl: 'https://github.com/o/r/pull/42',
        prNumber: 2_147_483_647,
        headRef: 'fix/typo',
        headSha: 'abc123',
        retained: true,
      };
      const storedCli = createMockWs(['cli'], {
        role: 'cli',
        connectionId: 'cli-stored',
        sessions: [{ ...makeSession('s-stored'), prLink }],
      });
      mockCtx.addSocket(storedCli);

      expect(doInstance.getActiveSessions()).toEqual([
        expect.objectContaining({
          id: 's-stored',
          connectionId: 'cli-stored',
          prLink,
        }),
      ]);
      expect(storedCli.close).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'a missing connectionId',
        expectedReason: 'connectionId',
        attachment: { role: 'cli', sessions: [makeSession('corrupt-session')] },
      },
      {
        name: 'non-array sessions',
        expectedReason: 'sessions',
        attachment: { role: 'cli', connectionId: 'cli-corrupt', sessions: null },
      },
      {
        name: 'a stored prLink above the PostgreSQL int4 range',
        expectedReason: 'prNumber',
        attachment: {
          role: 'cli',
          connectionId: 'cli-corrupt',
          sessions: [
            {
              ...makeSession('corrupt-session'),
              prLink: {
                platform: 'github',
                prUrl: 'https://github.com/o/r/pull/1',
                prNumber: 2_147_483_648,
              },
            },
          ],
        },
      },
    ])(
      'evicts a hibernated CLI socket with $name and preserves healthy sockets',
      async ({ expectedReason, attachment }) => {
        const { doInstance, mockCtx } = setup();
        const corruptCli = createMockWs(['cli'], attachment);
        mockCtx.addSocket(corruptCli);
        const healthyCli = addCliSocket(mockCtx, 'cli-healthy', [makeSession('s-healthy')]);
        const healthyWeb = addWebSocket(mockCtx, 'web-healthy', ['s-healthy']);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
          expect(doInstance.getActiveSessions()).toEqual([
            { id: 's-healthy', status: 'busy', title: 'Test', connectionId: 'cli-healthy' },
          ]);
          expect(corruptCli.close).toHaveBeenCalledWith(1011, 'corrupt attachment');
          expect(warn).toHaveBeenCalledWith(
            'Evicting WebSocket with corrupt attachment',
            expect.objectContaining({ reason: expect.stringContaining(expectedReason) })
          );

          await doInstance.webSocketMessage(
            healthyCli as never,
            JSON.stringify({ type: 'event', sessionId: 's-healthy', event: 'test', data: {} })
          );
          expect(healthyWeb.send).toHaveBeenCalledTimes(1);
          expect(corruptCli.send).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      }
    );
  });

  describe('getActiveSessions', () => {
    it('getActiveSession returns the exact aggregate row for one live session', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(
        doInstance,
        cliWs,
        [
          makeSession('root-1', 'busy', 'Root session', undefined, 'linux'),
          makeSession('child-1', 'permission', 'Child session', 'root-1'),
          makeSession('other', 'idle', 'Other session'),
        ],
        { protocolVersion: '2', capabilities: { attachments: true } }
      );

      const aggregated = doInstance.getActiveSessions();
      const expected = aggregated.find(session => session.id === 'root-1');
      expect(doInstance.getActiveSession('root-1')).toEqual(expected);
      expect(doInstance.getActiveSession('other')).toEqual(
        aggregated.find(session => session.id === 'other')
      );
    });

    it('getActiveSession returns null for unknown, cleared, and disconnected sessions', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);

      expect(doInstance.getActiveSession('missing')).toBeNull();
      await doInstance.clearSession('s1');
      expect(doInstance.getActiveSession('s1')).toBeNull();
      mockCtx.removeSocket(cliWs);
      expect(doInstance.getActiveSession('s2')).toBeNull();
    });

    it('returns sessions from live CLI connections', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('s1', 'busy', 'Fix bug'),
        makeSession('s2', 'idle', 'Review PR'),
      ]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        { id: 's1', status: 'busy', title: 'Fix bug', connectionId: 'cli-1' },
        { id: 's2', status: 'idle', title: 'Review PR', connectionId: 'cli-1' },
      ]);
    });

    it('includes the CLI-reported protocolVersion on each session row', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'busy', 'Fix bug')], {
        protocolVersion: '1',
      });

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        {
          id: 's1',
          status: 'busy',
          title: 'Fix bug',
          connectionId: 'cli-1',
          protocolVersion: '1',
        },
      ]);
    });

    it('excludes sessions from stale connections without live sockets', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      mockCtx.removeSocket(cliWs);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([]);
    });

    it('keeps a cleared session out of the list while its CLI still reports it', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);

      await doInstance.clearSession('s1');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);

      expect(doInstance.getActiveSessions().map(session => session.id)).toEqual(['s2']);
    });

    it('excludes child sessions reported with parentSessionId in heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('root-1', 'busy', 'Root session'),
        makeSession('child-1', 'busy', 'Child session', 'root-1'),
      ]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        {
          id: 'root-1',
          status: 'busy',
          title: 'Root session',
          connectionId: 'cli-1',
        },
      ]);
    });

    it('hoists a child needs-input status onto the root row', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('root-1', 'busy', 'Root session'),
        makeSession('child-1', 'permission', 'Child session', 'root-1'),
      ]);

      expect(doInstance.getActiveSessions()).toEqual([
        { id: 'root-1', status: 'permission', title: 'Root session', connectionId: 'cli-1' },
      ]);

      sendHeartbeat(doInstance, cliWs, [
        makeSession('root-1', 'busy', 'Root session'),
        makeSession('child-1', 'busy', 'Child session', 'root-1'),
      ]);

      expect(doInstance.getActiveSessions()).toEqual([
        { id: 'root-1', status: 'busy', title: 'Root session', connectionId: 'cli-1' },
      ]);
    });

    it('emits session.status.updated on the root when a child raise appears and clears', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const statusEvents = () =>
        webWs.send.mock.calls
          .map(call => JSON.parse(call[0] as string) as { event?: string; data?: unknown })
          .filter(msg => msg.event === 'session.status.updated')
          .map(
            msg => msg.data as { sessionId: string; status: string; previousStatus: string | null }
          );

      sendHeartbeat(doInstance, cliWs, [
        makeSession('root-1', 'busy', 'Root session'),
        makeSession('child-1', 'permission', 'Child session', 'root-1'),
      ]);
      expect(statusEvents()).toMatchObject([
        { sessionId: 'root-1', status: 'permission', previousStatus: null },
      ]);

      webWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('root-1', 'busy', 'Root session')]);
      expect(statusEvents()).toMatchObject([
        { sessionId: 'root-1', status: 'busy', previousStatus: 'permission' },
      ]);

      webWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('root-1', 'busy', 'Root session')]);
      expect(statusEvents()).toEqual([]);
    });

    it('cleans up child tracking when session disappears from heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('root-1', 'busy', 'Root session'),
        makeSession('child-1', 'busy', 'Child session', 'root-1'),
      ]);

      sendHeartbeat(doInstance, cliWs, [makeSession('root-1', 'idle', 'Root session')]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        {
          id: 'root-1',
          status: 'idle',
          title: 'Root session',
          connectionId: 'cli-1',
        },
      ]);
    });

    it('forwards the per-session platform when the CLI reports it (newer CLIs)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('s1', 'busy', 'On a Mac', undefined, 'darwin'),
        makeSession('s2', 'idle', 'Other'),
      ]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        {
          id: 's1',
          status: 'busy',
          title: 'On a Mac',
          connectionId: 'cli-1',
          platform: 'darwin',
        },
        { id: 's2', status: 'idle', title: 'Other', connectionId: 'cli-1' },
      ]);
    });

    it('omits the platform key entirely for legacy CLIs (byte-identical response)', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1', 'busy', 'Legacy')]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        { id: 's1', status: 'busy', title: 'Legacy', connectionId: 'cli-1' },
      ]);
      expect(result[0]).not.toHaveProperty('platform');
    });

    it('forwards a scheduled status and its wake time (scheduledAt)', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        {
          id: 's1',
          status: 'scheduled',
          title: 'Wake later',
          scheduledAt: '2026-09-24T09:00:00.000Z',
        },
      ]);

      expect(doInstance.getActiveSessions()).toEqual([
        {
          id: 's1',
          status: 'scheduled',
          title: 'Wake later',
          connectionId: 'cli-1',
          scheduledAt: '2026-09-24T09:00:00.000Z',
        },
      ]);
    });

    it('forwards scheduled without a wake time when the CLI omits scheduledAt', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [{ id: 's1', status: 'scheduled', title: 'Wake later' }]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        { id: 's1', status: 'scheduled', title: 'Wake later', connectionId: 'cli-1' },
      ]);
      expect(result[0]).not.toHaveProperty('scheduledAt');
    });

    it('keeps the session when the CLI sends an explicit null scheduledAt', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [
        { id: 's1', status: 'scheduled', title: 'Wake later', scheduledAt: null },
        { id: 's2', status: 'busy', title: 'Working', scheduledAt: null },
      ]);

      const result = doInstance.getActiveSessions();
      expect(result).toEqual([
        { id: 's1', status: 'scheduled', title: 'Wake later', connectionId: 'cli-1' },
        { id: 's2', status: 'busy', title: 'Working', connectionId: 'cli-1' },
      ]);
      // The explicit null reads as no wake time. `sessions.list` carries these
      // rows as JSON, and JSON drops the undefined value, so the row the web
      // `activeSessionsResponseSchema` strict-parses matches the omitted-field
      // case instead of failing on a null.
      expect(result[0].scheduledAt).toBeUndefined();
      expect(result[1].scheduledAt).toBeUndefined();
      expect(JSON.parse(JSON.stringify(result[0]))).not.toHaveProperty('scheduledAt');
    });

    it('accepts an unrecognized status without dropping the session', () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [{ id: 's1', status: 'brand-new-status', title: 'Future' }]);

      expect(doInstance.getActiveSessions()).toEqual([
        { id: 's1', status: 'brand-new-status', title: 'Future', connectionId: 'cli-1' },
      ]);
    });
  });

  describe('live CLI socket index', () => {
    it('serves a 12,180-row aggregate, a web connect and a status update without rereading attachments', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      // 174 live connections, 70 rows each. The index is the whole point of the
      // change: 12,180 rows must not cost 174 attachment deserializations per
      // aggregate, per web connect or per status update.
      const cliSockets: MockWS[] = [];
      for (let connection = 0; connection < 174; connection++) {
        const sessions = Array.from({ length: 70 }, (_, row) => ({
          id: `ses_${connection}_${row}`,
          status: 'busy',
          title: `Session ${connection}-${row}`,
        }));
        cliSockets.push(addCliSocket(mockCtx, `cli-${connection}`, sessions));
      }

      // The first read reconstructs the index from the attachments once, before
      // any measurement.
      expect(doInstance.getActiveSessions()).toHaveLength(12_180);

      let attachmentReads = 0;
      for (const ws of cliSockets) {
        const read = ws.deserializeAttachment;
        ws.deserializeAttachment = () => {
          attachmentReads += 1;
          return read();
        };
      }

      // The index answers the aggregate and both ownership lookups.
      const first = doInstance.getActiveSessions();
      expect(first).toHaveLength(12_180);
      expect(doInstance.getActiveSessions()).toHaveLength(12_180);
      expect(doInstance.hasActiveCliSession('ses_0_0')).toBe(true);
      expect(attachmentReads).toBe(0);

      // A web connect sends the same list from the index.
      connectWebSocket(doInstance, 'web-1');
      expect(attachmentReads).toBe(0);

      // One status update reads only the owning connection's attachment.
      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 'ses_0_0',
          previousStatus: 'busy',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-12-15T10:00:00.000Z',
        },
      });
      expect(attachmentReads).toBe(1);
      const after = doInstance.getActiveSessions();
      expect(after).toHaveLength(12_180);
      expect(after.find(session => session.id === 'ses_0_0')).toMatchObject({
        status: 'idle',
        connectionId: 'cli-0',
      });

      // The index read equals a cold rebuild from the same attachments: the
      // aggregate stays byte-identical to the scan it replaces.
      const cold = new UserConnectionDO(ctx as never, {} as Env).getActiveSessions();
      expect(JSON.stringify(cold)).toBe(JSON.stringify(after));
    });

    it('keeps the replacement entry when the closing socket reports its close', async () => {
      const { doInstance } = setup();
      const first = connectCliSocket(doInstance, 'cli-1');
      sendHeartbeat(doInstance, first, [makeSession('s1')]);
      const replacement = connectCliSocket(doInstance, 'cli-1');
      sendHeartbeat(doInstance, replacement, [makeSession('s1')]);

      await doInstance.webSocketClose(first as never, 1000, 'replaced by reconnect', true);

      expect(doInstance.hasActiveCliSession('s1')).toBe(true);
      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', connectionId: 'cli-1' }]);
    });

    it('keeps the replacement after a late heartbeat from the closing socket', async () => {
      const { doInstance } = setup();
      const first = connectCliSocket(doInstance, 'cli-1');
      await doInstance.webSocketMessage(
        first as never,
        JSON.stringify({
          type: 'heartbeat',
          protocolVersion: '1',
          sessions: [makeSession('s1', 'question'), makeSession('ses_stale', 'busy')],
        })
      );
      const replacement = connectCliSocket(doInstance, 'cli-1');
      await doInstance.webSocketMessage(
        replacement as never,
        JSON.stringify({
          type: 'heartbeat',
          protocolVersion: '2',
          sessions: [makeSession('s1', 'question')],
        })
      );

      // A heartbeat that was already in flight from the socket the reconnect
      // replaced must not touch the maps the replacement now owns.
      await doInstance.webSocketMessage(
        first as never,
        JSON.stringify({
          type: 'heartbeat',
          protocolVersion: '0',
          sessions: [makeSession('s1', 'idle'), makeSession('ses_stale', 'busy')],
        })
      );
      expect(doInstance.getActiveSessions()).toMatchObject([
        { id: 's1', status: 'question', connectionId: 'cli-1', protocolVersion: '2' },
      ]);

      await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 's1',
          previousStatus: 'question',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-12-15T10:00:00.000Z',
        },
      });
      // The status update reached the open replacement, not the closing socket.
      expect(replacement.deserializeAttachment()).toMatchObject({
        sessions: [{ id: 's1', status: 'idle' }],
      });

      // The closing socket's own close event must keep the replacement's ownership.
      await doInstance.webSocketClose(first as never, 1000, 'replaced by reconnect', true);
      expect(doInstance.hasActiveCliSession('s1')).toBe(true);
      expect(doInstance.getActiveSessions()).toMatchObject([
        { id: 's1', status: 'idle', connectionId: 'cli-1' },
      ]);
    });

    it('does not let a close event delete a replacement that attached during its cleanup', async () => {
      const { doInstance, mockCtx } = setup();
      const oldCli = addCliSocket(mockCtx, 'cli-1', [makeSession('s1')]);
      await doInstance.webSocketMessage(
        oldCli as never,
        JSON.stringify({ type: 'heartbeat', sessions: [makeSession('s1')] })
      );

      const closing = doInstance.webSocketClose(oldCli as never, 0, '', false);
      // The close handler is suspended on its terminal writes; a reconnect
      // attaches and registers the replacement before it resumes.
      connectCliSocket(doInstance, 'cli-1');
      await closing;

      expect(doInstance.hasActiveCliSession('s1')).toBe(true);
      expect(doInstance.getActiveSessions()).toMatchObject([{ id: 's1', connectionId: 'cli-1' }]);
    });

    it('retires every socket that shares a reconnecting connection id', async () => {
      const { doInstance, mockCtx } = setup();
      const closing = addCliSocket(mockCtx, 'cli-1', [makeSession('s1', 'busy')]);
      closing.readyState = WebSocket.CLOSING;
      const duplicate = addCliSocket(mockCtx, 'cli-1', [makeSession('s1', 'busy')]);
      await doInstance.webSocketMessage(
        duplicate as never,
        JSON.stringify({ type: 'heartbeat', sessions: [makeSession('s1', 'busy')] })
      );

      connectCliSocket(doInstance, 'cli-1');

      expect(closing.close).toHaveBeenCalledWith(1000, 'replaced by reconnect');
      expect(duplicate.close).toHaveBeenCalledWith(1000, 'replaced by reconnect');

      // The retired duplicate cannot take the connection id back.
      await doInstance.webSocketMessage(
        duplicate as never,
        JSON.stringify({ type: 'heartbeat', sessions: [makeSession('s1', 'idle')] })
      );
      expect(doInstance.getActiveSessions()).toMatchObject([
        { id: 's1', status: 'busy', connectionId: 'cli-1' },
      ]);
    });

    it('drops a timed-out connection from the index when the alarm closes it', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [makeSession('s1')]);
      expect(doInstance.getActiveSessions()).toHaveLength(1);

      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      await doInstance.alarm();

      expect(cliWs.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
      expect(doInstance.hasActiveCliSession('s1')).toBe(false);
      expect(doInstance.getActiveSessions()).toEqual([]);

      // A heartbeat that was already in flight must not restore the entry.
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions: [makeSession('s1')] })
      );
      expect(doInstance.hasActiveCliSession('s1')).toBe(false);
      expect(doInstance.getActiveSessions()).toEqual([]);
    });

    it('drops a device-revoked connection from the index', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(
        mockCtx,
        'cli-1',
        [makeSession('s1')],
        undefined,
        undefined,
        'device-1'
      );
      expect(doInstance.getActiveSessions()).toHaveLength(1);

      expect(doInstance.closeDeviceSockets('device-1')).toBe(1);

      expect(doInstance.hasActiveCliSession('s1')).toBe(false);
      expect(doInstance.getActiveSessions()).toEqual([]);

      // A heartbeat that was already in flight must not restore the entry.
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions: [makeSession('s1')] })
      );
      expect(doInstance.hasActiveCliSession('s1')).toBe(false);
      expect(doInstance.getActiveSessions()).toEqual([]);
    });
  });

  describe('heartbeat attachment compatibility', () => {
    // Measured by the native Workers regression, not inferred from JSON size.
    const capacityMessage =
      "A WebSocket 'attachment' cannot be larger than 16384 bytes.'attachment' was 16472 bytes.";
    const legacyInstance = {
      name: 'current-host',
      projectName: 'current-project',
      version: '1.0.0',
    };
    const heartbeat = {
      type: 'heartbeat',
      protocolVersion: '1',
      capabilities: { attachments: true, sessionClone: true },
      instance: {
        ...legacyInstance,
        kind: 'remote' as const,
        startedAt: '2026-08-28T12:34:56.789Z',
        gitBranch: 'feature/identity',
      },
      sessions: [
        {
          id: 'current-session',
          status: 'busy',
          title: 'Current title',
          gitUrl: 'https://github.com/org/project.git',
          gitBranch: 'session-branch',
          parentSessionId: 'parent-session',
          platform: 'darwin',
          prLink: {
            platform: 'github',
            prUrl: 'https://github.com/org/project/pull/1',
            prNumber: 1,
          },
        },
      ],
    };

    it('keeps the instance metadata and the acknowledgement when the write hits the frame limit', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(
        mockCtx,
        'cli-1',
        [makeSession('previous-session', 'idle')],
        { name: 'previous-host', projectName: 'previous-project', version: '0.0.0' },
        'usr_1'
      );
      const webWs = addWebSocket(mockCtx);
      doInstance.getActiveSessions();
      const now = Date.now() + 1_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const write = vi.spyOn(cliWs, 'serializeAttachment').mockImplementationOnce(() => {
        throw new Error(capacityMessage);
      });

      await doInstance.webSocketMessage(cliWs as never, JSON.stringify(heartbeat));

      expect(write).toHaveBeenCalledTimes(2);
      expect(cliWs.deserializeAttachment()).toEqual({
        role: 'cli',
        connectionId: 'cli-1',
        sessions: [],
        sessionsTrimmed: 1,
        heartbeatAt: now,
        protocolVersion: '1',
        capabilities: heartbeat.capabilities,
        kiloUserId: 'usr_1',
        instance: heartbeat.instance,
      });
      expect(doInstance.hasActiveCliSession('current-session')).toBe(true);
      expect(doInstance.hasActiveCliSession('previous-session')).toBe(false);
      expect(doInstance.getConnectedInstances()).toEqual({
        instances: [
          { connectionId: 'cli-1', ...heartbeat.instance, capabilities: heartbeat.capabilities },
        ],
      });
      expect(allSent(webWs)).toEqual([
        {
          type: 'system',
          event: 'sessions.heartbeat',
          data: {
            connectionId: 'cli-1',
            protocolVersion: '1',
            capabilities: heartbeat.capabilities,
            sessions: [{ ...heartbeat.sessions[0], capabilities: heartbeat.capabilities }],
          },
        },
      ]);
      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
    });

    it.each([
      { label: 'unrelated error', error: new Error('unrelated persistence failure'), writes: 1 },
      { label: 'wrong error class', error: new TypeError(capacityMessage), writes: 1 },
      { label: 'capacity on both attempts', error: new Error(capacityMessage), writes: 2 },
    ])(
      'acknowledges and broadcasts when persistence fails with $label',
      async ({ error, writes }) => {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1', [], heartbeat.instance);
        const webWs = addWebSocket(mockCtx);
        doInstance.getActiveSessions();
        const before = structuredClone(cliWs.deserializeAttachment());
        const write = vi.spyOn(cliWs, 'serializeAttachment').mockImplementation(() => {
          throw error;
        });

        await doInstance.webSocketMessage(cliWs as never, JSON.stringify(heartbeat));

        expect(write).toHaveBeenCalledTimes(writes);
        expect(cliWs.deserializeAttachment()).toEqual(before);
        expect(doInstance.hasActiveCliSession('current-session')).toBe(true);
        expect(allSent(webWs)).toEqual([expect.objectContaining({ event: 'sessions.heartbeat' })]);
        expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
      }
    );

    it.each([undefined, legacyInstance])(
      'writes a metadata-free heartbeat once: %j',
      async instance => {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1', [], heartbeat.instance);
        doInstance.getActiveSessions();
        const write = vi.spyOn(cliWs, 'serializeAttachment');
        await doInstance.webSocketMessage(
          cliWs as never,
          JSON.stringify({ ...heartbeat, instance })
        );
        expect(write).toHaveBeenCalledTimes(1);
        const attachment = cliWs.deserializeAttachment() as {
          instance?: Instance;
          sessions: unknown;
        };
        expect(attachment.instance).toEqual(instance);
        expect(attachment.sessions).toEqual(heartbeat.sessions);
        expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
      }
    );
  });

  describe('attachment frame capacity', () => {
    const ATTACHMENT_FRAME_BYTES = 16_384;

    /**
     * Enforce the platform frame per write, the way workerd does, so a
     * regression that only shows up past the frame is exercised.
     */
    function capAttachment(ws: MockWS) {
      return vi.spyOn(ws, 'serializeAttachment').mockImplementation((att: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(att)).byteLength;
        if (bytes > ATTACHMENT_FRAME_BYTES) {
          throw new Error(
            `A WebSocket 'attachment' cannot be larger than 16384 bytes.'attachment' was ${bytes} bytes.`
          );
        }
        ws._attachment = att;
      });
    }

    /** A session list that cannot fit in one attachment frame. */
    function oversizedSessions(): Array<{ id: string; status: string; title: string }> {
      return Array.from({ length: 200 }, (_, index) =>
        makeSession(`ses-cap-${index}`, 'busy', 'A session title long enough to fill the frame')
      );
    }

    it('acknowledges a heartbeat whose session list fills the attachment frame', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      capAttachment(cliWs);
      const sessions = oversizedSessions();

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions })
      );

      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
      expect(
        new TextEncoder().encode(JSON.stringify(cliWs.deserializeAttachment())).byteLength
      ).toBeLessThanOrEqual(ATTACHMENT_FRAME_BYTES);
      const persisted = cliWs.deserializeAttachment() as { sessions: unknown[] };
      expect(persisted.sessions.length).toBeGreaterThan(0);
      expect(persisted.sessions.length).toBeLessThan(sessions.length);
      const broadcast = allSent(webWs).find(message => message.event === 'sessions.heartbeat');
      expect((broadcast?.data as { sessions: unknown[] } | undefined)?.sessions).toHaveLength(
        sessions.length
      );
      expect(doInstance.hasActiveCliSession('ses-cap-199')).toBe(true);
    });

    it('persists an attention row ahead of the busy rows that filled the frame', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      capAttachment(cliWs);
      const sessions = [
        ...oversizedSessions(),
        { id: 'ses-cap-permission', status: 'permission', title: 'Approve the command' },
      ];

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions })
      );

      const persisted = cliWs.deserializeAttachment() as { sessions: Array<{ id: string }> };
      expect(persisted.sessions.map(session => session.id)).toContain('ses-cap-permission');
      expect(persisted.sessions.length).toBeLessThan(sessions.length);
      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
    });

    it('persists the root row that surfaces a subagent raise', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      capAttachment(cliWs);
      const sessions = [
        ...oversizedSessions(),
        {
          id: 'ses-cap-root',
          status: 'busy',
          title: 'Root waiting on a subagent',
        },
        {
          id: 'ses-cap-child',
          status: 'permission',
          title: 'Subagent approval',
          parentSessionId: 'ses-cap-root',
        },
      ];

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions })
      );

      const persisted = cliWs.deserializeAttachment() as { sessions: Array<{ id: string }> };
      expect(persisted.sessions.map(session => session.id)).toContain('ses-cap-root');
      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
    });

    it('delivers status events when the owning CLI attachment cannot hold the full list', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      capAttachment(cliWs);
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      webWs.send.mockClear();
      const changedAt = '2026-11-10T10:00:00.000Z';

      const result = await doInstance.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 'ses-cap-0',
          previousStatus: 'busy',
          status: 'idle',
          statusUpdatedAt: changedAt,
          changedAt,
        },
      });

      expect(result).toEqual({ delivered: 1 });
      expect(allSent(webWs).at(-1)).toMatchObject({
        event: 'session.status.updated',
        data: { sessionId: 'ses-cap-0', status: 'idle' },
      });
      expect(
        new TextEncoder().encode(JSON.stringify(cliWs.deserializeAttachment())).byteLength
      ).toBeLessThanOrEqual(ATTACHMENT_FRAME_BYTES);
    });

    it('reports a steady trim once, not once per heartbeat', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      capAttachment(cliWs);
      const warn = vi.spyOn(console, 'warn');
      const heartbeat = JSON.stringify({
        type: 'heartbeat',
        protocolVersion: '1',
        sessions: oversizedSessions(),
      });

      await doInstance.webSocketMessage(cliWs as never, heartbeat);
      await doInstance.webSocketMessage(cliWs as never, heartbeat);

      const trims = warn.mock.calls.filter(call =>
        String(call[0]).includes('Trimmed the CLI socket attachment')
      );
      expect(trims).toHaveLength(1);
      warn.mockRestore();
    });

    it('keeps the trim marker through a partial write and clears it on a complete one', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      capAttachment(cliWs);
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      expect(cliWs.deserializeAttachment()).toHaveProperty('sessionsTrimmed');

      // A hibernation wake knows only the kept rows; a status event then writes
      // that short list, which fits but cannot prove the CLI owns nothing else.
      const restored = new UserConnectionDO(mockCtx.build() as never, {} as Env);
      await restored.notifySessionEvent({
        type: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: 'ses-cap-0',
          previousStatus: 'busy',
          status: 'idle',
          statusUpdatedAt: null,
          changedAt: '2026-11-10T10:00:00.000Z',
        },
      });
      const afterNotify = cliWs.deserializeAttachment() as { sessionsTrimmed?: number };
      expect(afterNotify.sessionsTrimmed).toBeGreaterThan(0);
      expect(afterNotify).toHaveProperty('sessionsTrimmed');

      // A heartbeat carries the whole live list, so a list that fits means
      // nothing was shed and the marker goes.
      await restored.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: [makeSession('s1')] })
      );
      expect(cliWs.deserializeAttachment()).not.toHaveProperty('sessionsTrimmed');
    });

    it('waits for the next heartbeat instead of failing a command for a shed row', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      capAttachment(cliWs);
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      // Rebuild in-memory ownership from the trimmed attachment, the state a
      // hibernation wake produces.
      const restored = new UserConnectionDO(mockCtx.build() as never, {} as Env);
      webWs.send.mockClear();

      const command = restored.webSocketMessage(
        webWs as never,
        JSON.stringify({
          type: 'command',
          id: 'cmd-1',
          command: 'send_message',
          sessionId: 'ses-cap-199',
        })
      );
      await flushAsync();
      expect(allSent(webWs)).toEqual([]);

      await restored.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      await command;

      expect(allSent(cliWs).some(message => message.type === 'command')).toBe(true);
      expect(allSent(webWs).some(message => message.error)).toBe(false);
    });

    it('waits for the next heartbeat when the viewer names the owning connection', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx);
      capAttachment(cliWs);
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      const restored = new UserConnectionDO(mockCtx.build() as never, {} as Env);
      webWs.send.mockClear();

      const command = restored.webSocketMessage(
        webWs as never,
        JSON.stringify({
          type: 'command',
          id: 'cmd-1',
          command: 'send_message',
          sessionId: 'ses-cap-199',
          connectionId: 'cli-1',
          data: {},
        })
      );
      await flushAsync();
      expect(allSent(webWs)).toEqual([]);

      await restored.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      await command;

      expect(allSent(cliWs).some(message => message.type === 'command')).toBe(true);
      expect(allSent(webWs).some(message => message.error)).toBe(false);
    });

    it('fails an unknown session immediately when nothing was trimmed', async () => {
      const { doInstance, mockCtx } = setup();
      addCliSocket(mockCtx, 'cli-1', [makeSession('s1')]);
      const webWs = addWebSocket(mockCtx);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 'ses-unknown',
      });

      expect(allSent(webWs)).toContainEqual({
        type: 'response',
        id: 'cmd-1',
        error: 'Session owner not found',
      });
    });

    it('rejects a different owner at once while the named connection is trimmed', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      addCliSocket(mockCtx, 'cli-2', [makeSession('ses-elsewhere')]);
      const webWs = addWebSocket(mockCtx);
      capAttachment(cliWs);
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', protocolVersion: '1', sessions: oversizedSessions() })
      );
      // `ses-elsewhere` is owned by the other connection while the named one
      // reports a trim, so the wait must not mask a real ownership change.
      const restored = new UserConnectionDO(mockCtx.build() as never, {} as Env);
      webWs.send.mockClear();

      const command = restored.webSocketMessage(
        webWs as never,
        JSON.stringify({
          type: 'command',
          id: 'cmd-1',
          command: 'send_message',
          sessionId: 'ses-elsewhere',
          connectionId: 'cli-1',
          data: {},
        })
      );
      await flushAsync();
      await command;

      expect(allSent(webWs)).toContainEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
      expect(allSent(cliWs).some(message => message.type === 'command')).toBe(false);
    });

    it('fails a shed session once the owner wait elapses without a heartbeat', async () => {
      vi.useFakeTimers();
      try {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1');
        const webWs = addWebSocket(mockCtx);
        capAttachment(cliWs);
        await doInstance.webSocketMessage(
          cliWs as never,
          JSON.stringify({
            type: 'heartbeat',
            protocolVersion: '1',
            sessions: oversizedSessions(),
          })
        );
        const restored = new UserConnectionDO(mockCtx.build() as never, {} as Env);
        webWs.send.mockClear();

        const command = restored.webSocketMessage(
          webWs as never,
          JSON.stringify({
            type: 'command',
            id: 'cmd-1',
            command: 'send_message',
            sessionId: 'ses-cap-199',
          })
        );
        await vi.advanceTimersByTimeAsync(12_000);
        await command;

        expect(allSent(webWs)).toContainEqual({
          type: 'response',
          id: 'cmd-1',
          error: 'Session owner not found',
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('getConnectedInstances', () => {
    it('returns one row per CLI socket that has an `instance` attachment', async () => {
      const { doInstance, mockCtx } = setup();
      // Use the hibernated-attachment pattern (no heartbeat) — the live
      // scan reads the `instance` directly from the attachment, which is
      // what the spec requires: a fresh value with no in-memory map.
      addCliSocket(mockCtx, 'cli-A', [], {
        name: 'laptop-A',
        projectName: 'kilo',
        version: '0.1.2',
      });
      addCliSocket(mockCtx, 'cli-B', [], {
        name: 'laptop-B',
        projectName: 'kilo',
      });
      addWebSocket(mockCtx);

      const { instances } = doInstance.getConnectedInstances();
      expect(instances).toHaveLength(2);
      expect(instances).toEqual(
        expect.arrayContaining([
          {
            connectionId: 'cli-A',
            name: 'laptop-A',
            projectName: 'kilo',
            version: '0.1.2',
          },
          { connectionId: 'cli-B', name: 'laptop-B', projectName: 'kilo' },
        ])
      );
    });

    it('omits the `version` key when the CLI did not report one', async () => {
      const { doInstance, mockCtx } = setup();
      addCliSocket(mockCtx, 'cli-1', [], {
        name: 'laptop-1',
        projectName: 'kilo',
      });

      const { instances } = doInstance.getConnectedInstances();
      expect(instances).toEqual([{ connectionId: 'cli-1', name: 'laptop-1', projectName: 'kilo' }]);
      expect(instances[0]).not.toHaveProperty('version');
    });

    it('excludes legacy CLIs that never reported an `instance`', async () => {
      const { doInstance, mockCtx } = setup();
      // Legacy CLI: pre-spawner heartbeat has no `instance`.
      const cliWs = addCliSocket(mockCtx, 'legacy-1');
      sendHeartbeat(doInstance, cliWs, []);

      const { instances } = doInstance.getConnectedInstances();
      expect(instances).toEqual([]);
    });

    it('excludes web sockets', async () => {
      const { doInstance, mockCtx } = setup();
      addWebSocket(mockCtx);
      const webWithInstance = createMockWs(['web'], {
        role: 'web',
        connectionId: 'web-1',
        subscribedSessions: [],
      } as never);
      mockCtx.addSocket(webWithInstance);

      const { instances } = doInstance.getConnectedInstances();
      expect(instances).toEqual([]);
    });

    it('reads `instance` directly from the live socket (no in-memory map)', async () => {
      const { doInstance, mockCtx } = setup();
      // Simulate a hibernated attach: socket exists, attachment has `instance`
      // set, but no heartbeat has been processed through the in-memory state.
      addCliSocket(mockCtx, 'cli-h', [], {
        name: 'laptop-h',
        projectName: 'kilo',
        version: '1.0.0',
      });

      const { instances } = doInstance.getConnectedInstances();
      expect(instances).toEqual([
        {
          connectionId: 'cli-h',
          name: 'laptop-h',
          projectName: 'kilo',
          version: '1.0.0',
        },
      ]);
    });

    it('projects metadata and every capability from a live hibernated attachment', async () => {
      const { doInstance, mockCtx } = setup();
      const instance: Instance = {
        name: 'laptop-cap',
        projectName: 'kilo',
        version: '1.0.0',
        kind: 'cli',
        startedAt: '2026-08-28T12:34:56.789Z',
        gitBranch: '',
      };
      const capabilities = { attachments: true, sessionClone: true, sessionCloneAtMessage: true };
      const cliWs = createMockWs(['cli'], {
        role: 'cli',
        connectionId: 'cli-cap',
        sessions: [],
        instance,
        capabilities,
      });
      mockCtx.addSocket(cliWs);

      expect(doInstance.getConnectedInstances()).toEqual({
        instances: [{ connectionId: 'cli-cap', ...instance, capabilities }],
      });
      cliWs.readyState = WebSocket.CLOSED;
      expect(doInstance.getConnectedInstances()).toEqual({ instances: [] });
    });

    it('omits capabilities when the CLI attachment has none (legacy CLI)', async () => {
      const { doInstance, mockCtx } = setup();
      addCliSocket(mockCtx, 'cli-legacy-cap', [], {
        name: 'laptop-legacy',
        projectName: 'kilo',
      });

      const { instances } = doInstance.getConnectedInstances();
      expect(instances).toEqual([
        {
          connectionId: 'cli-legacy-cap',
          name: 'laptop-legacy',
          projectName: 'kilo',
        },
      ]);
      expect(instances[0]).not.toHaveProperty('capabilities');
    });

    it('refreshes instance metadata and preserves it across hibernation', async () => {
      const { doInstance, ctx, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const instance: Instance = {
        name: 'laptop-1',
        projectName: 'kilo',
        version: '0.1.0',
        kind: 'remote',
        startedAt: '2026-08-28T12:34:56.789Z',
        gitBranch: 'first-branch',
      };
      const capabilities = { attachments: true, sessionClone: true };
      sendHeartbeat(doInstance, cliWs, [], { protocolVersion: '1', instance, capabilities });
      const refreshed = { ...instance, gitBranch: 'current-branch' };
      sendHeartbeat(doInstance, cliWs, [], {
        protocolVersion: '1',
        instance: refreshed,
        capabilities,
      });

      expect(cliWs.deserializeAttachment()).toMatchObject({ instance: refreshed, capabilities });
      for (const relay of [doInstance, new UserConnectionDO(ctx as never, {} as never)]) {
        expect(relay.getConnectedInstances()).toEqual({
          instances: [{ connectionId: 'cli-1', ...refreshed, capabilities }],
        });
      }
    });

    it('accepts a 40-character instance branch and keeps it in the attachment and the instance list', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const gitBranch = 'feature/'.padEnd(40, 'b');
      sendHeartbeat(doInstance, cliWs, [], {
        instance: { name: 'laptop-1', projectName: 'kilo', gitBranch },
      });
      await flushAsync();

      expect(allSent(cliWs)).toContainEqual({ type: 'heartbeat_ack' });
      expect(cliWs.deserializeAttachment()).toMatchObject({ instance: { gitBranch } });
      expect(doInstance.getConnectedInstances().instances).toEqual([
        { connectionId: 'cli-1', name: 'laptop-1', projectName: 'kilo', gitBranch },
      ]);
    });

    it('drops `instance` from the attachment on a subsequent heartbeat that omits it', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [], {
        instance: { name: 'laptop-1', projectName: 'kilo' },
      });
      sendHeartbeat(doInstance, cliWs, []);

      const att = cliWs.deserializeAttachment() as { instance?: unknown };
      expect(att.instance).toBeUndefined();
    });
  });

  describe('same-host connections', () => {
    it('keeps two same-folder clients connected when they advertise the same session', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj', version: '1.2.3' };
      const sessions = [makeSession('shared', 'idle')];

      for (let cycle = 0; cycle < 3; cycle++) {
        sendHeartbeat(doInstance, first, sessions, { instance });
        sendHeartbeat(doInstance, second, sessions, { instance });

        expect(first.close).not.toHaveBeenCalled();
        expect(second.close).not.toHaveBeenCalled();
        expect(doInstance.getConnectedInstances().instances).toEqual([
          { connectionId: 'conn-1', ...instance },
          { connectionId: 'conn-2', ...instance },
        ]);
      }
    });

    it('keeps two idle same-folder clients visible immediately', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj', version: '1.2.3' };

      sendHeartbeat(doInstance, first, [], { instance });
      sendHeartbeat(doInstance, second, [], { instance });

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
      expect(doInstance.getConnectedInstances().instances).toEqual([
        { connectionId: 'conn-1', ...instance },
        { connectionId: 'conn-2', ...instance },
      ]);
    });

    it('keeps concurrent same-host connections with distinct sessions open across repeated heartbeats', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj' };

      sendHeartbeat(doInstance, first, [makeSession('s1')], { instance });
      sendHeartbeat(doInstance, second, [makeSession('s2')], { instance });
      sendHeartbeat(doInstance, first, [makeSession('s1')], { instance });
      sendHeartbeat(doInstance, second, [makeSession('s2')], { instance });

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
      expect(doInstance.getConnectedInstances().instances).toEqual([
        { connectionId: 'conn-1', ...instance },
        { connectionId: 'conn-2', ...instance },
      ]);
      expect(doInstance.getActiveSessions()).toEqual([
        expect.objectContaining({ id: 's1', connectionId: 'conn-1' }),
        expect.objectContaining({ id: 's2', connectionId: 'conn-2' }),
      ]);
    });

    it('keeps concurrent idle and active connections with the same instance identity open', async () => {
      const { doInstance, mockCtx } = setup();
      const idle = addCliSocket(mockCtx, 'conn-idle');
      const active = addCliSocket(mockCtx, 'conn-active');
      const otherIdle = addCliSocket(mockCtx, 'conn-other-idle');
      const instance = { name: 'host-a', projectName: 'proj' };

      sendHeartbeat(doInstance, idle, [], { instance });
      sendHeartbeat(doInstance, active, [makeSession('s1')], { instance });
      sendHeartbeat(doInstance, otherIdle, [], { instance });
      sendHeartbeat(doInstance, idle, [], { instance });
      sendHeartbeat(doInstance, active, [makeSession('s1')], { instance });
      sendHeartbeat(doInstance, otherIdle, [], { instance });

      expect(idle.close).not.toHaveBeenCalled();
      expect(active.close).not.toHaveBeenCalled();
      expect(otherIdle.close).not.toHaveBeenCalled();
      expect(doInstance.getConnectedInstances().instances).toHaveLength(3);
    });

    it('keeps a same-host connection open when only some sessions transfer', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj' };

      sendHeartbeat(doInstance, first, [makeSession('s1'), makeSession('s2')], { instance });
      sendHeartbeat(doInstance, second, [makeSession('s2')], { instance });

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
      expect(doInstance.getActiveSessions()).toEqual([
        expect.objectContaining({ id: 's1', connectionId: 'conn-1' }),
        expect.objectContaining({ id: 's2', connectionId: 'conn-2' }),
      ]);
    });

    it('does not mark a closing connection as replaced when it retains another session', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj' };

      sendHeartbeat(doInstance, first, [makeSession('s1'), makeSession('s2')], { instance });
      first.readyState = WebSocket.CLOSING;
      sendHeartbeat(doInstance, second, [makeSession('s2')], { instance });

      expect(first.close).not.toHaveBeenCalled();
      expect(first.deserializeAttachment()).not.toHaveProperty('replaced');
      expect(doInstance.getActiveSessions()).toEqual([
        expect.objectContaining({ id: 's1', connectionId: 'conn-1' }),
        expect.objectContaining({ id: 's2', connectionId: 'conn-2' }),
      ]);
    });

    it('removes an expired same-host connection while keeping fresh concurrent connections open', async () => {
      const { doInstance, mockCtx } = setup();
      const stale = addCliSocket(mockCtx, 'conn-stale');
      const fresh = addCliSocket(mockCtx, 'conn-fresh');
      const replacement = addCliSocket(mockCtx, 'conn-replacement');
      const instance = { name: 'host-a', projectName: 'proj' };
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, stale, [], { instance });
      clock.mockReturnValue(now + 14_000);
      sendHeartbeat(doInstance, fresh, [makeSession('s2')], { instance });
      clock.mockReturnValue(now + 15_000);
      sendHeartbeat(doInstance, replacement, [], { instance });
      sendHeartbeat(doInstance, fresh, [makeSession('s2')], { instance });

      expect(stale.close).not.toHaveBeenCalled();
      expect(fresh.close).not.toHaveBeenCalled();
      expect(replacement.close).not.toHaveBeenCalled();
      expect(doInstance.getConnectedInstances().instances).toHaveLength(3);

      clock.mockReturnValue(now + 30_000);
      expect(doInstance.getConnectedInstances().instances).toEqual([
        { connectionId: 'conn-fresh', ...instance },
        { connectionId: 'conn-replacement', ...instance },
      ]);
      await doInstance.alarm();

      expect(stale.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
      expect(fresh.close).not.toHaveBeenCalled();
      expect(replacement.close).not.toHaveBeenCalled();
    });

    it('removes a stale idle connection from the instance list when its heartbeat expires', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj' };
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, first, [], { instance });
      sendHeartbeat(doInstance, second, [], { instance });

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
      expect(doInstance.getConnectedInstances().instances).toEqual([
        { connectionId: 'conn-1', ...instance },
        { connectionId: 'conn-2', ...instance },
      ]);

      clock.mockReturnValue(now + 29_000);
      sendHeartbeat(doInstance, second, [], { instance });
      clock.mockReturnValue(now + 30_000);
      expect(doInstance.getConnectedInstances().instances).toEqual([
        { connectionId: 'conn-2', ...instance },
      ]);
      await doInstance.alarm();

      expect(first.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
      expect(second.close).not.toHaveBeenCalled();
    });

    it('preserves both same-folder instances across hibernation', async () => {
      const { doInstance, ctx, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj' };

      sendHeartbeat(doInstance, first, [], { instance });
      sendHeartbeat(doInstance, second, [], { instance });

      const restored = new UserConnectionDO(ctx as never, {} as never);
      expect(restored.getConnectedInstances().instances).toEqual([
        { connectionId: 'conn-1', ...instance },
        { connectionId: 'conn-2', ...instance },
      ]);
      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
    });

    it('expires a stale connection after hibernation without resetting its heartbeat age', async () => {
      const { doInstance, ctx, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');
      const instance = { name: 'host-a', projectName: 'proj' };
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, first, [], { instance });
      sendHeartbeat(doInstance, second, [], { instance });
      clock.mockReturnValue(now + 29_000);
      sendHeartbeat(doInstance, second, [], { instance });
      clock.mockReturnValue(now + 30_000);

      const restored = new UserConnectionDO(ctx as never, {} as never);
      await restored.alarm();

      expect(first.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
      expect(second.close).not.toHaveBeenCalled();
    });

    it('preserves the first observed heartbeat time for legacy sockets across repeated hibernation', async () => {
      const { doInstance, ctx, mockCtx } = setup();
      const stale = addCliSocket(mockCtx, 'conn-stale');
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

      doInstance.getActiveSessions();
      clock.mockReturnValue(now + 29_000);
      const firstRestore = new UserConnectionDO(ctx as never, {} as never);
      firstRestore.getActiveSessions();
      clock.mockReturnValue(now + 30_000);
      const secondRestore = new UserConnectionDO(ctx as never, {} as never);
      await secondRestore.alarm();

      expect(stale.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
    });

    it('preserves the initial connection time when a CLI never sends a heartbeat', async () => {
      const { doInstance, ctx } = setup();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const silent = connectCliSocket(doInstance, 'conn-silent');

      clock.mockReturnValue(now + 30_000);
      const restored = new UserConnectionDO(ctx as never, {} as never);
      await restored.alarm();

      expect(silent.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
    });

    it('keeps both sockets open when the projectName differs', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');

      sendHeartbeat(doInstance, first, [], {
        instance: { name: 'host-a', projectName: 'proj-1' },
      });
      sendHeartbeat(doInstance, second, [], {
        instance: { name: 'host-a', projectName: 'proj-2' },
      });

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
    });

    it('keeps both sockets open when the name differs', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const second = addCliSocket(mockCtx, 'conn-2');

      sendHeartbeat(doInstance, first, [], {
        instance: { name: 'host-a', projectName: 'proj' },
      });
      sendHeartbeat(doInstance, second, [], {
        instance: { name: 'host-b', projectName: 'proj' },
      });

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
    });

    it('preserves both clients when shared-session ownership changes during a pending command', async () => {
      const { doInstance, mockCtx } = setup();
      const first = addCliSocket(mockCtx, 'conn-1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const instance = { name: 'host-a', projectName: 'proj' };

      sendHeartbeat(doInstance, first, [makeSession('s1')], { instance });
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
        connectionId: 'conn-1',
      });
      const correlationId = getCorrelationId(first);
      webWs.send.mockClear();
      const second = addCliSocket(mockCtx, 'conn-2');
      sendHeartbeat(doInstance, second, [makeSession('s1')], { instance });
      await flushAsync();

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).not.toHaveBeenCalled();
      expect(allSent(webWs).find(message => message.id === 'cmd-1')).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });

      const durable = mockCtx.storage.store.get(`pendingCommand/${correlationId}`) as {
        state: string;
        error?: unknown;
      };
      expect(durable.state).toBe('done');
      expect(durable.error).toEqual({
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      });
    });
  });

  describe('WS attachment size', () => {
    // These are JSON fixture guards, not proof of native attachment capacity.
    // The Workers regression calibrates the actual production heartbeat write.
    const LEGACY_JSON_BUDGET = 2048;
    // 416 bounded UTF-16 units (64 name, 64 project name, 32 version, 256
    // branch) can each need six JSON bytes, plus 30 bytes for kind/timestamp
    // and 81 bytes of framing: 2607 measured, below 2700.
    const INSTANCE_HEADROOM = 2700;

    it('keeps maximally escaped instance metadata within its JSON bound', () => {
      const instance: Instance = {
        name: '\u0000'.repeat(64),
        projectName: '\u0000'.repeat(64),
        version: '\u0000'.repeat(32),
        kind: 'remote',
        startedAt: '2026-08-28T12:34:56.789Z',
        gitBranch: '\u0000'.repeat(MAX_GIT_BRANCH_LENGTH),
      };
      expect(new TextEncoder().encode(JSON.stringify(instance)).byteLength).toBeLessThan(
        INSTANCE_HEADROOM
      );
    });

    it('keeps the full representative legacy attachment below 2 KiB of JSON', async () => {
      const legacyInstance = {
        name: 'x'.repeat(64),
        projectName: 'x'.repeat(64),
        version: 'x'.repeat(32),
      };
      // Preserve four representative sessions, not a production capacity limit.
      const sessions = Array.from({ length: 4 }, (_, i) => ({
        id: `ses_${String(i).padStart(26, '0')}`,
        status: 'busy',
        title: 'T'.repeat(120),
        gitUrl: 'https://github.com/org/' + 'x'.repeat(60) + '.git',
        gitBranch: 'b'.repeat(40),
      }));

      const attachment = {
        role: 'cli' as const,
        connectionId: 'cli-1',
        sessions,
        heartbeatAt: 1_788_000_000_000,
        protocolVersion: '255.255.65535',
        capabilities: { attachments: true, sessionClone: true },
        kiloUserId: 'usr_' + 'x'.repeat(28),
        instance: legacyInstance,
      };

      const serialized = new TextEncoder().encode(JSON.stringify(attachment)).byteLength;
      expect(serialized).toBeLessThan(LEGACY_JSON_BUDGET);
    });
  });

  describe('owner-unique active sessions', () => {
    it('emits owner-unique rows: ownership transfer with both CLIs live yields exactly one row under the new owner', async () => {
      const { doInstance, ctx, mockCtx } = setup();
      const oldOwner = addCliSocket(mockCtx, 'cli-old');
      const newOwner = addCliSocket(mockCtx, 'cli-new');

      sendHeartbeat(doInstance, oldOwner, [makeSession('ses_transfer', 'busy', 'Transfer me')]);

      // cli-new also claims the same session id while cli-old is still connected.
      // The DO routes the session to the new owner (sessionOwners.get === 'cli-new').
      sendHeartbeat(doInstance, newOwner, [makeSession('ses_transfer', 'busy', 'Transfer me')]);

      expect(ctx.getWebSockets('cli').map(ws => ws.deserializeAttachment())).toEqual([
        expect.objectContaining({ role: 'cli', connectionId: 'cli-old' }),
        expect.objectContaining({ role: 'cli', connectionId: 'cli-new' }),
      ]);

      const result = doInstance.getActiveSessions();

      expect(result).toEqual([
        {
          id: 'ses_transfer',
          status: 'busy',
          title: 'Transfer me',
          connectionId: 'cli-new',
        },
      ]);
    });
  });

  describe('edge cases', () => {
    it('ignores non-JSON messages', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      void doInstance.webSocketMessage(cliWs as never, 'not-json');
    });

    it('logs invalid CLI JSON metadata without raw payload content', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const malformed = '{"secret":"raw-secret-must-not-be-logged"';

      void doInstance.webSocketMessage(cliWs as never, malformed);

      expect(warn).toHaveBeenCalledWith('Failed to parse WebSocket message as JSON', {
        role: 'cli',
        connectionId: 'cli-1',
        byteCount: new TextEncoder().encode(malformed).byteLength,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('raw-secret-must-not-be-logged');
    });

    it('ignores messages from socket with no attachment', async () => {
      const { doInstance, mockCtx } = setup();
      const ws = createMockWs(['cli'], null);
      mockCtx.addSocket(ws);

      void doInstance.webSocketMessage(
        ws as never,
        JSON.stringify({ type: 'heartbeat', sessions: [] })
      );
    });

    it('ignores messages that fail Zod validation', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, []); // trigger ensureState

      const badMsg = JSON.stringify({ type: 'invalid_type' });
      void doInstance.webSocketMessage(cliWs as never, badMsg);

      const webWs = addWebSocket(mockCtx, 'web-1');
      void doInstance.webSocketMessage(webWs as never, badMsg);
    });

    it('logs malformed CLI message metadata without raw payload content', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const secret = 'raw-secret-must-not-be-logged';
      const malformed = JSON.stringify({
        type: 'response',
        id: 123,
        result: { secret },
      });

      void doInstance.webSocketMessage(cliWs as never, malformed);

      expect(warn).toHaveBeenCalledWith('CLI message parse failed', {
        role: 'cli',
        connectionId: 'cli-1',
        byteCount: new TextEncoder().encode(malformed).byteLength,
        issues: [{ path: ['id'], code: 'invalid_type' }],
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    });

    it('acknowledges and relays a heartbeat at the session count limit', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const sessions = Array.from({ length: MAX_HEARTBEAT_SESSIONS }, (_, index) =>
        makeSession(`ses-at-limit-${index}`)
      );

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions })
      );
      await flushAsync();

      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
      const heartbeatEvent = allSent(webWs).find(message => message.event === 'sessions.heartbeat');
      const data: unknown = heartbeatEvent?.data;
      if (!isRecord(data) || !Array.isArray(data.sessions)) {
        throw new Error('sessions.heartbeat must carry a session list');
      }
      expect(data.sessions).toHaveLength(MAX_HEARTBEAT_SESSIONS);
    });

    it('keeps the rows it holds from a heartbeat over the session limit', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const sessions = Array.from({ length: MAX_HEARTBEAT_SESSIONS + 2 }, (_, index) =>
        makeSession(`ses-over-limit-${index}`)
      );
      const frame = JSON.stringify({ type: 'heartbeat', sessions });

      await doInstance.webSocketMessage(cliWs as never, frame);
      await flushAsync();

      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
      const heartbeatEvent = allSent(webWs).find(message => message.event === 'sessions.heartbeat');
      const data: unknown = heartbeatEvent?.data;
      if (!isRecord(data) || !Array.isArray(data.sessions)) {
        throw new Error('sessions.heartbeat must carry a session list');
      }
      expect(data.sessions).toHaveLength(MAX_HEARTBEAT_SESSIONS);
      expect(doInstance.getActiveSessions()).toHaveLength(MAX_HEARTBEAT_SESSIONS);
      // The attachment budget can shed further rows; the kept rows stay within
      // the live bound and the row past it is never persisted.
      const attachment = cliWs.deserializeAttachment() as { sessions: { id: string }[] };
      expect(attachment.sessions.length).toBeLessThanOrEqual(MAX_HEARTBEAT_SESSIONS);
      expect(attachment.sessions.map(session => session.id)).not.toContain(
        `ses-over-limit-${MAX_HEARTBEAT_SESSIONS + 1}`
      );
      expect(warn).toHaveBeenCalledWith(
        'Cut an oversized CLI heartbeat to the live presence bound',
        {
          connectionId: 'cli-1',
          advertisedSessions: MAX_HEARTBEAT_SESSIONS + 2,
          keptSessions: MAX_HEARTBEAT_SESSIONS,
          omittedSessions: 2,
        }
      );
    });

    it('reports an oversized heartbeat once while its shape repeats', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const sessions = Array.from({ length: MAX_HEARTBEAT_SESSIONS + 1 }, (_, index) =>
        makeSession(`ses-over-limit-${index}`)
      );
      const frame = JSON.stringify({ type: 'heartbeat', sessions });

      await doInstance.webSocketMessage(cliWs as never, frame);
      await doInstance.webSocketMessage(cliWs as never, frame);
      await flushAsync();

      expect(
        warn.mock.calls.filter(
          call => call[0] === 'Cut an oversized CLI heartbeat to the live presence bound'
        )
      ).toHaveLength(1);
    });

    it('keeps the socket past the earlier deadline when an oversized heartbeat is accepted', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const sessions = Array.from({ length: MAX_HEARTBEAT_SESSIONS + 1 }, (_, index) =>
        makeSession(`ses-over-limit-${index}`)
      );

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await flushAsync();

      // The accepted oversized frame moves the deadline 20 s past the first
      // heartbeat, before the original 30 s deadline.
      clock.mockReturnValue(now + 20_000);
      sendHeartbeat(doInstance, cliWs, sessions);
      await flushAsync();
      expect(cliWs.close).not.toHaveBeenCalled();

      // The original deadline has passed, but the accepted frame refreshed it.
      clock.mockReturnValue(now + 31_000);
      await doInstance.alarm();
      expect(cliWs.close).not.toHaveBeenCalled();

      // Once the refreshed deadline passes, the normal stale-close applies.
      clock.mockReturnValue(now + 51_000);
      await doInstance.alarm();
      expect(cliWs.close).toHaveBeenCalledWith(4408, 'heartbeat timeout');
    });

    it('refuses a heartbeat above the frame ceiling before per-row validation', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const above = Array.from({ length: MAX_HEARTBEAT_FRAME_SESSIONS + 1 }, (_, index) =>
        makeSession(`ses-above-ceiling-${index}`)
      );
      const frame = JSON.stringify({ type: 'heartbeat', sessions: above });

      await doInstance.webSocketMessage(cliWs as never, frame);
      await flushAsync();

      expect(warn).toHaveBeenCalledWith('CLI message parse failed', {
        role: 'cli',
        connectionId: 'cli-1',
        byteCount: new TextEncoder().encode(frame).byteLength,
        sessionCount: MAX_HEARTBEAT_FRAME_SESSIONS + 1,
        issues: [{ path: ['sessions'], code: 'too_big' }],
      });
      expect(allSent(cliWs)).toEqual([]);
      expect(allSent(webWs)).toEqual([]);
      expect(doInstance.getActiveSessions()).toEqual([]);
      expect(cliWs.deserializeAttachment()).toMatchObject({ sessions: [] });

      // A frame at the ceiling is still accepted and cut to the live bound.
      cliWs.send.mockClear();
      const atCeiling = Array.from({ length: MAX_HEARTBEAT_FRAME_SESSIONS }, (_, index) =>
        makeSession(`ses-at-ceiling-${index}`)
      );
      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions: atCeiling })
      );
      await flushAsync();

      expect(allSent(cliWs)).toContainEqual({ type: 'heartbeat_ack' });
      expect(doInstance.getActiveSessions()).toHaveLength(MAX_HEARTBEAT_SESSIONS);
    });

    it('logs a new cut after the heartbeat returns within the bound', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const over = Array.from({ length: MAX_HEARTBEAT_SESSIONS + 1 }, (_, index) =>
        makeSession(`ses-over-limit-${index}`)
      );
      const within = over.slice(0, MAX_HEARTBEAT_SESSIONS);
      const send = (sessions: ReturnType<typeof makeSession>[]) =>
        doInstance.webSocketMessage(
          cliWs as never,
          JSON.stringify({ type: 'heartbeat', sessions })
        );

      await send(over);
      await send(within);
      await send(over);
      await flushAsync();

      expect(
        warn.mock.calls.filter(
          call => call[0] === 'Cut an oversized CLI heartbeat to the live presence bound'
        )
      ).toHaveLength(2);
    });

    it('does not let a deleted session take a retained slot', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await doInstance.clearSession('ses-deleted');
      const sessions = [
        makeSession('ses-deleted'),
        ...Array.from({ length: MAX_HEARTBEAT_SESSIONS }, (_, index) =>
          makeSession(`ses-kept-${index}`)
        ),
      ];

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions })
      );
      await flushAsync();

      const ids = doInstance.getActiveSessions().map(session => session.id);
      expect(ids).toHaveLength(MAX_HEARTBEAT_SESSIONS);
      expect(ids).not.toContain('ses-deleted');
      expect(ids).toContain(`ses-kept-${MAX_HEARTBEAT_SESSIONS - 1}`);
    });

    it('does not complete a pending exit_cli when the cap cuts a still-advertised owned session', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const others = Array.from({ length: MAX_HEARTBEAT_SESSIONS - 1 }, (_, index) =>
        makeSession(`ses-other-${index}`)
      );

      sendHeartbeat(doInstance, cliWs, [makeSession('ses-target'), ...others]);
      await flushAsync();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-exit',
        command: 'exit_cli',
        sessionId: 'ses-target',
        connectionId: 'cli-1',
        data: { protocolVersion: 1 },
      });
      const forwarded = allSent(cliWs).find(message => message.type === 'command');
      if (!forwarded) throw new Error('exit_cli must reach the CLI');
      const pending = Reflect.get(doInstance, 'pendingCommands') as Map<string, unknown>;
      expect(pending.has(forwarded.id as string)).toBe(true);
      webWs.send.mockClear();

      // The next heartbeat keeps the other rows plus a new one; the still
      // advertised target row is cut by the retained-row bound.
      sendHeartbeat(doInstance, cliWs, [
        ...others,
        makeSession('ses-new'),
        makeSession('ses-target'),
      ]);
      await flushAsync();

      expect(
        allSent(webWs).filter(message => message.type === 'response' && message.id === 'cmd-exit')
      ).toEqual([]);
      expect(pending.has(forwarded.id as string)).toBe(true);
    });

    it('keeps a needs-input session beyond the session limit', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const sessions = Array.from({ length: MAX_HEARTBEAT_SESSIONS + 1 }, (_, index) =>
        makeSession(
          `ses-over-limit-${index}`,
          index === MAX_HEARTBEAT_SESSIONS ? 'permission' : 'busy'
        )
      );

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions })
      );
      await flushAsync();

      const ids = doInstance.getActiveSessions().map(session => session.id);
      expect(ids).toContain(`ses-over-limit-${MAX_HEARTBEAT_SESSIONS}`);
      // The row that lost its place is the one after the first count's worth.
      expect(ids).not.toContain(`ses-over-limit-${MAX_HEARTBEAT_SESSIONS - 1}`);
    });

    it('shortens an over-limit title and relays the shortened value', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      const webWs = addWebSocket(mockCtx, 'web-1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const sessions = [
        makeSession('ses_title_too_long', 'busy', 't'.repeat(MAX_HEARTBEAT_TITLE_LENGTH + 1)),
      ];

      await doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'heartbeat', sessions })
      );
      await flushAsync();

      expect(warn).not.toHaveBeenCalledWith('CLI message parse failed', expect.anything());
      expect(allSent(cliWs)).toEqual([{ type: 'heartbeat_ack' }]);
      const active = doInstance.getActiveSessions();
      expect(active).toHaveLength(1);
      expect(active[0]?.title).toHaveLength(MAX_HEARTBEAT_TITLE_LENGTH);
      const heartbeatEvent = allSent(webWs).find(message => message.event === 'sessions.heartbeat');
      expect(JSON.stringify(heartbeatEvent)).toContain('t'.repeat(MAX_HEARTBEAT_TITLE_LENGTH));
      expect(JSON.stringify(heartbeatEvent)).not.toContain(
        't'.repeat(MAX_HEARTBEAT_TITLE_LENGTH + 1)
      );
      expect(ctx.storage.store.size).toBeGreaterThan(0);
    });

    it('webSocketError triggers webSocketClose', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await doInstance.webSocketError(cliWs as never);

      const msgs = allSent(webWs);
      expect(msgs.some((m: Record<string, unknown>) => m.event === 'cli.disconnected')).toBe(true);
      expect(cliWs.close).toHaveBeenCalledWith(1011, 'Connection error');
    });

    it('answers a peer close with its own code', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);

      await doInstance.webSocketClose(webWs as never, 4401, 'signed out', true);

      expect(webWs.close).toHaveBeenCalledWith(4401, 'signed out');
    });

    it('replaces a close code a frame cannot carry with 1000', async () => {
      const { doInstance, mockCtx } = setup();
      const webWs = addWebSocket(mockCtx);

      await doInstance.webSocketClose(webWs as never, 1005, '', false);

      expect(webWs.close).toHaveBeenCalledWith(1000, '');
    });

    it('CLI response for unknown correlation ID is a no-op', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, []);

      await sendCliResponse(doInstance, cliWs, { id: 'nonexistent', result: 'ok' });
    });
  });

  describe('session-ready delayed push', () => {
    function setupWithIngestDO() {
      const mockCtx = createMockCtx();
      const ctx = mockCtx.build();
      const claimSessionReadyPush = vi.fn(async () => {});
      sessionIngestMocks.getSessionIngestDO.mockReturnValue({
        claimSessionReadyPush,
        resetAttentionStatusOnCliDisconnect: sessionIngestMocks.resetAttentionStatusOnCliDisconnect,
      });
      const doInstance = new UserConnectionDO(ctx as never, {} as never);
      return { doInstance, mockCtx, ctx, claimSessionReadyPush };
    }

    function addCliSocketForUser(
      mockCtx: ReturnType<typeof createMockCtx>,
      connectionId: string,
      kiloUserId: string
    ): MockWS {
      const attachment = {
        role: 'cli' as const,
        connectionId,
        sessions: [],
        kiloUserId,
      };
      const ws = createMockWs(['cli'], attachment);
      mockCtx.addSocket(ws);
      return ws;
    }

    it('writes a pending readyPush entry on first sight and does not claim immediately', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      sendHeartbeat(doInstance, cliWs, [makeSession('ses_main')]);
      await flushAsync();

      expect(claimSessionReadyPush).not.toHaveBeenCalled();
      const entry = ctx.storage.store.get('readyPush:ses_main') as {
        kiloUserId: string;
        title: string;
        fireAt: number;
        attempts: number;
      };
      expect(entry).toMatchObject({
        kiloUserId: 'usr_1',
        title: 'Test',
        fireAt: now + 5_000,
        attempts: 0,
      });

      sendHeartbeat(doInstance, cliWs, [makeSession('ses_main')]);
      await flushAsync();
      expect(ctx.storage.put).toHaveBeenCalledTimes(1);
    });

    it('reconnect first-sight does not reset a pending readyPush fireAt or attempts', async () => {
      const { doInstance, mockCtx, ctx } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_reconnect')]);
      await flushAsync();

      const originalFireAt = now + 5_000;
      await ctx.storage.put('readyPush:ses_reconnect', {
        kiloUserId: 'usr_1',
        title: 'Test',
        fireAt: originalFireAt,
        attempts: 2,
      });
      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };
      internal.readyPushFireAt.set('ses_reconnect', originalFireAt);

      // Disconnect clears sessionOwners; reconnect is a new "first sight".
      await disconnectCli(doInstance, cliWs);
      expect(internal.readyPushFireAt.get('ses_reconnect')).toBe(originalFireAt);

      const later = now + 2_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      ctx.storage.put.mockClear();

      const cliWs2 = addCliSocketForUser(mockCtx, 'cli-2', 'usr_1');
      sendHeartbeat(doInstance, cliWs2, [makeSession('ses_reconnect')]);
      await flushAsync();

      const entry = ctx.storage.store.get('readyPush:ses_reconnect') as {
        fireAt: number;
        attempts: number;
      };
      expect(entry.fireAt).toBe(originalFireAt);
      expect(entry.attempts).toBe(2);
      expect(ctx.storage.put).not.toHaveBeenCalled();
    });

    it('never schedules for subagent sessions', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');

      sendHeartbeat(doInstance, cliWs, [
        makeSession('ses_main'),
        makeSession('ses_sub', 'busy', 'Sub', 'ses_main'),
      ]);
      await flushAsync();

      expect(ctx.storage.store.has('readyPush:ses_main')).toBe(true);
      expect(ctx.storage.store.has('readyPush:ses_sub')).toBe(false);
      expect(claimSessionReadyPush).not.toHaveBeenCalled();
    });

    it('does not schedule on sockets without a kiloUserId (legacy attachment)', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const cliWs = addCliSocket(mockCtx, 'cli-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('ses_main')]);
      await flushAsync();

      expect(ctx.storage.store.size).toBe(0);
      expect(claimSessionReadyPush).not.toHaveBeenCalled();
    });

    it('arms the alarm for a readyPush even with no heartbeat candidates', async () => {
      const { doInstance, mockCtx, ctx } = setupWithIngestDO();
      const fireAt = Date.now() + 5_000;
      await ctx.storage.put('readyPush:ses_orphan', {
        kiloUserId: 'usr_1',
        title: 'Orphan',
        fireAt,
        attempts: 0,
      });

      ctx.storage.setAlarm.mockClear();
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_arm')]);
      await flushAsync();
      await disconnectCli(doInstance, cliWs);
      ctx.storage.setAlarm.mockClear();

      await doInstance.alarm();
      expect(ctx.storage.setAlarm).toHaveBeenCalled();
      const armedAt = ctx.storage.setAlarm.mock.calls.at(-1)?.[0] as number;
      expect(armedAt).toBe(now + 5_000);
    });

    it('arms immediately for overdue readyPush entries (never filtered by fireAt > now)', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      await ctx.storage.put('readyPush:ses_overdue', {
        kiloUserId: 'usr_1',
        title: 'Old',
        fireAt: now - 1_000,
        attempts: 0,
      });
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_overdue', 'idle', 'Old')]);
      await flushAsync();
      await ctx.storage.put('readyPush:ses_overdue', {
        kiloUserId: 'usr_1',
        title: 'Old',
        fireAt: now - 1_000,
        attempts: 0,
      });
      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };
      internal.readyPushFireAt.set('ses_overdue', now - 1_000);

      ctx.storage.setAlarm.mockClear();
      claimSessionReadyPush.mockClear();
      await doInstance.alarm();

      expect(claimSessionReadyPush).toHaveBeenCalled();
      // After fire, entry deleted; remaining schedule may or may not arm
    });

    it('one-shot mirror rebuild sets flag only after successful refresh', async () => {
      const { doInstance, mockCtx, ctx } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      await ctx.storage.put('readyPush:ses_rebuild', {
        kiloUserId: 'usr_1',
        title: 'Rebuild',
        fireAt: now + 2_000,
        attempts: 0,
      });

      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
        readyPushRebuilt: boolean;
        scheduleNextAlarm: (now: number) => void;
      };
      expect(internal.readyPushFireAt.size).toBe(0);
      expect(internal.readyPushRebuilt).toBe(false);

      const cliWs = addCliSocket(mockCtx, 'cli-legacy');
      sendHeartbeat(doInstance, cliWs, []);
      await flushAsync();

      expect(internal.readyPushRebuilt).toBe(true);
      expect(internal.readyPushFireAt.get('ses_rebuild')).toBe(now + 2_000);
      expect(ctx.storage.setAlarm).toHaveBeenCalled();

      internal.readyPushFireAt.clear();
      internal.readyPushRebuilt = false;
      ctx.storage.list.mockRejectedValueOnce(new Error('kv down'));
      sendHeartbeat(doInstance, cliWs, []);
      await flushAsync();
      expect(internal.readyPushRebuilt).toBe(false);
    });

    it('alarm passes changed heartbeat title when connectionSessions diverged, else undefined', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };

      sendHeartbeat(doInstance, cliWs, [
        makeSession('ses_t', 'idle', 'Stored'),
        makeSession('ses_same', 'idle', 'Same'),
      ]);
      await flushAsync();

      sendHeartbeat(doInstance, cliWs, [
        makeSession('ses_t', 'idle', 'Generated'),
        makeSession('ses_same', 'idle', 'Same'),
      ]);
      await ctx.storage.put('readyPush:ses_t', {
        kiloUserId: 'usr_1',
        title: 'Stored',
        fireAt: now - 1,
        attempts: 0,
      });
      await ctx.storage.put('readyPush:ses_same', {
        kiloUserId: 'usr_1',
        title: 'Same',
        fireAt: now - 1,
        attempts: 0,
      });
      internal.readyPushFireAt.set('ses_t', now - 1);
      internal.readyPushFireAt.set('ses_same', now - 1);

      claimSessionReadyPush.mockClear();
      await doInstance.alarm();
      expect(claimSessionReadyPush).toHaveBeenCalledWith('usr_1', 'ses_t', 'Generated');
      expect(claimSessionReadyPush).toHaveBeenCalledWith('usr_1', 'ses_same', undefined);
    });

    it('claim-then-delete: RPC rejection keeps the entry; drops after 3 attempts', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const leakyMessage = 'DO down for ses_retry user usr_1 token sk-live-SECRETVALUE';
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_retry')]);
      await flushAsync();

      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };
      internal.readyPushFireAt.set('ses_retry', now - 1);
      await ctx.storage.put('readyPush:ses_retry', {
        kiloUserId: 'usr_1',
        title: 'Test',
        fireAt: now - 1,
        attempts: 0,
      });

      claimSessionReadyPush.mockRejectedValueOnce(new Error(leakyMessage));
      await doInstance.alarm();
      const after1 = ctx.storage.store.get('readyPush:ses_retry') as {
        attempts: number;
        fireAt: number;
      };
      expect(after1.attempts).toBe(1);
      // Retry must back off so attempts span real time (not fireAt already ≤ now).
      expect(after1.fireAt).toBe(now + 5_000);
      expect(internal.readyPushFireAt.get('ses_retry')).toBe(now + 5_000);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5_000);
      claimSessionReadyPush.mockRejectedValueOnce(new Error(leakyMessage));
      await doInstance.alarm();
      const after2 = ctx.storage.store.get('readyPush:ses_retry') as {
        attempts: number;
        fireAt: number;
      };
      expect(after2.attempts).toBe(2);
      expect(after2.fireAt).toBe(now + 10_000);

      vi.spyOn(Date, 'now').mockReturnValue(now + 10_000);
      claimSessionReadyPush.mockRejectedValueOnce(new TypeError(leakyMessage));
      await doInstance.alarm();
      expect(ctx.storage.store.has('readyPush:ses_retry')).toBe(false);
      expect(internal.readyPushFireAt.has('ses_retry')).toBe(false);

      expect(error).toHaveBeenCalledWith('Session-ready push claim failed; will retry', {
        attempts: 1,
        fireAt: now + 5_000,
        errorClass: 'Error',
      });
      expect(error).toHaveBeenCalledWith('Session-ready push claim failed; will retry', {
        attempts: 2,
        fireAt: now + 10_000,
        errorClass: 'Error',
      });
      expect(error).toHaveBeenCalledWith('Dropping session-ready push after max attempts', {
        attempts: 3,
        errorClass: 'TypeError',
      });
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/ses_retry|usr_1|SECRETVALUE/);
    });

    it('claim rejection re-arms at now+backoff, not now', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_backoff')]);
      await flushAsync();

      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };
      internal.readyPushFireAt.set('ses_backoff', now - 1);
      await ctx.storage.put('readyPush:ses_backoff', {
        kiloUserId: 'usr_1',
        title: 'Test',
        fireAt: now - 1,
        attempts: 0,
      });

      claimSessionReadyPush.mockRejectedValueOnce(new Error('transport blip'));
      await doInstance.alarm();

      const entry = ctx.storage.store.get('readyPush:ses_backoff') as {
        attempts: number;
        fireAt: number;
      };
      expect(entry.attempts).toBe(1);
      expect(entry.fireAt).toBe(now + 5_000);
      expect(internal.readyPushFireAt.get('ses_backoff')).toBe(now + 5_000);

      // Same instant must not exhaust further attempts.
      claimSessionReadyPush.mockClear();
      claimSessionReadyPush.mockRejectedValue(new Error('still down'));
      await doInstance.alarm();
      expect(claimSessionReadyPush).not.toHaveBeenCalled();
      expect(
        (ctx.storage.store.get('readyPush:ses_backoff') as { attempts: number }).attempts
      ).toBe(1);
    });

    it('does not refire after a successful claim', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const cliWs = addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_ok')]);
      await flushAsync();

      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };
      internal.readyPushFireAt.set('ses_ok', now - 1);
      await ctx.storage.put('readyPush:ses_ok', {
        kiloUserId: 'usr_1',
        title: 'Test',
        fireAt: now - 1,
        attempts: 0,
      });

      await doInstance.alarm();
      expect(claimSessionReadyPush).toHaveBeenCalledTimes(1);
      expect(ctx.storage.store.has('readyPush:ses_ok')).toBe(false);

      claimSessionReadyPush.mockClear();
      await doInstance.alarm();
      expect(claimSessionReadyPush).not.toHaveBeenCalled();
    });

    it('KV is source of truth for alarm even without the mirror', async () => {
      const { doInstance, mockCtx, ctx, claimSessionReadyPush } = setupWithIngestDO();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      addCliSocketForUser(mockCtx, 'cli-1', 'usr_1');
      await ctx.storage.put('readyPush:ses_kv_only', {
        kiloUserId: 'usr_1',
        title: 'KV',
        fireAt: now - 1,
        attempts: 0,
      });
      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
      };
      internal.readyPushFireAt.clear();

      await doInstance.alarm();
      expect(claimSessionReadyPush).toHaveBeenCalledWith('usr_1', 'ses_kv_only', undefined);
      expect(ctx.storage.store.has('readyPush:ses_kv_only')).toBe(false);
    });

    it('stores the kiloUserId from the connection URL on the attachment', async () => {
      const { doInstance } = setupWithIngestDO();
      const client = createMockWs();
      const server = createMockWs();
      vi.stubGlobal(
        'WebSocketPair',
        class {
          0 = client;
          1 = server;
        }
      );
      vi.stubGlobal(
        'Response',
        class {
          constructor(_body?: BodyInit | null, _init?: ResponseInit) {}
        }
      );

      void doInstance.fetch(
        new Request('http://local/cli?connectionId=cli-1&kiloUserId=usr_1', {
          headers: { Upgrade: 'websocket' },
        })
      );

      expect(server.deserializeAttachment()).toMatchObject({
        role: 'cli',
        kiloUserId: 'usr_1',
      });
    });
  });

  describe('bounded alarm queue phases', () => {
    // The observed large-object shape: 174 CLI sockets advertising 12,180 rows.
    const SOCKETS = 174;
    const ROWS_PER_SOCKET = 70;
    const ROWS = SOCKETS * ROWS_PER_SOCKET;
    // A reconnect burst larger than one tick's batch.
    const BURST = 1_200;
    const PUSH_TICKS = Math.ceil(BURST / ALARM_READY_PUSH_BATCH_LIMIT);
    const HOLD_TICKS = Math.ceil(BURST / ALARM_ATTENTION_RESET_BATCH_LIMIT);
    const TICKS = Math.max(PUSH_TICKS, HOLD_TICKS);

    function queueListPrefixes(storage: ReturnType<typeof makeStorageFake>): string[] {
      return storage.list.mock.calls.map(
        call => ((call[0] as { prefix?: string } | undefined)?.prefix ?? '') as string
      );
    }

    it('fires one bounded batch per phase from the mirrors and drains on later ticks', async () => {
      const mockCtx = createMockCtx();
      const ctx = mockCtx.build();
      const claimSessionReadyPush = vi.fn(
        async (_kiloUserId: string, _sessionId: string, _title?: string) => {}
      );
      const resetAttentionStatusOnCliDisconnect = vi.fn(
        async (_kiloUserId: string, _sessionId: string) => {}
      );
      sessionIngestMocks.getSessionIngestDO.mockReturnValue({
        claimSessionReadyPush,
        resetAttentionStatusOnCliDisconnect,
      });
      const doInstance = new UserConnectionDO(ctx as never, {} as never);
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

      const titleBySession = new Map<string, string>();
      for (let socket = 0; socket < SOCKETS; socket++) {
        const sessions = Array.from({ length: ROWS_PER_SOCKET }, (_, row) => {
          const id = `ses_${socket}_${row}`;
          titleBySession.set(id, `Title ${socket}/${row}`);
          return makeSession(id, 'idle', `Title ${socket}/${row}`);
        });
        addCliSocket(mockCtx, `cli-${socket}`, sessions, undefined, 'usr_1');
      }
      expect(titleBySession.size).toBe(ROWS);

      // A reconnect burst: due pushes for advertised rows, and held clears whose
      // CLI is gone. The push titles differ from the stored ones, so the claim
      // must receive the title the per-tick heartbeat index holds.
      const pushSessions = [...titleBySession.keys()].slice(0, BURST);
      for (const sessionId of pushSessions) {
        await ctx.storage.put(`readyPush:${sessionId}`, {
          kiloUserId: 'usr_1',
          title: 'Stored',
          fireAt: now,
          attempts: 0,
        });
      }
      const heldSessions = Array.from({ length: BURST }, (_, index) => `ses_gone_${index}`);
      for (const sessionId of heldSessions) {
        await ctx.storage.put(`attentionReset:${sessionId}`, {
          kiloUserId: 'usr_1',
          dueAt: now,
          connectionId: 'cli-gone',
        });
      }

      const internal = doInstance as unknown as {
        readyPushFireAt: Map<string, number>;
        pendingAttentionResetAt: Map<string, number>;
      };
      const ownershipChecks = vi.spyOn(doInstance, 'hasActiveCliSession');
      const buildTitles = vi.spyOn(
        UserConnectionDO.prototype as unknown as {
          buildHeartbeatTitleIndex(): Map<string, string>;
        },
        'buildHeartbeatTitleIndex'
      );

      // Warm the object just before the queues fall due: the cold wake rebuilds
      // both mirrors from KV, and nothing is due yet.
      clock.mockReturnValue(now - 1_000);
      await doInstance.alarm();
      expect(claimSessionReadyPush).not.toHaveBeenCalled();
      expect(resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
      expect(internal.readyPushFireAt.size).toBe(BURST);
      expect(internal.pendingAttentionResetAt.size).toBe(BURST);

      const countKeys = (prefix: string) =>
        [...ctx.storage.store.keys()].filter(key => key.startsWith(prefix)).length;
      const firedPushes: string[] = [];
      const firedHolds: string[] = [];

      clock.mockReturnValue(now);
      for (let tick = 1; tick <= TICKS; tick++) {
        claimSessionReadyPush.mockClear();
        resetAttentionStatusOnCliDisconnect.mockClear();
        buildTitles.mockClear();
        ownershipChecks.mockClear();
        ctx.storage.get.mockClear();
        ctx.storage.list.mockClear();
        ctx.storage.setAlarm.mockClear();

        await doInstance.alarm();

        const pushes = claimSessionReadyPush.mock.calls.length;
        const holds = resetAttentionStatusOnCliDisconnect.mock.calls.length;
        const pushWorkLeft = tick <= PUSH_TICKS;
        expect(pushes).toBe(pushWorkLeft ? ALARM_READY_PUSH_BATCH_LIMIT : 0);
        expect(holds).toBe(tick <= HOLD_TICKS ? ALARM_ATTENTION_RESET_BATCH_LIMIT : 0);
        for (const [kiloUserId, sessionId, freshest] of claimSessionReadyPush.mock.calls) {
          expect(kiloUserId).toBe('usr_1');
          expect(freshest).toBe(titleBySession.get(sessionId));
          firedPushes.push(sessionId);
        }
        for (const [kiloUserId, sessionId] of resetAttentionStatusOnCliDisconnect.mock.calls) {
          expect(kiloUserId).toBe('usr_1');
          firedHolds.push(sessionId);
        }

        // A warm tick selects from the mirrors: never a whole-prefix list.
        expect(queueListPrefixes(ctx.storage)).not.toContain('readyPush:');
        expect(queueListPrefixes(ctx.storage)).not.toContain('attentionReset:');
        expect(ctx.storage.list.mock.calls.length).toBeLessThanOrEqual(2);
        // Per-entry work is bounded too: one ownership check per held entry and
        // one storage `get` per active phase, not one read or scan per queue entry.
        expect(ownershipChecks.mock.calls.length).toBeLessThanOrEqual(
          ALARM_ATTENTION_RESET_BATCH_LIMIT
        );
        const keysRead = ctx.storage.get.mock.calls
          .filter(([key]) => Array.isArray(key))
          .reduce((count, [key]) => count + (key as string[]).length, 0);
        expect(keysRead).toBeLessThanOrEqual(
          (pushWorkLeft ? ALARM_READY_PUSH_BATCH_LIMIT : 0) + ALARM_ATTENTION_RESET_BATCH_LIMIT
        );
        expect(ctx.storage.get.mock.calls.filter(([key]) => Array.isArray(key)).length).toBe(
          pushWorkLeft ? 2 : 1
        );
        // One heartbeat-title pass per tick, however many entries fire.
        expect(buildTitles).toHaveBeenCalledTimes(pushWorkLeft ? 1 : 0);

        if (tick === 1) {
          // The rest stay durable, and the next tick is already armed at `now`.
          expect(countKeys('readyPush:')).toBe(BURST - ALARM_READY_PUSH_BATCH_LIMIT);
          expect(countKeys('attentionReset:')).toBe(BURST - ALARM_ATTENTION_RESET_BATCH_LIMIT);
        }
        if (tick < TICKS) expect(ctx.storage.setAlarm).toHaveBeenCalledWith(now);
      }

      // Every entry fired exactly once, and every durable entry is gone.
      expect(firedPushes).toHaveLength(BURST);
      expect(new Set(firedPushes).size).toBe(BURST);
      expect(firedHolds).toHaveLength(BURST);
      expect(new Set(firedHolds).size).toBe(BURST);
      expect(countKeys('readyPush:')).toBe(0);
      expect(countKeys('attentionReset:')).toBe(0);
      expect(internal.readyPushFireAt.size).toBe(0);
      expect(internal.pendingAttentionResetAt.size).toBe(0);

      // The drained object does not hot-loop the alarm.
      claimSessionReadyPush.mockClear();
      resetAttentionStatusOnCliDisconnect.mockClear();
      await doInstance.alarm();
      expect(claimSessionReadyPush).not.toHaveBeenCalled();
      expect(resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();

      buildTitles.mockRestore();
      clock.mockRestore();
    });

    it('lets a later held clear run when a failing batch outlasts the retry backoff', async () => {
      const mockCtx = createMockCtx();
      const ctx = mockCtx.build();
      const failing = Array.from(
        { length: ALARM_ATTENTION_RESET_BATCH_LIMIT },
        (_, index) => `ses_failing_${index}`
      );
      const resetAttentionStatusOnCliDisconnect = vi.fn(
        async (_kiloUserId: string, sessionId: string) => {
          if (failing.includes(sessionId)) throw new Error('delegate down');
        }
      );
      sessionIngestMocks.getSessionIngestDO.mockReturnValue({
        claimSessionReadyPush: vi.fn(async () => {}),
        resetAttentionStatusOnCliDisconnect,
      });
      const doInstance = new UserConnectionDO(ctx as never, {} as never);
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      for (const sessionId of [...failing, 'ses_late']) {
        await ctx.storage.put(`attentionReset:${sessionId}`, {
          kiloUserId: 'usr_1',
          dueAt: now,
          connectionId: 'cli-gone',
        });
      }

      // A full batch fails and is re-armed five seconds out.
      await doInstance.alarm();
      expect(resetAttentionStatusOnCliDisconnect).toHaveBeenCalledTimes(
        ALARM_ATTENTION_RESET_BATCH_LIMIT
      );
      expect(resetAttentionStatusOnCliDisconnect.mock.calls.map(call => call[1])).not.toContain(
        'ses_late'
      );
      for (const sessionId of failing) {
        expect(ctx.storage.store.get(`attentionReset:${sessionId}`)).toMatchObject({
          dueAt: now + 5_000,
        });
      }

      // The tick took longer than the backoff, so the failed batch is due again.
      // The clear behind it must still get its turn.
      clock.mockReturnValue(now + 6_000);
      resetAttentionStatusOnCliDisconnect.mockClear();
      await doInstance.alarm();

      expect(resetAttentionStatusOnCliDisconnect.mock.calls.map(call => call[1])).toContain(
        'ses_late'
      );
      expect(ctx.storage.store.has('attentionReset:ses_late')).toBe(false);
      expect(ctx.storage.store.has('attentionReset:ses_failing_0')).toBe(true);

      error.mockRestore();
      clock.mockRestore();
    });

    it('lets a later ready push run when a failing batch outlasts the retry backoff', async () => {
      const mockCtx = createMockCtx();
      const ctx = mockCtx.build();
      const failing = Array.from(
        { length: ALARM_READY_PUSH_BATCH_LIMIT },
        (_, index) => `ses_push_failing_${index}`
      );
      const claimSessionReadyPush = vi.fn(
        async (_kiloUserId: string, sessionId: string, _title?: string) => {
          if (failing.includes(sessionId)) throw new Error('claim down');
        }
      );
      sessionIngestMocks.getSessionIngestDO.mockReturnValue({
        claimSessionReadyPush,
        resetAttentionStatusOnCliDisconnect: vi.fn(async () => {}),
      });
      const doInstance = new UserConnectionDO(ctx as never, {} as never);
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      for (const sessionId of [...failing, 'ses_push_late']) {
        await ctx.storage.put(`readyPush:${sessionId}`, {
          kiloUserId: 'usr_1',
          title: 'Stored',
          fireAt: now,
          attempts: 0,
        });
      }

      await doInstance.alarm();
      expect(claimSessionReadyPush).toHaveBeenCalledTimes(ALARM_READY_PUSH_BATCH_LIMIT);
      expect(claimSessionReadyPush.mock.calls.map(call => call[1])).not.toContain('ses_push_late');
      expect(ctx.storage.store.get('readyPush:ses_push_failing_0')).toMatchObject({
        attempts: 1,
        fireAt: now + 5_000,
      });

      // The tick outlasted the backoff; the push behind the failing batch runs.
      clock.mockReturnValue(now + 6_000);
      claimSessionReadyPush.mockClear();
      await doInstance.alarm();

      expect(claimSessionReadyPush.mock.calls.map(call => call[1])).toContain('ses_push_late');
      expect(ctx.storage.store.has('readyPush:ses_push_late')).toBe(false);
      expect(ctx.storage.store.has('readyPush:ses_push_failing_0')).toBe(true);

      error.mockRestore();
      clock.mockRestore();
    });

    it('bounds the socket scan of one held-clear batch on the large object', async () => {
      const mockCtx = createMockCtx();
      const ctx = mockCtx.build();
      const resetAttentionStatusOnCliDisconnect = vi.fn(
        async (_kiloUserId: string, _sessionId: string) => {}
      );
      sessionIngestMocks.getSessionIngestDO.mockReturnValue({
        claimSessionReadyPush: vi.fn(async () => {}),
        resetAttentionStatusOnCliDisconnect,
      });
      const doInstance = new UserConnectionDO(ctx as never, {} as never);
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      // The held sessions are owned by the last socket. The ownership check now
      // reads the live connection index, so even the owner's attachment is not
      // deserialized when the batch checks it.
      const held = Array.from({ length: 120 }, (_, index) => `ses_owned_${index}`);
      const cliSockets: MockWS[] = [];
      for (let socket = 0; socket < SOCKETS - 1; socket++) {
        cliSockets.push(
          addCliSocket(
            mockCtx,
            `cli-${socket}`,
            [makeSession(`ses_row_${socket}`)],
            undefined,
            'usr_1'
          )
        );
      }
      cliSockets.push(
        addCliSocket(
          mockCtx,
          `cli-${SOCKETS - 1}`,
          [makeSession(`ses_row_${SOCKETS - 1}`), ...held.map(id => makeSession(id))],
          undefined,
          'usr_1'
        )
      );
      for (const sessionId of held) {
        await ctx.storage.put(`attentionReset:${sessionId}`, {
          kiloUserId: 'usr_1',
          dueAt: now,
          connectionId: 'cli-gone',
        });
      }

      // Reconstruction is not part of a measured tick: it deserializes every
      // attachment once before the first alarm.
      expect(doInstance.hasActiveCliSession('ses_none')).toBe(false);

      const lastSocket = cliSockets.at(-1);
      if (!lastSocket) throw new Error('fixture must create the socket that owns the holds');
      let attachmentReads = 0;
      let lastSocketReads = 0;
      for (const ws of cliSockets) {
        const original = ws.deserializeAttachment.bind(ws);
        ws.deserializeAttachment = () => {
          attachmentReads += 1;
          if (ws === lastSocket) lastSocketReads += 1;
          return original();
        };
      }
      const ownershipChecks = vi.spyOn(doInstance, 'hasActiveCliSession');

      let remaining = held.length;
      const ticks = Math.ceil(held.length / ALARM_ATTENTION_RESET_BATCH_LIMIT);
      for (let tick = 1; tick <= ticks; tick++) {
        ownershipChecks.mockClear();
        ctx.storage.get.mockClear();
        attachmentReads = 0;
        lastSocketReads = 0;

        await doInstance.alarm();

        const checked = Math.min(remaining, ALARM_ATTENTION_RESET_BATCH_LIMIT);
        // A live owner cancels the hold instead of clearing attention, but the
        // check itself is the per-entry cost the batch bounds.
        expect(ownershipChecks).toHaveBeenCalledTimes(checked);
        expect(resetAttentionStatusOnCliDisconnect).not.toHaveBeenCalled();
        const keysRead = ctx.storage.get.mock.calls
          .filter(([key]) => Array.isArray(key))
          .reduce((count, [key]) => count + (key as string[]).length, 0);
        expect(keysRead).toBe(checked);
        // The index answers every ownership check: a tick that checks a whole
        // batch reads no CLI attachment at all.
        expect(lastSocketReads).toBe(0);
        expect(attachmentReads).toBe(0);
        remaining -= checked;
      }

      expect(remaining).toBe(0);
      expect(
        [...ctx.storage.store.keys()].filter(key => key.startsWith('attentionReset:'))
      ).toEqual([]);
    });
  });

  describe('notifySessionRenamed', () => {
    it('delivers session.renamed to the owning CLI and always persists KV', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [makeSession('ses_r')]);
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_r')]);

      const result = await doInstance.notifySessionRenamed('ses_r', 'Renamed Title');
      expect(result).toEqual({ delivered: true });
      expect(ctx.storage.store.get('rename:ses_r')).toMatchObject({
        title: 'Renamed Title',
      });

      const systemMsgs = allSent(cliWs).filter(
        m => m.type === 'system' && m.event === 'session.renamed'
      );
      expect(systemMsgs).toHaveLength(1);
      expect(systemMsgs[0].data).toEqual({
        sessionId: 'ses_r',
        title: 'Renamed Title',
      });
    });

    it('returns delivered:false when no owner but still persists KV', async () => {
      const { doInstance, ctx } = setup();
      const result = await doInstance.notifySessionRenamed('ses_missing', 'Offline Rename');
      expect(result).toEqual({ delivered: false });
      expect(ctx.storage.store.get('rename:ses_missing')).toMatchObject({
        title: 'Offline Rename',
      });
    });

    it('re-emits session.renamed on heartbeat title mismatch; deletes on match', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_catch', 'idle', 'Old Title')]);

      await doInstance.notifySessionRenamed('ses_catch', 'New Title');
      cliWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('ses_catch', 'idle', 'Old Title')]);
      await flushAsync();
      // Unmarked entries carry no verified tenant or title, so they are deferred, not replayed.
      const reEmits = allSent(cliWs).filter(
        m => m.type === 'system' && m.event === 'session.renamed'
      );
      expect(reEmits).toHaveLength(0);
      expect(ctx.storage.store.has('rename:ses_catch')).toBe(true);

      cliWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_catch', 'idle', 'New Title')]);
      await flushAsync();
      const afterMatch = allSent(cliWs).filter(
        m => m.type === 'system' && m.event === 'session.renamed'
      );
      expect(afterMatch).toHaveLength(0);
      expect(ctx.storage.store.has('rename:ses_catch')).toBe(false);
    });

    it('registers rename catch-up with waitUntil on heartbeat', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_wu')]);
      await doInstance.notifySessionRenamed('ses_wu', 'Catch Up Title');

      const waitUntil = ctx.waitUntil as ReturnType<typeof vi.fn>;
      waitUntil.mockClear();
      cliWs.send.mockClear();

      sendHeartbeat(doInstance, cliWs, [makeSession('ses_wu', 'idle', 'Stale')]);
      expect(waitUntil).toHaveBeenCalled();
      const registered = waitUntil.mock.calls.map(c => c[0]);
      expect(
        registered.some(
          p => p instanceof Promise || typeof (p as PromiseLike<unknown>)?.then === 'function'
        )
      ).toBe(true);

      await flushAsync();
      const reEmits = allSent(cliWs).filter(
        m => m.type === 'system' && m.event === 'session.renamed'
      );
      expect(reEmits).toHaveLength(0);
    });

    it('reads only the advertised rename keys, in batches of the storage limit', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const sessions = Array.from({ length: 200 }, (_, index) =>
        makeSession(`ses_${index}`, 'idle')
      );
      sendHeartbeat(doInstance, cliWs, sessions);
      await flushAsync();
      await ctx.storage.put('rename:unrelated', { title: 'Other', at: Date.now() });

      ctx.storage.get.mockClear();
      ctx.storage.list.mockClear();
      sendHeartbeat(doInstance, cliWs, sessions);
      await flushAsync();

      // A heartbeat's rename catch-up reads this connection's keys only: two
      // bounded batches for 200 sessions, never a prefix list of the history.
      const readKeys = ctx.storage.get.mock.calls.flatMap(([key]) =>
        Array.isArray(key) ? (key as string[]) : []
      );
      expect(readKeys).toHaveLength(200);
      expect(readKeys.every(key => /^rename:ses_\d+$/.test(key))).toBe(true);
      const readBatches = ctx.storage.get.mock.calls.filter(([key]) => Array.isArray(key));
      expect(readBatches).toHaveLength(2);
      expect(readBatches.every(([key]) => (key as string[]).length <= 128)).toBe(true);
      const renameLists = ctx.storage.list.mock.calls.filter(
        ([options]) => (options as { prefix?: string } | undefined)?.prefix === 'rename:'
      );
      expect(renameLists).toHaveLength(0);
      // The entry for a session this connection does not advertise is untouched.
      expect(ctx.storage.store.get('rename:unrelated')).toEqual({
        title: 'Other',
        at: expect.any(Number),
      });

      // A heartbeat with no advertised sessions reads no rename key at all.
      ctx.storage.get.mockClear();
      sendHeartbeat(doInstance, cliWs, []);
      await flushAsync();
      const emptyReads = ctx.storage.get.mock.calls.filter(([key]) =>
        Array.isArray(key)
          ? (key as string[]).some(item => item.startsWith('rename:'))
          : String(key).startsWith('rename:')
      );
      expect(emptyReads).toHaveLength(0);
    });

    it('prunes rename entries older than TTL and does not re-emit them', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const now = 1_700_000_000_000;
      const RENAME_ENTRY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_stale', 'idle', 'Old')]);

      await ctx.storage.put('rename:ses_stale', {
        title: 'Never Applied',
        at: now - RENAME_ENTRY_TTL_MS - 1,
      });

      cliWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_stale', 'idle', 'Old')]);
      await flushAsync();

      const reEmits = allSent(cliWs).filter(
        m => m.type === 'system' && m.event === 'session.renamed'
      );
      expect(reEmits).toHaveLength(0);
      expect(ctx.storage.store.has('rename:ses_stale')).toBe(false);
    });

    it('still re-emits a fresh rename entry within TTL', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_fresh', 'idle', 'Old')]);

      await ctx.storage.put('rename:ses_fresh', {
        title: 'Within TTL',
        at: now - 60_000,
      });

      cliWs.send.mockClear();
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_fresh', 'idle', 'Old')]);
      await flushAsync();

      const reEmits = allSent(cliWs).filter(
        m => m.type === 'system' && m.event === 'session.renamed'
      );
      expect(reEmits).toHaveLength(0);
      expect(ctx.storage.store.has('rename:ses_fresh')).toBe(true);
    });

    it('delivers the renames read around a failed batch and still prunes', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1', [], undefined, 'usr_1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses_0', 'idle', 'Heartbeat title')]);
      await flushAsync();

      // The unit harness mocks the DB, and the proxy driver cannot open a
      // transaction, so the personal replay's committed-title check gets a
      // minimal transaction client that reports the session as current.
      vi.mocked(getWorkerDb).mockReturnValue({
        transaction: async <T>(work: (tx: unknown) => Promise<T>) =>
          work({
            select: () => ({
              from: () => ({
                where: () => ({ for: async () => [{ sessionId: 'ses_0' }] }),
              }),
            }),
          }),
      } as never);
      const RENAME_ENTRY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
      const now = Date.now();
      await ctx.storage.put('rename:ses_0', {
        title: 'Committed title',
        at: now,
        personalKiloUserId: 'usr_1',
      });
      await ctx.storage.put('rename:ses_299', {
        title: 'Never applied',
        at: now - RENAME_ENTRY_TTL_MS - 1,
      });

      // Three batches of advertised keys; the middle one fails.
      const sessions = Array.from({ length: 300 }, (_, index) =>
        makeSession(`ses_${index}`, 'idle', 'Heartbeat title')
      );
      const get = ctx.storage.get as ReturnType<typeof vi.fn>;
      const originalGet = get.getMockImplementation() as (
        key: string | string[]
      ) => Promise<unknown>;
      get.mockImplementation(async (key: string | string[]) => {
        if (Array.isArray(key) && key.includes('rename:ses_128')) {
          throw new Error('batch read failed');
        }
        return originalGet(key);
      });
      const logged: unknown[] = [];
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation((entry: unknown) => void logged.push(entry));
      cliWs.send.mockClear();
      type CatchUpHost = {
        ensureState(): void;
        catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
      };
      const host = doInstance as unknown as CatchUpHost;
      host.ensureState();
      try {
        await host.catchUpPendingRenames(cliWs as unknown as WebSocket, sessions);
      } finally {
        get.mockImplementation(originalGet);
        consoleError.mockRestore();
        vi.mocked(getWorkerDb).mockReset();
      }

      // The failed batch names one event; the other batches still replay: the
      // personal rename from the first, and the TTL prune from the last.
      expect(logged).toContainEqual(
        expect.objectContaining({ event: 'rename_catch_up_read_failed' })
      );
      expect(allSent(cliWs)).toContainEqual({
        type: 'system',
        event: 'session.renamed',
        data: { sessionId: 'ses_0', title: 'Committed title' },
      });
      expect(ctx.storage.store.has('rename:ses_299')).toBe(false);
    });
  });

  // Force-hibernate mechanism: these tests simulate hibernation by
  // pre-populating the storage fake (ctx.storage.put) with durable entries,
  // then re-instantiating the DO and calling ensureState().  Cloudflare
  // Durable Object hibernation is not directly triggerable from the Vitest
  // harness; the test covers the reconstruction path instead.

  describe('durable pending commands', () => {
    it('rehydrates a CLI reply on wake and routes it to the live web socket (D8 case 1)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-1';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-a',
        originalId: 'original-req-1',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-1',
        expiresAt: now + 35_000,
        webConnectionId: 'web-1',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-1');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-a', 'busy', 'Session A')]);

      const webWs = addWebSocket(mockCtx, 'web-1');

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      const responses = allSent(webWs).filter(m => m.type === 'response');
      expect(responses).toHaveLength(1);
      expect(responses[0].id).toBe('original-req-1');
      expect(responses[0].result).toEqual({ ok: true });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toEqual({ ok: true });
    });

    it('keeps the durable entry and skips send when the originating web socket is gone (D8 case 2)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-2';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-b',
        originalId: 'original-req-2',
        command: 'send_message',
        targetConnectionId: 'cli-2',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-2');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-b', 'busy', 'Session B')]);

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
      expect((entry as Record<string, unknown>).state).toBe('done');
    });

    it('deduplicates a pending mutationId and returns an idempotent response for a non-catalog command', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const mutationId = 'mut-dedup-pending';
      await ctx.storage.put(`pendingCommand/${mutationId}`, {
        sessionId: 'ses-c',
        originalId: 'first-req',
        command: 'send_message',
        targetConnectionId: 'cli-3',
        expiresAt: now + 35_000,
        webConnectionId: 'web-3',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-3');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-c', 'busy', 'Session C')]);
      const webWs = addWebSocket(mockCtx, 'web-3');

      cliWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'second-req',
        command: 'send_message',
        sessionId: 'ses-c',
        connectionId: 'cli-3',
        data: { ok: true },
        mutationId,
      });
      await flushAsync();

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'second-req');
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toBeDefined();
      expect((responses[0].error as Record<string, unknown>).code).toBe('COMMAND_ALREADY_PENDING');

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(0);
    });

    it('returns the stored result for a done mutationId under the new request id (D8 response identity)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const mutationId = 'mut-done-1';
      await ctx.storage.put(`pendingCommand/${mutationId}`, {
        sessionId: 'ses-d',
        originalId: 'first-req-done',
        command: 'send_message',
        targetConnectionId: 'cli-4',
        expiresAt: now + 35_000,
        webConnectionId: 'web-4',
        state: 'done' as const,
        result: { stored: true },
      });

      const cliWs = addCliSocket(mockCtx, 'cli-4');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-d', 'busy', 'Session D')]);
      const webWs = addWebSocket(mockCtx, 'web-4');
      cliWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'retry-req-id',
        command: 'send_message',
        sessionId: 'ses-d',
        connectionId: 'cli-4',
        mutationId,
      });
      await flushAsync();

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'retry-req-id'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].result).toEqual({ stored: true });

      const entry = await ctx.storage.get(`pendingCommand/${mutationId}`);
      expect((entry as Record<string, unknown>).originalId).toBe('retry-req-id');

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(0);
    });

    it('returns both stored result and error for a done mutationId with combined outcome', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const mutationId = 'mut-done-combined';
      await ctx.storage.put(`pendingCommand/${mutationId}`, {
        sessionId: 'ses-dc',
        originalId: 'first-req-combined',
        command: 'send_message',
        targetConnectionId: 'cli-dc',
        expiresAt: now + 35_000,
        webConnectionId: 'web-dc',
        state: 'done' as const,
        result: { partial: 'data' },
        error: 'partial error',
      });

      const cliWs = addCliSocket(mockCtx, 'cli-dc');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-dc', 'busy', 'Session DC')]);
      const webWs = addWebSocket(mockCtx, 'web-dc');
      cliWs.send.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'retry-combined-id',
        command: 'send_message',
        sessionId: 'ses-dc',
        connectionId: 'cli-dc',
        mutationId,
      });
      await flushAsync();

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'retry-combined-id'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].result).toEqual({ partial: 'data' });
      expect(responses[0].error).toBe('partial error');

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(0);
    });

    it('behaves identically without a mutationId (per-send random correlation id)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const cliWs = addCliSocket(mockCtx, 'cli-5');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-e', 'busy', 'Session E')]);
      const webWs = addWebSocket(mockCtx, 'web-5');

      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'no-mut-req',
        command: 'send_message',
        sessionId: 'ses-e',
      });
      await flushAsync();

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0].id).toBeTruthy();
      expect(cliCommands[0].mutationId).toBeUndefined();

      const correlationId = cliCommands[0].id as string;
      await flushAsync();
      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { normal: true },
      });

      const responses = allSent(webWs).filter(m => m.type === 'response');
      expect(responses.some(r => r.id === 'no-mut-req' && r.result)).toBe(true);
    });

    it('does not delete the durable entry on web disconnect (step 26b)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const cliWs = addCliSocket(mockCtx, 'cli-6');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-f', 'busy', 'Session F')]);
      const webWs = addWebSocket(mockCtx, 'web-6');

      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'disconnect-req',
        command: 'send_message',
        sessionId: 'ses-f',
        connectionId: 'cli-6',
      });
      await flushAsync();

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(1);
      const correlationId = cliCommands[0].id as string;

      await flushAsync();
      let entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();

      await doInstance.webSocketClose(webWs as never, 1000, '', true);
      await flushAsync();

      entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
    });

    it('expires a durable pending entry and marks it done with COMMAND_EXPIRED_ERROR', async () => {
      const { mockCtx, ctx } = setup();

      const pastTime = Date.now() - 10_000;
      const correlationId = 'mut-expired';

      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-g',
        originalId: 'expired-req',
        command: 'send_message',
        targetConnectionId: 'cli-7',
        expiresAt: pastTime,
        webConnectionId: 'web-7',
        state: 'pending' as const,
      });

      const doInstance2 = new UserConnectionDO(ctx as never, {} as never);

      const cliWs = addCliSocket(mockCtx, 'cli-7');
      sendHeartbeat(doInstance2, cliWs, [makeSession('ses-g', 'busy', 'Session G')]);

      await doInstance2.alarm();
      await flushAsync();

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'COMMAND_EXPIRED',
        message: 'Command expired',
      });
    });

    it('counts durable entries toward the pending command cap (mutationId path)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const cliWs = addCliSocket(mockCtx, 'cli-8');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-h', 'busy', 'Session H')]);
      const webWs = addWebSocket(mockCtx, 'web-8');

      const now = Date.now();
      for (let i = 0; i < 127; i++) {
        await ctx.storage.put(`pendingCommand/prefill-${i}`, {
          sessionId: 'ses-h',
          originalId: `prefill-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-8',
          expiresAt: now + 35_000,
          webConnectionId: 'web-8',
          state: 'pending' as const,
        });
      }

      await sendCommand(doInstance, webWs, {
        id: 'at-cap',
        command: 'send_message',
        sessionId: 'ses-h',
        connectionId: 'cli-8',
      });
      await flushAsync();
      const commandsAtCap = allSent(cliWs).filter(m => m.type === 'command');
      expect(commandsAtCap.length).toBeGreaterThanOrEqual(1);

      // The second command uses a fresh mutationId. The mutationId path
      // counts durable entries: 127 prefill + 1 from the first
      // command's durable write + 1 in-memory = 129 ≥ 128. Rejected.
      cliWs.send.mockClear();
      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'over-cap',
        command: 'send_message',
        sessionId: 'ses-h',
        connectionId: 'cli-8',
        mutationId: 'fresh-cap-check',
      });
      await flushAsync();

      const rejection = allSent(webWs).filter(m => m.type === 'response' && m.id === 'over-cap');
      expect(rejection).toHaveLength(1);
      expect((rejection[0].error as Record<string, unknown>)?.code).toBe('PENDING_COMMAND_LIMIT');

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(0);
    });

    it('keeps the cleanup alarm at the earliest durable deadline through heartbeats and drains a large done set in bounded pages', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { mockCtx, ctx } = setup();
      const baseDeadline = now + 35_000;
      const completedCount = 130;
      for (let i = 0; i < completedCount; i++) {
        const correlationId = i === 0 ? 'mut-retry' : `done-${i}`;
        await ctx.storage.put(`pendingCommand/${correlationId}`, {
          sessionId: 'ses-big',
          originalId: `original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-big',
          expiresAt: baseDeadline + i * 1_000,
          webConnectionId: 'web-big',
          state: 'done' as const,
          result: i === 0 ? { stored: true } : { padding: 'x'.repeat(2_048) },
        });
      }

      const pendingListCalls: Array<{ limit?: number; size: number }> = [];
      const originalList = ctx.storage.list;
      ctx.storage.list = vi.fn(async (opts?: FakeListOptions) => {
        const result = await originalList(opts);
        if (opts?.prefix === 'pendingCommand/') {
          pendingListCalls.push({ limit: opts.limit, size: result.size });
        }
        return result;
      }) as typeof ctx.storage.list;
      const originalKvList = ctx.storage.kv.list;
      ctx.storage.kv.list = <T = unknown>(opts?: FakeListOptions): Map<string, T> => {
        const result = originalKvList<T>(opts);
        if (opts?.prefix === 'pendingCommand/') {
          pendingListCalls.push({ limit: opts.limit, size: result.size });
        }
        return result;
      };

      const doInstance = new UserConnectionDO(ctx as never, {} as Env);
      const cliWs = addCliSocket(mockCtx, 'cli-big');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-big')]);
      await flushAsync();

      vi.mocked(Date.now).mockReturnValue(now + 10_000);
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-big')]);
      await flushAsync();
      await expect(ctx.storage.getAlarm()).resolves.toBe(baseDeadline);

      vi.mocked(Date.now).mockReturnValue(now + 20_000);
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-big')]);
      await flushAsync();
      await expect(ctx.storage.getAlarm()).resolves.toBe(baseDeadline);

      vi.mocked(Date.now).mockReturnValue(now + 30_000);
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-big')]);
      await flushAsync();
      await expect(ctx.storage.getAlarm()).resolves.toBe(baseDeadline);

      const webWs = addWebSocket(mockCtx, 'web-big');
      await sendCommand(doInstance, webWs, {
        id: 'retry-request',
        command: 'send_message',
        sessionId: 'ses-big',
        connectionId: 'cli-big',
        mutationId: 'mut-retry',
      });
      const retryResponses = allSent(webWs).filter(
        message => message.type === 'response' && message.id === 'retry-request'
      );
      expect(retryResponses).toHaveLength(1);
      expect(retryResponses[0].result).toEqual({ stored: true });
      expect(ctx.storage.store.has('pendingCommand/mut-retry')).toBe(true);

      vi.mocked(Date.now).mockReturnValue(baseDeadline + 1);
      await doInstance.alarm();
      await flushAsync();
      expect(ctx.storage.store.has('pendingCommand/mut-retry')).toBe(false);
      expect(ctx.storage.store.has('pendingCommand/done-1')).toBe(true);

      vi.mocked(Date.now).mockReturnValue(baseDeadline + completedCount * 1_000 + 1);
      await doInstance.alarm();
      await flushAsync();
      expect(
        [...ctx.storage.store.keys()].filter(key => key.startsWith('pendingCommand/'))
      ).toEqual([]);

      expect(pendingListCalls.length).toBeGreaterThan(0);
      for (const call of pendingListCalls) {
        expect(call.limit).toBeDefined();
        expect(call.limit).toBeLessThanOrEqual(PENDING_COMMAND_PAGE_SIZE);
        expect(call.size).toBeLessThanOrEqual(PENDING_COMMAND_PAGE_SIZE);
      }
    });

    it('counts the durable pending cap and clears a session in bounded pages', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx, ctx } = setup();
      for (let i = 0; i < 30; i++) {
        await ctx.storage.put(`pendingCommand/clear-${i}`, {
          sessionId: 'ses-clear',
          originalId: `clear-original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-clear',
          expiresAt: now + 35_000,
          webConnectionId: 'web-clear',
          state: 'done' as const,
        });
      }
      for (let i = 0; i < 130; i++) {
        await ctx.storage.put(`pendingCommand/keep-${i}`, {
          sessionId: 'ses-keep',
          originalId: `keep-original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-keep',
          expiresAt: now + 35_000,
          webConnectionId: 'web-keep',
          state: 'done' as const,
        });
      }

      const pendingListCalls: Array<{ limit?: number; size: number }> = [];
      const originalList = ctx.storage.list;
      ctx.storage.list = vi.fn(async (opts?: FakeListOptions) => {
        const result = await originalList(opts);
        if (opts?.prefix === 'pendingCommand/') {
          pendingListCalls.push({ limit: opts.limit, size: result.size });
        }
        return result;
      }) as typeof ctx.storage.list;
      const originalKvList = ctx.storage.kv.list;
      ctx.storage.kv.list = <T = unknown>(opts?: FakeListOptions): Map<string, T> => {
        const result = originalKvList<T>(opts);
        if (opts?.prefix === 'pendingCommand/') {
          pendingListCalls.push({ limit: opts.limit, size: result.size });
        }
        return result;
      };

      await doInstance.clearSession('ses-clear');
      await flushAsync();
      const remainingKeys = [...ctx.storage.store.keys()].filter(key =>
        key.startsWith('pendingCommand/')
      );
      expect(remainingKeys).toHaveLength(130);
      expect(remainingKeys.every(key => key.startsWith('pendingCommand/keep-'))).toBe(true);

      const cliWs = addCliSocket(mockCtx, 'cli-keep');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-keep')]);
      await flushAsync();
      const webWs = addWebSocket(mockCtx, 'web-keep');
      await sendCommand(doInstance, webWs, {
        id: 'over-cap',
        command: 'send_message',
        sessionId: 'ses-keep',
        connectionId: 'cli-keep',
        mutationId: 'fresh-mutation',
      });
      const responses = allSent(webWs).filter(
        message => message.type === 'response' && message.id === 'over-cap'
      );
      expect(responses).toHaveLength(1);
      expect((responses[0].error as Record<string, unknown>)?.code).toBe('PENDING_COMMAND_LIMIT');

      expect(pendingListCalls.length).toBeGreaterThan(0);
      for (const call of pendingListCalls) {
        expect(call.limit).toBeDefined();
        expect(call.limit).toBeLessThanOrEqual(PENDING_COMMAND_PAGE_SIZE);
        expect(call.size).toBeLessThanOrEqual(PENDING_COMMAND_PAGE_SIZE);
      }
    });

    it('awaits durable cleanup in the alarm before choosing the next deadline across pages', async () => {
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, ctx } = setup();
      const expiredDeadline = now + 10_000;
      const nextDeadline = now + 60_000;
      for (let i = 0; i < PENDING_COMMAND_PAGE_SIZE; i++) {
        await ctx.storage.put(`pendingCommand/a-${String(i).padStart(2, '0')}`, {
          sessionId: 'ses-sweep',
          originalId: `a-original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-sweep',
          expiresAt: nextDeadline,
          webConnectionId: 'web-sweep',
          state: 'done' as const,
        });
      }
      await ctx.storage.put('pendingCommand/z-expired', {
        sessionId: 'ses-sweep',
        originalId: 'z-original',
        command: 'send_message',
        targetConnectionId: 'cli-sweep',
        expiresAt: expiredDeadline,
        webConnectionId: 'web-sweep',
        state: 'done' as const,
        result: { padding: 'x'.repeat(1_024) },
      });

      // Warm the object so the mirrors are built before the delayed cleanup.
      await doInstance.alarm();
      await expect(ctx.storage.getAlarm()).resolves.toBe(expiredDeadline);

      clock.mockReturnValue(expiredDeadline);
      ctx.storage.setAlarm.mockClear();

      const secondPageGate = Promise.withResolvers<void>();
      let delayedPage = false;
      const originalList = ctx.storage.list;
      ctx.storage.list = vi.fn(async (opts?: FakeListOptions) => {
        const page = await originalList(opts);
        if (opts?.prefix === 'pendingCommand/' && opts.startAfter !== undefined && !delayedPage) {
          delayedPage = true;
          await secondPageGate.promise;
        }
        return page;
      }) as typeof ctx.storage.list;

      let alarmSettled = false;
      const alarmPromise = doInstance.alarm().then(() => {
        alarmSettled = true;
      });
      await flushAsync();
      expect(alarmSettled).toBe(false);
      expect(ctx.storage.store.has('pendingCommand/z-expired')).toBe(true);

      secondPageGate.resolve();
      await alarmPromise;

      expect(ctx.storage.store.has('pendingCommand/z-expired')).toBe(false);
      expect(ctx.storage.setAlarm).toHaveBeenLastCalledWith(nextDeadline);
    });

    it('retries a failed timeout terminal write without sending the timeout twice', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-timeout');
      const webWs = addWebSocket(mockCtx, 'web-timeout');
      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'timeout-cmd',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const originalPut = ctx.storage.put;
      let failNextPut = true;
      ctx.storage.put = vi.fn(async (...args: unknown[]) => {
        if (failNextPut) {
          failNextPut = false;
          throw new Error('storage write failed');
        }
        return (originalPut as any)(...args);
      });

      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.mocked(Date.now).mockReturnValue(now + 35_001);
      await doInstance.alarm();
      await flushAsync();

      const timeoutResponses = () =>
        allSent(webWs).filter(m => m.type === 'response' && m.id === 'timeout-cmd');
      expect(timeoutResponses()).toHaveLength(1);
      expect(error).toHaveBeenCalledWith(
        'Failed to persist expirePendingCommands terminal outcome',
        {
          event: 'durable_pending_command_timeout_write_failed',
          errorClass: 'Error',
        }
      );
      const pendingEntry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((pendingEntry as Record<string, unknown>).state).toBe('pending');

      await doInstance.alarm();
      await flushAsync();
      const doneEntry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((doneEntry as Record<string, unknown>).state).toBe('done');
      expect(timeoutResponses()).toHaveLength(1);

      await doInstance.alarm();
      await flushAsync();
      expect(ctx.storage.store.has(`pendingCommand/${correlationId}`)).toBe(false);
      error.mockRestore();
    });

    it('backs off an overdue durable entry whose cleanup fails instead of arming at now', async () => {
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, ctx } = setup();
      await ctx.storage.put('pendingCommand/stuck-delete', {
        sessionId: 'ses-stuck',
        originalId: 'stuck-original',
        command: 'send_message',
        targetConnectionId: 'cli-stuck',
        expiresAt: now - 1,
        webConnectionId: 'web-stuck',
        state: 'done' as const,
      });
      ctx.storage.delete.mockRejectedValueOnce(new Error('delete failed'));
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await doInstance.alarm();
      await flushAsync();

      expect(ctx.storage.store.has('pendingCommand/stuck-delete')).toBe(true);
      await expect(ctx.storage.getAlarm()).resolves.toBe(now + PENDING_COMMAND_RETRY_BACKOFF_MS);
      expect(ctx.storage.setAlarm).toHaveBeenLastCalledWith(now + PENDING_COMMAND_RETRY_BACKOFF_MS);
      error.mockRestore();
    });

    it('prunes stale durable pending mirror entries after a full scan', async () => {
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, ctx } = setup();
      const internal = doInstance as unknown as {
        durablePendingCommandExpiresAt: Map<string, number>;
      };
      internal.durablePendingCommandExpiresAt.set('gone-row', now - 1);

      await doInstance.alarm();
      await flushAsync();

      expect(internal.durablePendingCommandExpiresAt.has('gone-row')).toBe(false);
      expect(ctx.storage.setAlarm).not.toHaveBeenCalled();
    });

    it('stops durable cleanup after one alarm page budget and resumes on the next tick', async () => {
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, ctx } = setup();
      const nextDeadline = now + 60_000;
      const futureCount = ALARM_PENDING_COMMAND_PAGE_LIMIT * PENDING_COMMAND_PAGE_SIZE;
      for (let i = 0; i < futureCount; i++) {
        await ctx.storage.put(`pendingCommand/a-${String(i).padStart(3, '0')}`, {
          sessionId: 'ses-budget',
          originalId: `budget-original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-budget',
          expiresAt: nextDeadline,
          webConnectionId: 'web-budget',
          state: 'done' as const,
        });
      }
      await ctx.storage.put('pendingCommand/z-due', {
        sessionId: 'ses-budget',
        originalId: 'z-due-original',
        command: 'send_message',
        targetConnectionId: 'cli-budget',
        expiresAt: now,
        webConnectionId: 'web-budget',
        state: 'done' as const,
      });

      await doInstance.alarm();
      await flushAsync();
      expect(ctx.storage.store.has('pendingCommand/z-due')).toBe(true);
      expect(ctx.storage.setAlarm).toHaveBeenLastCalledWith(now);

      await doInstance.alarm();
      await flushAsync();
      expect(ctx.storage.store.has('pendingCommand/z-due')).toBe(false);
      expect(ctx.storage.setAlarm).toHaveBeenLastCalledWith(nextDeadline);
    });

    it('re-reads reconciliation keys in page-sized batches when rows land behind the sweep cursor', async () => {
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, ctx } = setup();
      const nextDeadline = now + 60_000;
      const futureCount = ALARM_PENDING_COMMAND_PAGE_LIMIT * PENDING_COMMAND_PAGE_SIZE;
      for (let i = 0; i < futureCount; i++) {
        await ctx.storage.put(`pendingCommand/a-${String(i).padStart(3, '0')}`, {
          sessionId: 'ses-reconcile',
          originalId: `reconcile-original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-reconcile',
          expiresAt: nextDeadline,
          webConnectionId: 'web-reconcile',
          state: 'done' as const,
        });
      }
      const internal = doInstance as unknown as {
        durablePendingCommandExpiresAt: Map<string, number>;
      };

      await doInstance.alarm();
      await flushAsync();

      const behindCount = PENDING_COMMAND_PAGE_SIZE + 5;
      for (let i = 0; i < behindCount; i++) {
        const correlationId = `0-extra-${String(i).padStart(2, '0')}`;
        await ctx.storage.put(`pendingCommand/${correlationId}`, {
          sessionId: 'ses-reconcile',
          originalId: `extra-original-${i}`,
          command: 'send_message',
          targetConnectionId: 'cli-reconcile',
          expiresAt: nextDeadline,
          webConnectionId: 'web-reconcile',
          state: 'done' as const,
        });
        internal.durablePendingCommandExpiresAt.set(correlationId, nextDeadline);
      }

      const pendingGetBatches: number[] = [];
      const originalGet = ctx.storage.get;
      ctx.storage.get = vi.fn(async (key: string | string[]) => {
        if (Array.isArray(key)) pendingGetBatches.push(key.length);
        return (originalGet as any)(key);
      }) as typeof ctx.storage.get;

      await doInstance.alarm();
      await flushAsync();

      expect(pendingGetBatches.length).toBeGreaterThan(1);
      expect(pendingGetBatches.every(count => count <= PENDING_COMMAND_PAGE_SIZE)).toBe(true);
      expect(pendingGetBatches.reduce((sum, count) => sum + count, 0)).toBe(behindCount);
    });

    it('logs a stable event when the durable pending mirror rebuild fails', async () => {
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, ctx } = setup();
      ctx.storage.list.mockImplementation(async (opts?: FakeListOptions) => {
        if (opts?.prefix === 'pendingCommand/') throw new Error('pending read failed');
        return new Map();
      });
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const internal = doInstance as unknown as {
        scheduleNextAlarmNow(at: number): Promise<void>;
      };

      await expect(internal.scheduleNextAlarmNow(now)).rejects.toThrow('pending read failed');
      expect(error).toHaveBeenCalledWith('Failed to rebuild durable pending command mirror', {
        event: 'durable_pending_command_mirror_rebuild_failed',
        errorClass: 'Error',
      });
      error.mockRestore();
    });

    it('persists the exact CLI string error in the durable entry, not CLI_COMMAND_ERROR', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'err-1',
        command: 'list_models',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_models',
      });

      const live = parseSent(webWs) as { error: unknown };
      expect(live.error).toBe('unknown command: list_models');

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toBe('unknown command: list_models');
    });

    it('persists the exact structured CLI_UPGRADE_REQUIRED error in the durable entry', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'err-2',
        command: 'list_commands',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_commands',
      });

      const live = parseSent(webWs) as { error: unknown };
      expect(live.error).toEqual({
        source: 'relay',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
      });
    });

    it('completes the durable write for a CLI response via ctx.waitUntil', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'dur-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { durable: true },
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toEqual({
        durable: true,
      });
    });

    it('sends the oversized-catalog error to a live web socket after rehydration', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'cat-rehydrated';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-cat',
        originalId: 'original-cat',
        command: 'list_models',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-cat',
        expiresAt: now + 35_000,
        webConnectionId: 'web-cat',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-cat');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-cat', 'busy', 'Session Cat')]);
      const webWs = addWebSocket(mockCtx, 'web-cat');
      webWs.send.mockClear();

      const oversized = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: oversized,
      });

      const responses = allSent(webWs).filter(m => m.type === 'response');
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toEqual({
        source: 'relay',
        code: 'CATALOG_TOO_LARGE',
        message: 'Model catalog response is too large',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'CATALOG_TOO_LARGE',
        message: 'Model catalog response is too large',
      });
    });

    it('sends a bare string "CLI disconnected" to the live web socket on disconnect', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-disco',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      const msgs = allSent(webWs);
      const errorResp = msgs.find(m => m.type === 'response' && m.id === 'cmd-disco');
      expect(errorResp).toBeDefined();
      expect(errorResp!.error).toBe('CLI disconnected');
    });

    it('stores the live CLI-disconnected error in the durable entry for retries', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-dur-disco',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);
      await flushAsync();

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toBe('CLI disconnected');
    });

    it('shapes the error for a no-web D8 case 2 retry (CLI_UPGRADE_REQUIRED mapping)', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-no-web-shaped';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-nw',
        originalId: 'original-nw',
        command: 'list_commands',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-nw',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone-shaped',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-nw');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-nw', 'busy', 'Session NW')]);

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_commands',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Remote slash commands require a newer Kilo CLI. Update Kilo CLI and reconnect.',
      });
    });

    it('shapes a non-allowlist CLI string error correctly for a no-web D8 case 2 retry', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-no-web-string';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-nws',
        originalId: 'original-nws',
        command: 'list_models',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-nws',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone-string',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-nws');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-nws', 'busy', 'Session NWS')]);

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: 'unknown command: list_models',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toBe('unknown command: list_models');
    });

    it('does not persist raw oversized catalog data for a no-web D8 case 2 retry', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-no-web-oversized';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-nwo',
        originalId: 'original-nwo',
        command: 'list_models',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-nwo',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone-oversized',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-nwo');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-nwo', 'busy', 'Session NWO')]);

      const oversized = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: oversized,
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'CATALOG_TOO_LARGE',
        message: 'Model catalog response is too large',
      });
      expect((entry as Record<string, unknown>).result).toBeUndefined();
    });

    it('shapes a relay-object CLI error to CLI_COMMAND_ERROR for a no-web D8 case 2 retry', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-no-web-relay';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-nwr',
        originalId: 'original-nwr',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-nwr',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone-relay',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-nwr');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-nwr', 'busy', 'Session NWR')]);

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'cli',
        message: 'Command failed',
      });
    });

    it('persists both result and error for a no-web D8 case 2 combined response', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-no-web-combined';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-nwc',
        originalId: 'original-nwc',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-nwc',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone-combined',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-nwc');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-nwc', 'busy', 'Session NWC')]);

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { partial: 'data' },
        error: 'something went wrong',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toEqual({ partial: 'data' });
      expect((entry as Record<string, unknown>).error).toBe('something went wrong');
    });

    it('persists the terminal catalog-too-large outcome without a second durable read', async () => {
      // Regression test: the rehydrated catalog-too-large branch must not
      // do a second getDurablePendingCommand. It must use the value
      // captured at the top of handleCliResponse instead.
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'cat-no-second-read';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-cat2',
        originalId: 'original-cat2',
        command: 'list_models',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-cat2',
        expiresAt: now + 35_000,
        webConnectionId: 'web-cat2',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-cat2');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-cat2', 'busy', 'Session Cat2')]);
      const webWs = addWebSocket(mockCtx, 'web-cat2');
      webWs.send.mockClear();

      const oversized = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: oversized,
      });

      const responses = allSent(webWs).filter(m => m.type === 'response');
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toEqual({
        source: 'relay',
        code: 'CATALOG_TOO_LARGE',
        message: 'Model catalog response is too large',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect(entry).toBeDefined();
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'CATALOG_TOO_LARGE',
        message: 'Model catalog response is too large',
      });

      expect((entry as Record<string, unknown>).result).toBeUndefined();
    });

    it('bounds non-catalog results over the durable limit before the durable write', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'big-result',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const oversized = createResultWithSerializedBytes(MAX_DURABLE_RESULT_BYTES + 1);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: oversized });

      const live = parseSent(webWs) as { id: string; result: unknown };
      expect(live.result).toEqual(oversized);

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toBeUndefined();
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'DURABLE_RESULT_TOO_LARGE',
        message: 'Result is too large to store for retries',
      });
    });

    it('stores non-catalog results at exactly the durable limit unchanged', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'exact-result',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const exact = createResultWithSerializedBytes(MAX_DURABLE_RESULT_BYTES);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: exact });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).result).toEqual(exact);
    });

    it('bounds the result in the D8 case 2 (no-web) durable write', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-no-web-big';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-big',
        originalId: 'original-big',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-big',
        expiresAt: now + 35_000,
        webConnectionId: 'web-gone-big',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-big');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-big', 'busy', 'Session Big')]);

      const oversized = createResultWithSerializedBytes(MAX_DURABLE_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: oversized });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toBeUndefined();
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'DURABLE_RESULT_TOO_LARGE',
        message: 'Result is too large to store for retries',
      });
    });

    it('delivers a CLI response exactly once when the same response arrives twice', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'dedup-cmd',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: { ok: true } });

      const firstResponses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'dedup-cmd'
      );
      expect(firstResponses).toHaveLength(1);
      expect(firstResponses[0].result).toEqual({ ok: true });

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: { ok: true } });

      const allResponses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'dedup-cmd'
      );
      expect(allResponses).toHaveLength(1);
    });

    it('ignores a live CLI response that has already expired', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      const baseTime = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(baseTime);

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'expiry-cmd',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      vi.spyOn(Date, 'now').mockReturnValue(baseTime + 35_001);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: { late: true } });

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'expiry-cmd');
      expect(responses).toHaveLength(0);
    });

    it('rejects a mutationId longer than 128 characters via schema validation', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      const longMutationId = 'x'.repeat(129);
      await sendCommand(doInstance, webWs, {
        id: 'oversized-mut',
        command: 'send_message',
        sessionId: 's1',
        mutationId: longMutationId,
      });

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'oversized-mut'
      );
      expect(responses).toHaveLength(0);

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(0);
    });

    it('accepts a mutationId at exactly 128 characters', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      const exactMutationId = 'x'.repeat(128);
      await sendCommand(doInstance, webWs, {
        id: 'exact-mut',
        command: 'send_message',
        sessionId: 's1',
        mutationId: exactMutationId,
      });
      await flushAsync();

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0].mutationId).toBe(exactMutationId);
    });

    it('rejects a mutationId longer than 128 characters in the web message schema', async () => {
      const { doInstance, mockCtx } = setup();
      addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      const longMutationId = 'x'.repeat(129);
      const msg = JSON.stringify({
        type: 'command',
        id: 'schema-mut',
        command: 'send_message',
        mutationId: longMutationId,
      });

      void doInstance.webSocketMessage(webWs as never, msg);

      const cliCommands = allSent(mockCtx.sockets.find(s => s._tags.includes('cli'))!).filter(
        m => m.type === 'command'
      );
      expect(cliCommands).toHaveLength(0);
    });

    it('rejects a rehydrated CLI reply when the durable entry has expired', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const pastTime = Date.now() - 10_000;
      const correlationId = 'rehydrated-expired';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-re',
        originalId: 'original-re',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-re',
        expiresAt: pastTime,
        webConnectionId: 'web-re',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-re');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-re', 'busy', 'Session RE')]);
      const webWs = addWebSocket(mockCtx, 'web-re');
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { late: true },
      });

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'original-re');
      expect(responses).toHaveLength(0);

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toEqual({
        source: 'relay',
        code: 'COMMAND_EXPIRED',
        message: 'Command expired',
      });
      expect((entry as Record<string, unknown>).result).toBeUndefined();
    });

    it('keeps the total serialized durable entry under 128 KiB when the result is at the bound', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'safety-check',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const result = createResultWithSerializedBytes(MAX_DURABLE_RESULT_BYTES);
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toEqual(result);

      const serialized = new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      expect(serialized).toBeLessThan(131_072);
    });
    it('delivers at most one terminal result when two rehydrated replies race', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'rehydrated-race';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-race',
        originalId: 'original-race',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-race',
        expiresAt: now + 35_000,
        webConnectionId: 'web-race',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-race');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-race', 'busy', 'Session Race')]);
      const webWs = addWebSocket(mockCtx, 'web-race');
      webWs.send.mockClear();

      // Deferred promise: holds the first reply's terminal storage.put so
      // the second reply enters the handler while the first is blocked on
      // the durable write. This ractests the marker+write window, not the
      // read.
      let release: () => void;
      const deferred = new Promise<void>(resolve => {
        release = resolve;
      });
      let deferredFired = false;
      ctx.storage.put.mockImplementation(async (key, value) => {
        // Defer only the first terminal 'done' write for the rehydrated
        // correlation id.
        if (
          !deferredFired &&
          key === `pendingCommand/${correlationId}` &&
          (value as Record<string, unknown>)?.state === 'done'
        ) {
          deferredFired = true;
          await deferred;
        }
        ctx.storage.store.set(key as string, value);
      });

      // Start the first CLI reply — the handler rehydrates the durable
      // entry, builds the in-memory entry, then blocks on the deferred
      // storage.put before sending the live response.
      void doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'response', id: correlationId, result: { first: true } })
      );
      await flushAsync();

      // Start the second CLI reply while the first is held on storage.put.
      // The completedCorrelationIds reservation is still set, so the
      // second reply returns early without delivering.
      void doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'response', id: correlationId, result: { second: true } })
      );
      await flushAsync();

      release!();
      await flushAsync();

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'original-race'
      );
      expect(responses).toHaveLength(1);
    });

    it('sends no live response and clears the marker when the terminal durable write fails', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-fail-write',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      // Make the terminal durable write fail. The mock harness fires
      // storage.put multiple times: (1) dispatchWebCommandSync creates a
      // pending entry in waitUntil, (2) the done write inside
      // handleCliResponse. Clear history and make the next call reject to
      // target the terminal write.
      ctx.storage.put.mockClear();
      ctx.storage.put.mockRejectedValueOnce(new Error('durable write failed'));

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'cmd-fail-write'
      );
      expect(responses).toHaveLength(0);

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(false);
    });

    it('sends no live response and clears the marker when the catalog durable write fails', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-catalog',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      ctx.storage.put.mockClear();
      ctx.storage.put.mockRejectedValueOnce(new Error('catalog write failed'));

      const oversized = createResultWithSerializedBytes(MAX_CATALOG_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: oversized,
      });

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-catalog');
      expect(responses).toHaveLength(0);

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(false);
    });

    it('re-sends after a failed durable write (the CLI re-send succeeds because nothing was sent first time)', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'retry-after-fail',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      ctx.storage.put.mockClear();
      ctx.storage.put.mockRejectedValueOnce(new Error('durable write failed'));

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { first: true },
      });

      const responses1 = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'retry-after-fail'
      );
      expect(responses1).toHaveLength(0);

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(false);

      webWs.send.mockClear();
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { second: true },
      });

      const responses2 = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'retry-after-fail'
      );
      expect(responses2).toHaveLength(1);
      expect(responses2[0].result).toEqual({ second: true });
    });

    it('clears the completedCorrelationIds marker after a successful durable write and live send', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'cmd-clear',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-clear');
      expect(responses).toHaveLength(1);
      expect(responses[0].result).toEqual({ ok: true });

      // Marker must be cleared — the durable 'done' state is the dedupe guard now.
      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(false);

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
    });

    it('persists the durable entry before sending the live response', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'order-cmd',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      const callOrder: string[] = [];
      ctx.storage.put.mockImplementation(async (key: string, value: unknown): Promise<void> => {
        callOrder.push('put');
        ctx.storage.store.set(key, value);
      });
      webWs.send.mockImplementation((..._args: unknown[]) => {
        callOrder.push('send');
      });

      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      const putIdx = callOrder.indexOf('put');
      const sendIdx = callOrder.indexOf('send');
      expect(putIdx).toBeGreaterThanOrEqual(0);
      expect(sendIdx).toBeGreaterThanOrEqual(0);
      expect(putIdx).toBeLessThan(sendIdx);
    });

    it('retries an in-memory disconnect terminal write before one live response', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'disconnect-write-fail',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();
      ctx.storage.put.mockRejectedValueOnce(new Error('durable write failed'));

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      await flushAsync();

      const responses = allSent(webWs).filter(
        message => message.type === 'response' && message.id === 'disconnect-write-fail'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toBe('CLI disconnected');
      expect(markers.size).toBe(0);
      const entry = await ctx.storage.get(`pendingCommand/${getCorrelationId(cliWs)}`);
      expect(entry).toMatchObject({ state: 'done', error: 'CLI disconnected' });
    });

    it('retries an in-memory owner-change terminal write before one live response', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const firstOwner = addCliSocket(mockCtx, 'cli-1');
      const nextOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, nextOwner, []);
      await sendCommand(doInstance, webWs, {
        id: 'owner-write-fail',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();
      ctx.storage.put.mockRejectedValueOnce(new Error('durable write failed'));

      sendHeartbeat(doInstance, nextOwner, [makeSession('s1')]);

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      await flushAsync();

      const responses = allSent(webWs).filter(
        message => message.type === 'response' && message.id === 'owner-write-fail'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toEqual({
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      });
      expect(markers.size).toBe(0);
      const entry = await ctx.storage.get(`pendingCommand/${getCorrelationId(firstOwner)}`);
      expect(entry).toMatchObject({
        state: 'done',
        error: {
          source: 'relay',
          code: 'SESSION_OWNER_CHANGED',
          message: 'Session owner changed',
        },
      });
    });

    it('fences a disconnect terminal outcome while its durable write is pending', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'disconnect-fence',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      let resolvePut: (() => void) | undefined;
      ctx.storage.put.mockImplementationOnce(
        (key, value) =>
          new Promise<void>(resolve => {
            resolvePut = () => {
              ctx.storage.store.set(key, value);
              resolve();
            };
          })
      );

      mockCtx.removeSocket(cliWs);
      const closing = disconnectCli(doInstance, cliWs);
      await Promise.resolve();

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(true);

      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: { wrong: true } });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'disconnect-fence'
        )
      ).toHaveLength(0);

      resolvePut?.();
      await closing;

      const responses = allSent(webWs).filter(
        message => message.type === 'response' && message.id === 'disconnect-fence'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toBe('CLI disconnected');
      expect(markers.has(correlationId)).toBe(false);
    });

    it('fences an owner-change terminal outcome while its durable write is pending', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const firstOwner = addCliSocket(mockCtx, 'cli-1');
      const nextOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, nextOwner, []);
      await sendCommand(doInstance, webWs, {
        id: 'owner-fence',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(firstOwner);
      webWs.send.mockClear();

      let resolvePut: (() => void) | undefined;
      ctx.storage.put.mockImplementationOnce(
        (key, value) =>
          new Promise<void>(resolve => {
            resolvePut = () => {
              ctx.storage.store.set(key, value);
              resolve();
            };
          })
      );

      sendHeartbeat(doInstance, nextOwner, [makeSession('s1')]);
      await Promise.resolve();

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(true);

      await sendCliResponse(doInstance, firstOwner, { id: correlationId, result: { wrong: true } });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'owner-fence'
        )
      ).toHaveLength(0);

      resolvePut?.();
      await flushAsync();

      const responses = allSent(webWs).filter(
        message => message.type === 'response' && message.id === 'owner-fence'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toEqual({
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      });
      expect(markers.has(correlationId)).toBe(false);
    });

    it('continues disconnect cleanup after one terminal write retries', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'first-disconnect',
        command: 'send_message',
        sessionId: 's1',
      });
      await sendCommand(doInstance, webWs, {
        id: 'second-disconnect',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();
      ctx.storage.put.mockRejectedValueOnce(new Error('durable write failed'));

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);
      await flushAsync();

      for (const id of ['first-disconnect', 'second-disconnect']) {
        const responses = allSent(webWs).filter(
          message => message.type === 'response' && message.id === id
        );
        expect(responses).toHaveLength(1);
        expect(responses[0].error).toBe('CLI disconnected');
      }
      expect(
        allSent(webWs).some(
          message => message.type === 'system' && message.event === 'cli.disconnected'
        )
      ).toBe(true);
    });

    it('fences every matching disconnect command before the first terminal write settles', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'fence-first',
        command: 'send_message',
        sessionId: 's1',
      });
      await sendCommand(doInstance, webWs, {
        id: 'fence-second',
        command: 'send_message',
        sessionId: 's1',
      });
      const [firstCorrelationId, secondCorrelationId] = [
        getCorrelationId(cliWs, 0),
        getCorrelationId(cliWs, 1),
      ];
      webWs.send.mockClear();

      let resolvePut: (() => void) | undefined;
      ctx.storage.put.mockImplementationOnce(
        (key, value) =>
          new Promise<void>(resolve => {
            resolvePut = () => {
              ctx.storage.store.set(key, value);
              resolve();
            };
          })
      );

      mockCtx.removeSocket(cliWs);
      const closing = disconnectCli(doInstance, cliWs);
      await Promise.resolve();

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(firstCorrelationId)).toBe(true);
      expect(markers.has(secondCorrelationId)).toBe(true);

      await sendCliResponse(doInstance, cliWs, {
        id: secondCorrelationId,
        result: { wrong: true },
      });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'fence-second'
        )
      ).toHaveLength(0);

      resolvePut?.();
      await closing;
      await flushAsync();

      for (const id of ['fence-first', 'fence-second']) {
        const responses = allSent(webWs).filter(
          message => message.type === 'response' && message.id === id
        );
        expect(responses).toHaveLength(1);
        expect(responses[0].error).toBe('CLI disconnected');
      }
      for (const correlationId of [firstCorrelationId, secondCorrelationId]) {
        await expect(ctx.storage.get(`pendingCommand/${correlationId}`)).resolves.toMatchObject({
          state: 'done',
          error: 'CLI disconnected',
        });
      }
    });

    it('keeps a disconnect terminal outcome after the initial pending write settles', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      let resolveInitialPut: (() => void) | undefined;
      ctx.storage.put.mockImplementationOnce(
        (key, value) =>
          new Promise<void>(resolve => {
            resolveInitialPut = () => {
              ctx.storage.store.set(key, value);
              resolve();
            };
          })
      );

      await doInstance.webSocketMessage(
        webWs as never,
        JSON.stringify({
          type: 'command',
          id: 'initial-write-disconnect',
          command: 'send_message',
          sessionId: 's1',
        })
      );
      const correlationId = [
        ...(Reflect.get(doInstance, 'pendingInitialCommandWrites') as Set<string>),
      ][0];
      expect(correlationId).toBeDefined();
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      const closing = disconnectCli(doInstance, cliWs);
      await Promise.resolve();
      resolveInitialPut?.();
      await Promise.resolve();
      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId!)).toBe(true);
      void doInstance.webSocketMessage(
        cliWs as never,
        JSON.stringify({ type: 'response', id: correlationId, result: { wrong: true } })
      );
      await closing;
      await flushAsync();

      await expect(ctx.storage.get(`pendingCommand/${correlationId!}`)).resolves.toMatchObject({
        state: 'done',
        error: 'CLI disconnected',
      });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'initial-write-disconnect'
        )
      ).toEqual([{ type: 'response', id: 'initial-write-disconnect', error: 'CLI disconnected' }]);

      await sendCliResponse(doInstance, cliWs, { id: correlationId!, result: { wrong: true } });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'initial-write-disconnect'
        )
      ).toHaveLength(1);
    });

    it('keeps an owner-change terminal outcome after the initial pending write settles', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const firstOwner = addCliSocket(mockCtx, 'cli-1');
      const nextOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, nextOwner, []);
      let resolveInitialPut: (() => void) | undefined;
      ctx.storage.put.mockImplementationOnce(
        (key, value) =>
          new Promise<void>(resolve => {
            resolveInitialPut = () => {
              ctx.storage.store.set(key, value);
              resolve();
            };
          })
      );

      await doInstance.webSocketMessage(
        webWs as never,
        JSON.stringify({
          type: 'command',
          id: 'initial-write-owner-change',
          command: 'send_message',
          sessionId: 's1',
        })
      );
      const correlationId = [
        ...(Reflect.get(doInstance, 'pendingInitialCommandWrites') as Set<string>),
      ][0];
      expect(correlationId).toBeDefined();
      webWs.send.mockClear();

      sendHeartbeat(doInstance, nextOwner, [makeSession('s1')]);
      await Promise.resolve();
      resolveInitialPut?.();
      await Promise.resolve();
      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId!)).toBe(true);
      void doInstance.webSocketMessage(
        firstOwner as never,
        JSON.stringify({ type: 'response', id: correlationId, result: { wrong: true } })
      );
      await flushAsync();

      const error = {
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      };
      await expect(ctx.storage.get(`pendingCommand/${correlationId!}`)).resolves.toMatchObject({
        state: 'done',
        error,
      });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'initial-write-owner-change'
        )
      ).toEqual([{ type: 'response', id: 'initial-write-owner-change', error }]);

      await sendCliResponse(doInstance, firstOwner, {
        id: correlationId!,
        result: { wrong: true },
      });
      expect(
        allSent(webWs).filter(
          message => message.type === 'response' && message.id === 'initial-write-owner-change'
        )
      ).toHaveLength(1);
    });

    it('catches a handleCliResponse storage-read failure at the waitUntil boundary', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'rehydrated-read-fail';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-rrf',
        originalId: 'original-rrf',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-rrf',
        expiresAt: now + 35_000,
        webConnectionId: 'web-rrf',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-rrf');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-rrf', 'busy', 'Session RRF')]);
      addWebSocket(mockCtx, 'web-rrf');

      ctx.storage.get.mockRejectedValueOnce(new Error('storage read failure'));

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      // The CLI response enters the rehydration path, getDurablePendingCommand
      // reads durable state and rejects. The waitUntil catch logs the error.
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      // The error must have been caught and logged, not a rejected waitUntil.
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to handle CLI response (non-fatal)',
        expect.objectContaining({
          correlationId,
          error: 'storage read failure',
        })
      );

      // The completedCorrelationIds marker must be clean (reservation was
      // set before the read and cleared on failure — the .catch at
      // waitUntil is the outer guard, but the internal marker reservation
      // must still clean up).
      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(false);
    });

    it('clears the rehydration reservation on a post-acquisition throw so a later retry is not blocked', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'mut-throw-retry';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-throw',
        originalId: 'original-throw',
        command: 'send_message',
        expectedOwnerConnectionId: undefined,
        targetConnectionId: 'cli-throw',
        expiresAt: now + 35_000,
        webConnectionId: 'web-throw',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-throw');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-throw', 'busy', 'Session Throw')]);
      const webWs = addWebSocket(mockCtx, 'web-throw');

      // Force boundDurableResult to throw on the first call so the outer
      // finally path exercises the reservation cleanup.
      const doAny = doInstance as unknown as { boundDurableResult: (r: unknown) => unknown };
      const originalBound = doAny.boundDurableResult;
      doAny.boundDurableResult = vi.fn().mockImplementationOnce(() => {
        throw new Error('forced boundDurableResult throw');
      });

      // First CLI response: enters the rehydration path, builds the in-memory
      // entry, then throws inside boundDurableResult. The outer finally must
      // clear the completedCorrelationIds reservation.
      webWs.send.mockClear();
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { ok: true },
      });

      const markers = Reflect.get(doInstance, 'completedCorrelationIds') as Set<string>;
      expect(markers.has(correlationId)).toBe(false);

      doAny.boundDurableResult = originalBound;

      // Second CLI response with the same correlationId: the rehydration path
      // must not be blocked by a stale marker. The entry is still 'pending'
      // so it must be processed normally.
      await sendCliResponse(doInstance, cliWs, {
        id: correlationId,
        result: { second: true },
      });

      const responses = allSent(webWs).filter(m => m.type === 'response');
      expect(responses).toHaveLength(1);
      expect(responses[0].id).toBe('original-throw');
      expect(responses[0].result).toEqual({ second: true });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).result).toEqual({ second: true });
    });

    it('delivers COMMAND_EXPIRED_ERROR to a live web socket when a durable entry expires', async () => {
      const { mockCtx, ctx } = setup();

      const pastTime = Date.now() - 10_000;
      const correlationId = 'expired-delivery';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-exp',
        originalId: 'expired-original',
        command: 'send_message',
        targetConnectionId: 'cli-exp',
        expiresAt: pastTime,
        webConnectionId: 'web-exp',
        state: 'pending' as const,
      });

      const doInstance2 = new UserConnectionDO(ctx as never, {} as never);

      const cliWs = addCliSocket(mockCtx, 'cli-exp');
      sendHeartbeat(doInstance2, cliWs, [makeSession('ses-exp', 'busy', 'Session Exp')]);
      // Web socket connects after the entry was created (simulates reattach).
      const webWs = addWebSocket(mockCtx, 'web-exp');

      await doInstance2.alarm();
      await flushAsync();

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'expired-original'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toEqual({
        source: 'relay',
        code: 'COMMAND_EXPIRED',
        message: 'Command expired',
      });

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
    });

    it('delivers CLI-disconnect error to a reattached web socket via finishDurablePendingCommands', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'disco-delivery';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-disco',
        originalId: 'disco-original',
        command: 'send_message',
        targetConnectionId: 'cli-disco',
        expiresAt: now + 35_000,
        webConnectionId: 'web-disco',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-disco');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-disco', 'busy', 'Session Disco')]);

      // Web socket connects after the entry was created (simulates reattach).
      const webWs = addWebSocket(mockCtx, 'web-disco');

      // Disconnect the CLI — finishDurablePendingCommands handles the
      // durable-only entries that were never in-memory.
      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);
      await flushAsync();

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'disco-original'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toBe('CLI disconnected');

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
      expect((entry as Record<string, unknown>).error).toBe('CLI disconnected');
    });

    it('does not deliver terminal response when no live web socket matches webConnectionId', async () => {
      const { mockCtx, ctx } = setup();

      const pastTime = Date.now() - 10_000;
      const correlationId = 'no-web-delivery';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-nwd',
        originalId: 'no-web-original',
        command: 'send_message',
        targetConnectionId: 'cli-nwd',
        expiresAt: pastTime,
        webConnectionId: 'web-missing',
        state: 'pending' as const,
      });

      const doInstance2 = new UserConnectionDO(ctx as never, {} as never);

      const cliWs = addCliSocket(mockCtx, 'cli-nwd');
      sendHeartbeat(doInstance2, cliWs, [makeSession('ses-nwd', 'busy', 'Session NWD')]);

      // Alarm must not throw — storage-only behavior when no socket matches.
      await doInstance2.alarm();
      await flushAsync();

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');
    });

    it('returns DURABLE_RESULT_TOO_LARGE on a mutationId retry of an oversized result', async () => {
      const { doInstance, mockCtx } = setup();

      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'oversized-mut',
        command: 'send_message',
        sessionId: 's1',
        mutationId: 'mut-oversized',
        data: { hello: 'world' },
      });
      await flushAsync();

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(1);
      const correlationId = cliCommands[0].id as string;
      webWs.send.mockClear();

      const oversized = createResultWithSerializedBytes(MAX_DURABLE_RESULT_BYTES + 1);
      await sendCliResponse(doInstance, cliWs, { id: correlationId, result: oversized });

      const live = parseSent(webWs) as { id: string; result: unknown };
      expect(live.id).toBe('oversized-mut');
      expect(live.result).toEqual(oversized);

      webWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'retry-mut',
        command: 'send_message',
        sessionId: 's1',
        mutationId: 'mut-oversized',
      });
      await flushAsync();

      const retry = parseSent(webWs) as { id: string; error?: unknown; result?: unknown };
      expect(retry.id).toBe('retry-mut');
      expect(retry.result).toBeUndefined();
      expect(retry.error).toEqual({
        source: 'relay',
        code: 'DURABLE_RESULT_TOO_LARGE',
        message: 'Result is too large to store for retries',
      });
    });

    it('persists durably before forwarding a default (non-mutationId) command to the CLI', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();

      const callOrder: string[] = [];
      const originalPut = ctx.storage.put;
      ctx.storage.put = vi.fn(async (...args: unknown[]) => {
        callOrder.push('put');
        return (originalPut as any)(...args);
      });
      const originalSend = cliWs.send;
      cliWs.send = vi.fn((...args: unknown[]) => {
        callOrder.push('send');
        return (originalSend as any).apply(cliWs, args);
      });

      await sendCommand(doInstance, webWs, {
        id: 'order-cmd',
        command: 'send_message',
        sessionId: 's1',
      });

      await flushAsync();

      expect(ctx.storage.put).toHaveBeenCalled();

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(1);
      expect(cliCommands[0]).toMatchObject({
        type: 'command',
        command: 'send_message',
        sessionId: 's1',
      });

      const putIdx = callOrder.indexOf('put');
      const sendIdx = callOrder.indexOf('send');
      expect(putIdx).toBeGreaterThanOrEqual(0);
      expect(sendIdx).toBeGreaterThanOrEqual(0);
      expect(putIdx).toBeLessThan(sendIdx);
    });

    it('delivers exactly one CLI-disconnect error when entry exists in both memory and durable storage', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      await sendCommand(doInstance, webWs, {
        id: 'race-disco',
        command: 'send_message',
        sessionId: 's1',
      });
      webWs.send.mockClear();

      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);
      await flushAsync();

      const errors = allSent(webWs).filter(m => m.type === 'response' && m.id === 'race-disco');
      expect(errors).toHaveLength(1);
      expect(errors[0].error).toBe('CLI disconnected');
    });

    it('delivers exactly one SESSION_OWNER_CHANGED error when entry exists in both memory and durable storage', async () => {
      const { doInstance, mockCtx } = setup();
      const firstOwner = addCliSocket(mockCtx, 'cli-1');
      const nextOwner = addCliSocket(mockCtx, 'cli-2');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, firstOwner, [makeSession('s1')]);
      sendHeartbeat(doInstance, nextOwner, []);
      firstOwner.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'race-owner',
        command: 'list_models',
        sessionId: 's1',
        connectionId: 'cli-1',
      });
      webWs.send.mockClear();

      sendHeartbeat(doInstance, nextOwner, [makeSession('s1')]);
      await flushAsync();

      const errors = allSent(webWs).filter(m => m.type === 'response' && m.id === 'race-owner');
      expect(errors).toHaveLength(1);
      expect(errors[0].error).toEqual({
        source: 'relay',
        code: 'SESSION_OWNER_CHANGED',
        message: 'Session owner changed',
      });
    });

    it('persists the durable entry before delivering to a reattached web socket in finishDurablePendingCommands', async () => {
      const { doInstance, mockCtx, ctx } = setup();

      const now = Date.now();
      const correlationId = 'disco-reorder';
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 'ses-reorder',
        originalId: 'reorder-original',
        command: 'send_message',
        targetConnectionId: 'cli-reorder',
        expiresAt: now + 35_000,
        webConnectionId: 'web-reorder',
        state: 'pending' as const,
      });

      const cliWs = addCliSocket(mockCtx, 'cli-reorder');
      sendHeartbeat(doInstance, cliWs, [makeSession('ses-reorder', 'busy', 'Session Reorder')]);
      const webWs = addWebSocket(mockCtx, 'web-reorder');

      const callOrder: string[] = [];
      const originalPut = ctx.storage.put;
      ctx.storage.put = vi.fn(async (...args: unknown[]) => {
        callOrder.push('put');
        return (originalPut as any)(...args);
      });
      const originalSend = webWs.send;
      webWs.send = vi.fn((...args: unknown[]) => {
        callOrder.push('send');
        return (originalSend as any).apply(webWs, args);
      });

      // Disconnect the CLI — finishDurablePendingCommands handles the
      // durable-only entry.
      mockCtx.removeSocket(cliWs);
      await disconnectCli(doInstance, cliWs);
      await flushAsync();

      const responses = allSent(webWs).filter(
        m => m.type === 'response' && m.id === 'reorder-original'
      );
      expect(responses).toHaveLength(1);
      expect(responses[0].error).toBe('CLI disconnected');

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>).state).toBe('done');

      const putIdx = callOrder.indexOf('put');
      const sendIdx = callOrder.indexOf('send');
      expect(putIdx).toBeGreaterThanOrEqual(0);
      expect(sendIdx).toBeGreaterThanOrEqual(0);
      expect(putIdx).toBeLessThan(sendIdx);
    });
  });

  describe('concurrent durable sweep fence', () => {
    it('expirePendingCommands sync sweep adds to completedCorrelationIds', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      vi.mocked(Date.now).mockReturnValue(now + 35_001);
      (doInstance as unknown as { expirePendingCommands(n: number): void }).expirePendingCommands(
        now + 35_001
      );

      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: { source: 'relay', code: 'COMMAND_EXPIRED', message: 'Command expired' },
      });

      // The correlationId must be in completedCorrelationIds so a concurrent
      // finishDurablePendingCommands does not double-deliver.
      const completed = (doInstance as unknown as { completedCorrelationIds: Set<string> })
        .completedCorrelationIds;
      expect(completed.has(correlationId)).toBe(true);
    });

    it('expirePendingCommands async sweep adds to completedCorrelationIds before delivery', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      vi.mocked(Date.now).mockReturnValue(now + 35_001);
      (doInstance as unknown as { expirePendingCommands(n: number): void }).expirePendingCommands(
        now + 35_001
      );

      await flushAsync();

      const entry = await ctx.storage.get(`pendingCommand/${correlationId}`);
      expect((entry as Record<string, unknown>)?.state).toBe('done');
    });

    it('finishDurablePendingCommands skips entries already in completedCorrelationIds', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      // Manually add to completedCorrelationIds (simulating an
      // expirePendingCommands sync sweep that ran first).
      (
        doInstance as unknown as { completedCorrelationIds: Set<string> }
      ).completedCorrelationIds.add(correlationId);

      await (
        doInstance as unknown as {
          finishDurablePendingCommands(
            matches: (e: unknown) => boolean,
            error: unknown,
            skipIds?: ReadonlySet<string>
          ): Promise<void>;
        }
      ).finishDurablePendingCommands(
        (e: unknown) => (e as Record<string, unknown>).state === 'pending',
        'CLI disconnected',
        new Set()
      );

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-1');
      expect(responses).toHaveLength(0);
    });

    it('expirePendingCommands sync sweep skips entry already reserved in completedCorrelationIds', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      // Manually add to completedCorrelationIds (simulating a concurrent
      // finishDurablePendingCommands that reserved the id first).
      (
        doInstance as unknown as { completedCorrelationIds: Set<string> }
      ).completedCorrelationIds.add(correlationId);

      vi.mocked(Date.now).mockReturnValue(now + 35_001);
      (doInstance as unknown as { expirePendingCommands(n: number): void }).expirePendingCommands(
        now + 35_001
      );

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-1');
      expect(responses).toHaveLength(0);
    });

    it('expirePendingCommands async sweep skips durable entry already reserved in completedCorrelationIds', async () => {
      const now = 1_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      const correlationId = getCorrelationId(cliWs);
      webWs.send.mockClear();

      // Manually add to completedCorrelationIds (simulating a concurrent
      // finishDurablePendingCommands that reserved the id first).
      (
        doInstance as unknown as { completedCorrelationIds: Set<string> }
      ).completedCorrelationIds.add(correlationId);

      vi.mocked(Date.now).mockReturnValue(now + 35_001);
      (doInstance as unknown as { expirePendingCommands(n: number): void }).expirePendingCommands(
        now + 35_001
      );

      await flushAsync();

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-1');
      expect(responses).toHaveLength(0);
    });
  });

  describe('rejected initial write cleanup', () => {
    it('cleans terminalDuringInitialWrite and completedCorrelationIds when initial write rejects', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();

      const originalPut = ctx.storage.put;
      let initialWriteRejected = false;
      ctx.storage.put = vi.fn(async (...args: unknown[]) => {
        if (!initialWriteRejected) {
          initialWriteRejected = true;
          throw new Error('simulated write failure');
        }
        return (originalPut as any)(...args);
      });

      // Send a command — dispatchWebCommandSync triggers the initial write
      // inside waitUntil. Do NOT auto-flush yet.
      const msg = JSON.stringify({
        type: 'command',
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      void doInstance.webSocketMessage(webWs as never, msg);

      await flushAsync();

      const cliCommands = allSent(cliWs).filter(m => m.type === 'command');
      expect(cliCommands).toHaveLength(0);

      expect(webWs.send).not.toHaveBeenCalled();
    });

    it('cleans terminalDuringInitialWrite when initial write fails after a terminal stash', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();

      let _resolveInitialWrite: (() => void) | undefined;
      let rejectInitialWrite: ((err: Error) => void) | undefined;
      const initialWritePromise = new Promise<void>((resolve, reject) => {
        _resolveInitialWrite = resolve;
        rejectInitialWrite = reject;
      });

      let initialWriteCalled = false;
      const originalPut = ctx.storage.put;
      ctx.storage.put = vi.fn(async (...args: unknown[]) => {
        if (!initialWriteCalled) {
          initialWriteCalled = true;
          return initialWritePromise;
        }
        return (originalPut as any)(...args);
      });

      const msg = JSON.stringify({
        type: 'command',
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      void doInstance.webSocketMessage(webWs as never, msg);

      await flushAsync();

      // Now disconnect the CLI. failPendingCommandsForSocket finds the
      // entry in pendingCommands and stashes a terminal in
      // terminalDuringInitialWrite because the initial write is still pending.
      mockCtx.removeSocket(cliWs);
      const disconnectPromise = disconnectCli(doInstance, cliWs);

      await flushAsync();

      const terminalStash = (
        doInstance as unknown as {
          terminalDuringInitialWrite: Map<string, unknown>;
        }
      ).terminalDuringInitialWrite;
      expect(terminalStash.size).toBe(1);

      rejectInitialWrite!(new Error('simulated write failure'));

      await disconnectPromise;
      await flushAsync();

      expect(terminalStash.size).toBe(0);
    });

    it('.finally does not clear completedCorrelationIds when expirePendingCommands already removed the entry', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();

      let resolveInitialWrite: (() => void) | undefined;
      const initialWritePromise = new Promise<void>(resolve => {
        resolveInitialWrite = resolve;
      });

      let initialWriteCalled = false;
      const originalPut = ctx.storage.put;
      ctx.storage.put = vi.fn(async (...args: unknown[]) => {
        if (!initialWriteCalled) {
          initialWriteCalled = true;
          return initialWritePromise;
        }
        return (originalPut as any)(...args);
      });

      const msg = JSON.stringify({
        type: 'command',
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });
      void doInstance.webSocketMessage(webWs as never, msg);
      await flushAsync();

      const completed = (doInstance as unknown as { completedCorrelationIds: Set<string> })
        .completedCorrelationIds;
      const pendingCommands = (
        doInstance as unknown as {
          pendingCommands: Map<string, unknown>;
        }
      ).pendingCommands;
      const correlationIds = [...pendingCommands.keys()];
      expect(correlationIds).toHaveLength(1);
      const correlationId = correlationIds[0]!;

      // Simulate expiry: remove from pendingCommands and add to completedCorrelationIds.
      pendingCommands.delete(correlationId);
      completed.add(correlationId);

      // Now resolve the initial write. The .then runs (no terminal stash),
      // then .finally runs. The .finally must NOT clear completedCorrelationIds
      // because the entry is no longer in pendingCommands (was handled by expiry).
      resolveInitialWrite!();
      await flushAsync();

      // completedCorrelationIds must still contain the correlationId because
      // the expiry path owns cleanup (via the async durable sweep).
      expect(completed.has(correlationId)).toBe(true);
    });
  });

  describe('concurrent sweep stale-snapshot claim gate', () => {
    it('a stale list snapshot cannot pass through an awaited put after another sweep delivered', async () => {
      const { doInstance, mockCtx, ctx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);

      const correlationId = 'corr-sweep-gate';
      const now = 3_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      // Insert an expired durable-only pending entry (not in-memory).
      await ctx.storage.put(`pendingCommand/${correlationId}`, {
        sessionId: 's1',
        originalId: 'cmd-gate',
        command: 'send_message',
        expectedOwnerConnectionId: 'cli-1',
        targetConnectionId: 'cli-1',
        expiresAt: now - 1,
        webConnectionId: 'web-1',
        state: 'pending',
      });

      cliWs.send.mockClear();
      webWs.send.mockClear();

      // Override storage.list: the second call returns a stale snapshot that
      // still shows the entry as 'pending', simulating a snapshot captured
      // before the first sweep's storage.put completed.
      const realList = ctx.storage.list;
      let callCount = 0;
      ctx.storage.list = vi.fn(async (opts?: { prefix?: string }) => {
        callCount++;
        if (callCount === 1) {
          return realList(opts);
        }
        const staleMap = new Map<string, unknown>();
        staleMap.set(`pendingCommand/${correlationId}`, {
          sessionId: 's1',
          originalId: 'cmd-gate',
          command: 'send_message',
          expectedOwnerConnectionId: 'cli-1',
          targetConnectionId: 'cli-1',
          expiresAt: now - 1,
          webConnectionId: 'web-1',
          state: 'pending',
        });
        return staleMap as Awaited<ReturnType<typeof realList>>;
      });

      // First sweep: expirePendingCommands (via alarm) claims and delivers.
      await doInstance.alarm();
      await flushAsync();

      // Second sweep: finishDurablePendingCommands (via owner change) sees
      // the stale snapshot but the claim gate prevents double delivery.
      const cli2 = addCliSocket(mockCtx, 'cli-2');
      sendHeartbeat(doInstance, cli2, [makeSession('s1')]);
      await flushAsync();

      const responses = allSent(webWs).filter(m => m.type === 'response' && m.id === 'cmd-gate');
      expect(responses).toHaveLength(1);
      expect(responses[0]).toEqual({
        type: 'response',
        id: 'cmd-gate',
        error: {
          source: 'relay',
          code: 'COMMAND_EXPIRED',
          message: 'Command expired',
        },
      });
    });
  });

  describe('command and subscribe access recheck', () => {
    it('rejects a command on an inaccessible org session without forwarding', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce(null);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });

      expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        { kiloUserId: 'usr_1', kiloSessionId: 's1' }
      );
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_ACCESS_DENIED',
          message: 'You no longer have access to this session',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('forwards a command on an accessible personal session', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce({
        kiloSessionId: 's1',
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
      });

      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toMatchObject({
        type: 'command',
        command: 'send_message',
        sessionId: 's1',
      });
    });

    it('enforces session access when envelope sessionId is omitted and data.sessionID targets an inaccessible session', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce(null);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        connectionId: 'cli-1',
        data: { sessionID: 's1', parts: [{ type: 'text', text: 'hello' }] },
      });

      expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        { kiloUserId: 'usr_1', kiloSessionId: 's1' }
      );
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_ACCESS_DENIED',
          message: 'You no longer have access to this session',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'data.sessionId', data: { sessionId: 's1' } },
      { label: 'data.session_id', data: { session_id: 's1' } },
      { label: 'nested payload sessionID', data: { payload: { sessionID: 's1' } } },
    ])(
      'enforces session access when envelope sessionId is omitted and $label targets an inaccessible session',
      async ({ data }) => {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1');
        const webWs = addWebSocket(mockCtx, 'web-1');

        sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
        cliWs.send.mockClear();
        webWs.send.mockClear();
        sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce(null);

        await sendCommand(doInstance, webWs, {
          id: 'cmd-1',
          command: 'send_message',
          connectionId: 'cli-1',
          data,
        });

        expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledWith(
          expect.anything(),
          { kiloUserId: 'usr_1', kiloSessionId: 's1' }
        );
        expect(parseSent(webWs)).toEqual({
          type: 'response',
          id: 'cmd-1',
          error: {
            source: 'relay',
            code: 'SESSION_ACCESS_DENIED',
            message: 'You no longer have access to this session',
          },
        });
        expect(cliWs.send).not.toHaveBeenCalled();
      }
    );

    it('forwards an authorized command whose session ID is supplied only in data.sessionID with normalized envelope sessionId', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce({
        kiloSessionId: 's1',
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        data: { sessionID: 's1', parts: [{ type: 'text', text: 'hello' }] },
      });

      expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        { kiloUserId: 'usr_1', kiloSessionId: 's1' }
      );
      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toMatchObject({
        type: 'command',
        command: 'send_message',
        sessionId: 's1',
        data: { sessionID: 's1', parts: [{ type: 'text', text: 'hello' }] },
      });
    });

    it('rejects a command immediately when envelope sessionId disagrees with data.sessionID', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockClear();

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { sessionID: 's2', parts: [{ type: 'text', text: 'hello' }] },
      });

      expect(sessionAccessMocks.resolveAccessibleKiloSession).not.toHaveBeenCalled();
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'INVALID_COMMAND',
          message: 'Invalid command',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('rejects a command immediately when multiple payload session ID fields disagree or are malformed', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1'), makeSession('s2')]);

      const badPayloads: Array<{ sessionId?: string; data?: unknown }> = [
        { data: { sessionID: 's1', sessionId: 's2' } },
        { sessionId: '', data: { sessionID: 's1' } },
        { sessionId: 's1', data: { sessionID: '' } },
        { sessionId: 's1', data: { sessionID: 123 } },
        { sessionId: 's1', data: { nested: { sessionID: 's2' } } },
      ];

      for (const [index, payload] of badPayloads.entries()) {
        cliWs.send.mockClear();
        webWs.send.mockClear();
        sessionAccessMocks.resolveAccessibleKiloSession.mockClear();

        await sendCommand(doInstance, webWs, {
          id: `cmd-bad-${index}`,
          command: 'send_message',
          ...payload,
        });

        expect(sessionAccessMocks.resolveAccessibleKiloSession).not.toHaveBeenCalled();
        expect(parseSent(webWs)).toEqual({
          type: 'response',
          id: `cmd-bad-${index}`,
          error: {
            source: 'relay',
            code: 'INVALID_COMMAND',
            message: 'Invalid command',
          },
        });
        expect(cliWs.send).not.toHaveBeenCalled();
      }
    });

    it('forwards a valid authorized command when envelope sessionId matches data.sessionID', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce({
        kiloSessionId: 's1',
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'send_message',
        sessionId: 's1',
        connectionId: 'cli-1',
        data: { sessionID: 's1', parts: [{ type: 'text', text: 'hello' }] },
      });

      expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        { kiloUserId: 'usr_1', kiloSessionId: 's1' }
      );
      expect(cliWs.send).toHaveBeenCalledTimes(1);
      expect(parseSent(cliWs)).toMatchObject({
        type: 'command',
        command: 'send_message',
        sessionId: 's1',
        data: { sessionID: 's1', parts: [{ type: 'text', text: 'hello' }] },
      });
    });

    it('rejects every session-scoped command when both envelope and payload omit a session ID', async () => {
      const sessionScopedCommands = [...ALLOWED_VIEWER_COMMANDS].filter(
        command => !CONNECTION_SCOPED_VIEWER_COMMANDS.has(command)
      );
      expect(sessionScopedCommands.length).toBeGreaterThan(0);

      for (const command of sessionScopedCommands) {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1');
        const webWs = addWebSocket(mockCtx, 'web-1');

        sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
        cliWs.send.mockClear();
        webWs.send.mockClear();
        sessionAccessMocks.resolveAccessibleKiloSession.mockClear();

        await sendCommand(doInstance, webWs, {
          id: `cmd-${command}`,
          command,
          connectionId: 'cli-1',
          data: command === 'exit_cli' ? { protocolVersion: 1 } : {},
        });

        expect(sessionAccessMocks.resolveAccessibleKiloSession).not.toHaveBeenCalled();
        expect(parseSent(webWs)).toEqual({
          type: 'response',
          id: `cmd-${command}`,
          error: {
            source: 'relay',
            code: 'INVALID_COMMAND',
            message: 'Invalid command',
          },
        });
        expect(cliWs.send).not.toHaveBeenCalled();
      }
    });

    it('still enforces session access on connection-scoped commands when payload data references a session ID', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      webWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce(null);

      await sendCommand(doInstance, webWs, {
        id: 'cmd-1',
        command: 'list_models',
        connectionId: 'cli-1',
        data: { protocolVersion: 1, sessionID: 's1' },
      });

      expect(sessionAccessMocks.resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        { kiloUserId: 'usr_1', kiloSessionId: 's1' }
      );
      expect(parseSent(webWs)).toEqual({
        type: 'response',
        id: 'cmd-1',
        error: {
          source: 'relay',
          code: 'SESSION_ACCESS_DENIED',
          message: 'You no longer have access to this session',
        },
      });
      expect(cliWs.send).not.toHaveBeenCalled();
    });

    it('allows genuinely sessionless connection-scoped commands without running session access check', async () => {
      for (const command of CONNECTION_SCOPED_VIEWER_COMMANDS) {
        const { doInstance, mockCtx } = setup();
        const cliWs = addCliSocket(mockCtx, 'cli-1');
        const webWs = addWebSocket(mockCtx, 'web-1');

        sendHeartbeat(doInstance, cliWs, []);
        cliWs.send.mockClear();
        webWs.send.mockClear();
        sessionAccessMocks.resolveAccessibleKiloSession.mockClear();

        await sendCommand(doInstance, webWs, {
          id: `cmd-${command}`,
          command,
          connectionId: 'cli-1',
          data: { protocolVersion: 1 },
        });

        expect(sessionAccessMocks.resolveAccessibleKiloSession).not.toHaveBeenCalled();
        expect(cliWs.send).toHaveBeenCalledTimes(1);
        expect(parseSent(cliWs)).toMatchObject({
          type: 'command',
          command,
          data: { protocolVersion: 1 },
        });
      }
    });

    it('does not tell the CLI to forward events when a subscribe loses org access', async () => {
      const { doInstance, mockCtx } = setup();
      const cliWs = addCliSocket(mockCtx, 'cli-1');
      const webWs = addWebSocket(mockCtx, 'web-1');

      sendHeartbeat(doInstance, cliWs, [makeSession('s1')]);
      cliWs.send.mockClear();
      sessionAccessMocks.resolveAccessibleKiloSession.mockResolvedValueOnce(null);

      await sendSubscribe(doInstance, webWs, 's1');

      expect(cliWs.send).not.toHaveBeenCalled();
    });
  });
});

describe('closeViewerSockets', () => {
  it('closes every web socket and returns the count', () => {
    const { doInstance, mockCtx } = setup();
    const web1 = addWebSocket(mockCtx, 'web-1');
    const web2 = addWebSocket(mockCtx, 'web-2');
    const cli = addCliSocket(mockCtx, 'cli-1');

    const closed = doInstance.closeViewerSockets();

    expect(closed).toBe(2);
    expect(web1.close).toHaveBeenCalledWith(1000, 'session access revoked');
    expect(web2.close).toHaveBeenCalledWith(1000, 'session access revoked');
    expect(cli.close).not.toHaveBeenCalled();
  });

  it('does not close non-web sockets', () => {
    const { doInstance, mockCtx } = setup();
    const cli1 = addCliSocket(mockCtx, 'cli-1');
    const cli2 = addCliSocket(mockCtx, 'cli-2');

    const closed = doInstance.closeViewerSockets();

    expect(closed).toBe(0);
    expect(cli1.close).not.toHaveBeenCalled();
    expect(cli2.close).not.toHaveBeenCalled();
  });
});

describe('closeDeviceSockets', () => {
  it('closes web and CLI sockets authenticated by the revoked session only', () => {
    const { doInstance, mockCtx } = setup();
    const webRevoked = addWebSocket(
      mockCtx,
      'web-revoked',
      [],
      'usr_1',
      '11111111-1111-4111-8111-111111111111'
    );
    const cliRevoked = addCliSocket(
      mockCtx,
      'cli-revoked',
      [],
      undefined,
      'usr_1',
      '11111111-1111-4111-8111-111111111111'
    );
    const webOther = addWebSocket(
      mockCtx,
      'web-other',
      [],
      'usr_1',
      '22222222-2222-4222-8222-222222222222'
    );
    const legacyWeb = addWebSocket(mockCtx, 'web-legacy');

    const closed = doInstance.closeDeviceSockets('11111111-1111-4111-8111-111111111111');

    expect(closed).toBe(2);
    expect(webRevoked.close).toHaveBeenCalledWith(1000, 'device session revoked');
    expect(cliRevoked.close).toHaveBeenCalledWith(1000, 'device session revoked');
    expect(webOther.close).not.toHaveBeenCalled();
    expect(legacyWeb.close).not.toHaveBeenCalled();
  });

  it('closeAllSockets closes web, CLI and legacy sockets', () => {
    const { doInstance, mockCtx } = setup();
    const web = addWebSocket(mockCtx, 'web-1', [], 'usr_1', '11111111-1111-4111-8111-111111111111');
    const cli = addCliSocket(
      mockCtx,
      'cli-1',
      [],
      undefined,
      'usr_1',
      '22222222-2222-4222-8222-222222222222'
    );
    const legacy = addCliSocket(mockCtx, 'cli-legacy');

    expect(doInstance.closeAllSockets()).toBe(3);
    expect(web.close).toHaveBeenCalledWith(1000, 'device session revoked');
    expect(cli.close).toHaveBeenCalledWith(1000, 'device session revoked');
    expect(legacy.close).toHaveBeenCalledWith(1000, 'device session revoked');
  });
});

describe('device socket admission ordering', () => {
  it.each(['web', 'cli'])(
    'does not attach an in-flight %s upgrade after the device closes',
    async role => {
      const { doInstance, mockCtx } = setup(databaseEnv());
      const deviceSessionId = crypto.randomUUID();
      const started = Promise.withResolvers<void>();
      const lookup = Promise.withResolvers<{ id: string }[]>();
      vi.mocked(getWorkerDb).mockReturnValueOnce({
        select: () => ({
          from: () => ({
            where: () => ({
              limit: () => {
                started.resolve();
                return lookup.promise;
              },
            }),
          }),
        }),
      } as never);
      const server = { ...createMockWs(), accept: vi.fn() };
      vi.stubGlobal(
        'WebSocketPair',
        class {
          0 = createMockWs();
          1 = server;
        }
      );
      vi.stubGlobal(
        'Response',
        class {
          status: number;
          constructor(_body: unknown, init: ResponseInit) {
            this.status = init.status ?? 200;
          }
        }
      );
      try {
        const response = doInstance.fetch(
          new Request(
            `https://internal/${role}?kiloUserId=user-1&deviceSessionId=${deviceSessionId}`,
            { headers: { Upgrade: 'websocket' } }
          )
        );
        await started.promise;
        expect(doInstance.closeDeviceSockets(deviceSessionId)).toBe(0);
        lookup.resolve([{ id: deviceSessionId }]);
        expect((await response).status).toBe(role === 'web' ? 401 : 101);
        expect(mockCtx.build().getWebSockets()).toHaveLength(0);
        if (role === 'cli') expect(server.close).toHaveBeenCalledWith(4401, 'unauthorized');
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );
});

it.each(['web', 'cli'])(
  'refuses a new %s upgrade after a positive read and completed close',
  async role => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    const deviceSessionId = crypto.randomUUID();
    const server = { ...createMockWs(), accept: vi.fn() };
    const limit = vi
      .fn<() => Promise<{ id: string }[]>>()
      .mockResolvedValueOnce([{ id: deviceSessionId }])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('fixture unavailable'));
    vi.mocked(getWorkerDb).mockReturnValue({
      select: () => ({ from: () => ({ where: () => ({ limit }) }) }),
    } as never);
    vi.stubGlobal(
      'WebSocketPair',
      class {
        0 = createMockWs();
        1 = server;
      }
    );
    vi.stubGlobal(
      'Response',
      class {
        status: number;
        constructor(_body: unknown, init: ResponseInit) {
          this.status = init.status ?? 200;
        }
      }
    );
    const upgrade = (connectionId: string) =>
      doInstance.fetch(
        new Request(
          `https://internal/${role}?connectionId=${connectionId}&kiloUserId=user-1&deviceSessionId=${deviceSessionId}`,
          { headers: { Upgrade: 'websocket' } }
        )
      );
    try {
      expect((await upgrade('before')).status).toBe(101);
      expect(doInstance.closeDeviceSockets(deviceSessionId)).toBe(1);
      expect(server.close).toHaveBeenCalledWith(1000, 'device session revoked');
      expect((await upgrade('after')).status).toBe(role === 'web' ? 401 : 101);
      if (role === 'cli') expect(server.close).toHaveBeenCalledWith(4401, 'unauthorized');
      expect((await upgrade('outage')).status).toBe(503);
      expect(mockCtx.build().getWebSockets()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      vi.mocked(getWorkerDb).mockReset();
    }
  }
);

it('replaces an empty CLI connectionId query parameter with a generated UUID so it survives hibernation', async () => {
  const env = databaseEnv();
  const { doInstance, mockCtx } = setup(env);
  const server = { ...createMockWs(), accept: vi.fn() };
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = createMockWs();
      1 = server;
    }
  );
  vi.stubGlobal(
    'Response',
    class {
      status: number;
      constructor(_body: unknown, init: ResponseInit) {
        this.status = init.status ?? 200;
      }
    }
  );
  try {
    const res = await doInstance.fetch(
      new Request('https://internal/cli?connectionId=&kiloUserId=user-1', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(res.status).toBe(101);
    const attachment = server.deserializeAttachment() as { connectionId?: string } | null;
    expect(typeof attachment?.connectionId).toBe('string');
    expect((attachment?.connectionId ?? '').length).toBeGreaterThan(0);

    // Reconstruct a fresh DO instance over the same hibernated socket and confirm it is not evicted.
    const woken = new UserConnectionDO(mockCtx.build() as never, env as never);
    expect(woken.getActiveSessions()).toEqual([]);
    expect(server.close).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('shared session grant validation', () => {
  function stubUpgradePair() {
    const server = { ...createMockWs(), accept: vi.fn() };
    vi.stubGlobal(
      'WebSocketPair',
      class {
        0 = createMockWs();
        1 = server;
      }
    );
    vi.stubGlobal(
      'Response',
      class {
        status: number;
        constructor(_body: unknown, init: ResponseInit) {
          this.status = init.status ?? 200;
        }
      }
    );
    return server;
  }

  it('refuses malformed CLI relay headers and accepts the legacy millisecond wire shape', async () => {
    const env = databaseEnv();
    const { doInstance, mockCtx } = setup(env);
    const server = stubUpgradePair();
    const now = Math.floor(Date.now() / 1000);
    const base = {
      sid: crypto.randomUUID(),
      kid: 'uts-token-00',
      issuedAt: now,
      expiresAt: (now + 60) * 1000,
      personal: true,
    };
    try {
      for (const grant of [
        { ...base, sid: 'sid-1' },
        { ...base, issuedAt: 0 },
        { ...base, expiresAt: 0 },
      ]) {
        const rejected = await doInstance.fetch(
          new Request('https://internal/cli?connectionId=c1&kiloUserId=user-1', {
            headers: {
              Upgrade: 'websocket',
              [CLI_RELAY_GRANT_HEADER]: JSON.stringify(grant),
            },
          })
        );
        expect(rejected.status).toBe(401);
      }
      expect(mockCtx.sockets).toHaveLength(0);

      const accepted = await doInstance.fetch(
        new Request('https://internal/cli?connectionId=c1&kiloUserId=user-1', {
          headers: {
            Upgrade: 'websocket',
            [CLI_RELAY_GRANT_HEADER]: JSON.stringify(base),
          },
        })
      );
      expect(accepted.status).toBe(101);
      expect(mockCtx.sockets).toHaveLength(1);
      const attachment = server.deserializeAttachment() as {
        grant?: { expiresAt?: number };
      } | null;
      expect(attachment?.grant?.expiresAt).toBe(base.expiresAt);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['non-uuid sid', 'not-a-uuid', 9_999_999_999],
    ['zero expiry', crypto.randomUUID(), 0],
  ])('refuses a malformed web socket query grant: %s', async (_name, sid, sessionExpiresAt) => {
    const { doInstance, mockCtx } = setup(databaseEnv());
    stubUpgradePair();
    try {
      const now = Math.floor(Date.now() / 1000);
      const rejected = await doInstance.fetch(
        new Request(
          `https://internal/web?connectionId=w1&kiloUserId=user-1&sessionSub=user-1&sessionIssuedAt=${now}&sessionConfirmedAt=${Date.now()}&sessionSid=${sid}&sessionExpiresAt=${sessionExpiresAt}`,
          { headers: { Upgrade: 'websocket' } }
        )
      );
      expect(rejected.status).toBe(401);
      expect(mockCtx.sockets).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('evicts a hibernated CLI attachment with a malformed grant', async () => {
    const overrides: Array<{ sid?: string; expiresAt?: number }> = [
      { sid: 'sid-1' },
      { expiresAt: 0 },
    ];
    for (const override of overrides) {
      const { doInstance, mockCtx } = setup(databaseEnv());
      const now = Math.floor(Date.now() / 1000);
      const cli = createMockWs(['cli', 'uts-cli'], {
        role: 'cli',
        connectionId: 'malformed-cli',
        sessions: [],
        grant: {
          sid: crypto.randomUUID(),
          kid: 'uts-token-00',
          issuedAt: now,
          expiresAt: (now + 60) * 1000,
          personal: true,
          ...override,
        },
      });
      mockCtx.addSocket(cli);
      await doInstance.webSocketMessage(cli as never, '{}');
      expect(cli.close).toHaveBeenCalledWith(1011, 'corrupt attachment');
    }
  });
});
