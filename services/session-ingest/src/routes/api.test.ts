import {
  cli_session_retirements,
  cloud_agent_worktrees,
  kilocode_users,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import { createHash } from 'node:crypto';
import { SESSION_DELETE_ATTEMPT_ID_HEADER } from '@kilocode/worker-utils/session-delete-attempt';
import { testSts } from '../sts-test-fixture';
import { DrizzleQueryError, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  getSessionShareExpiresAt,
  sessionShareDurationSchema,
} from '@kilocode/session-ingest-contracts';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

import {
  api,
  MAX_HISTORY_CONTRACT_ISSUES,
  summarizeHistoryContractIssues,
  SESSION_DELETE_CLEANUP_BUDGET_MS,
  SESSION_DELETE_CONFIRM_BUDGET_MS,
} from './api';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {},
}));
vi.mock('cloudflare:durable-objects', () => ({
  retryable: (run: unknown) => run,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
  SHARE_INFO_TOO_LARGE_ERROR: 'Share snapshot is too large',
}));

vi.mock('../dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(),
}));

vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

vi.mock('../ingest/metadata', () => ({
  applyMetadataChanges: vi.fn(async () => undefined),
}));

vi.mock('../services/session-access', () => ({
  resolveAccessibleKiloSession: vi.fn(),
  verifyVerifiedKiloSessionAccess: vi.fn(),
  provePersonalDiffUpload: vi.fn(async () => undefined),
}));

const tombstoneSessionSyncMock = vi.hoisted(() => vi.fn());
vi.mock('../services/session-sync-hosted-lifecycle', async importOriginal => ({
  ...(await importOriginal<typeof HostedLifecycleModule>()),
  tombstoneSessionSyncSession: tombstoneSessionSyncMock,
}));

const { TEST_STAGING_MAX_BYTES } = vi.hoisted(() => ({ TEST_STAGING_MAX_BYTES: 8 * 1024 * 1024 }));

// Real limit constants, except the staging ceiling: an 8 MiB test value
// covers the declared cases, so the limit fixtures stay small.
vi.mock('../util/ingest-limits', async importOriginal => {
  const actual = await importOriginal<typeof IngestLimitsModule>();
  return { ...actual, STAGING_MAX_BYTES: TEST_STAGING_MAX_BYTES };
});

import { getWorkerDb } from '@kilocode/db/client';
import { MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH } from '@kilocode/session-ingest-contracts';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { logUnhandledRequestFailure } from '../app';
import type { TicketMintCorrelation, TicketMintRequest } from '../dos/connection-ticket-do';
import type * as IngestLimitsModule from '../util/ingest-limits';
import type * as HostedLifecycleModule from '../services/session-sync-hosted-lifecycle';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { applyMetadataChanges } from '../ingest/metadata';
import { notifyUserSessionEvent } from '../session-events';
import { resolveAccessibleKiloSession } from '../services/session-access';
import { verifySessionShareToken } from '../services/session-share-token';
import type * as SessionAccessModule from '../services/session-access';
import type * as SessionEvents from '../session-events';

vi.mock('../session-events', async importOriginal => {
  const actual = await importOriginal<typeof SessionEvents>();
  return {
    ...actual,
    notifyUserSessionEvent: vi.fn(),
  };
});

type HyperdriveBinding = { connectionString: string };

type TestBindings = {
  HYPERDRIVE: HyperdriveBinding;
  SESSION_INGEST_R2: { put: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
  INGEST_QUEUE: { send: ReturnType<typeof vi.fn> };
  NOTIFICATIONS: {
    sendSessionReadyNotification: ReturnType<typeof vi.fn>;
    sendCloudAgentSessionNotification: ReturnType<typeof vi.fn>;
  };
  CONNECTION_TICKET_DO: {
    get: ReturnType<typeof vi.fn>;
    idFromName: ReturnType<typeof vi.fn>;
  };
  DIRECT_INGEST_MAX_BYTES: string;
  STS: ReturnType<typeof testSts>;
  STS_BROKER_CALLER_HMAC_KEY?: string;
  SESSION_SHARE_TOKEN_MIN_IAT: string;
  STS_ENVIRONMENT?: string;
  SESSION_SYNC?: Fetcher;
};

function makeTestEnv(overrides: Partial<TestBindings> = {}): TestBindings {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    SESSION_INGEST_R2: {
      put: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    },
    INGEST_QUEUE: { send: vi.fn(async () => undefined) },
    NOTIFICATIONS: {
      sendSessionReadyNotification: vi.fn(async () => ({ dispatched: true })),
      sendCloudAgentSessionNotification: vi.fn(async () => ({ dispatched: true })),
    },
    CONNECTION_TICKET_DO: {
      get: vi.fn(),
      idFromName: vi.fn(),
    },
    DIRECT_INGEST_MAX_BYTES: '4194304',
    STS: testSts({
      SESSION_SHARE_JWT_SECRET: 'session-share-secret-for-tests-32-bytes',
      NEXTAUTH_SECRET: 'next-auth-secret-for-tests-32-bytes',
    }),
    SESSION_SHARE_TOKEN_MIN_IAT: '0',
    ...overrides,
  };
}

function makeApiApp(options?: {
  deletionAudience?: boolean;
  internalAssertion?: boolean;
  userBearer?: 'uts';
  deviceSessionId?: string;
  runtimeSession?: { rootSessionId: string; organizationId: string | null };
  legacyOrganizationId?: string;
  legacyInteractive?: boolean;
  legacySsoOrganizationId?: string;
  utsSession?: { sid: string; issuedAt: number; expiresAt: number; kid?: string };
  ticketSession?: {
    sub: string;
    sid: string;
    issuedAt: number;
    expiresAt: number;
    confirmedAt: number;
    kid?: string;
  };
  grantSsoAuthenticated?: boolean;
  grantSsoOrganizationId?: string;
  utsUploadOrganizationId?: string | null;
  reportUnhandledFailures?: boolean;
}) {
  const app = new Hono<{
    Bindings: TestBindings;
    Variables: {
      user_id: string;
      deletionAudience?: boolean;
      internalAssertion?: boolean;
      userBearer?: 'uts';
      device_session_id?: string;
      runtimeSession?: { rootSessionId: string; organizationId: string | null };
      legacyOrganizationId?: string;
      legacyInteractive?: boolean;
      legacySsoOrganizationId?: string;
      utsSession?: { sid: string; issuedAt: number; expiresAt: number; kid?: string };
      ticketSession?: {
        sub: string;
        sid: string;
        issuedAt: number;
        expiresAt: number;
        confirmedAt: number;
        kid?: string;
      };
      grantSsoAuthenticated?: boolean;
      grantSsoOrganizationId?: string;
      utsUploadOrganizationId?: string | null;
    };
  }>();
  app.use('*', async (c, next) => {
    c.set('user_id', 'usr_test');
    c.set('device_session_id', options?.deviceSessionId);
    c.set('deletionAudience', options?.deletionAudience === true);
    if (options?.userBearer) c.set('userBearer', options.userBearer);
    if (options?.internalAssertion === true) c.set('internalAssertion', true);
    if (options?.runtimeSession) c.set('runtimeSession', options.runtimeSession);
    if (options?.legacyOrganizationId !== undefined) {
      c.set('legacyOrganizationId', options.legacyOrganizationId);
    }
    if (options?.legacyInteractive !== undefined) {
      c.set('legacyInteractive', options.legacyInteractive);
    }
    if (options?.legacySsoOrganizationId !== undefined) {
      c.set('legacySsoOrganizationId', options.legacySsoOrganizationId);
    }
    if (options?.utsSession !== undefined) c.set('utsSession', options.utsSession);
    if (options?.ticketSession !== undefined) c.set('ticketSession', options.ticketSession);
    if (options?.grantSsoAuthenticated !== undefined) {
      c.set('grantSsoAuthenticated', options.grantSsoAuthenticated);
    }
    if (options?.grantSsoOrganizationId !== undefined) {
      c.set('grantSsoOrganizationId', options.grantSsoOrganizationId);
    }
    if (options?.utsUploadOrganizationId !== undefined) {
      c.set('utsUploadOrganizationId', options.utsUploadOrganizationId);
    }
    await next();
  });
  app.route('/', api);
  if (options?.reportUnhandledFailures === true) {
    app.onError((error, c) => {
      logUnhandledRequestFailure(error, { method: c.req.method, routePath: c.req.routePath });
      return c.text('Internal Server Error', 500);
    });
  }
  return app;
}

function ingestRequest(
  body: string,
  contentLength = new TextEncoder().encode(body).byteLength,
  headers: Record<string, string> = {}
) {
  return new Request('http://local/session/ses_12345678901234567890123456/ingest?v=1', {
    method: 'POST',
    headers: { 'content-length': String(contentLength), ...headers },
    body,
  });
}

function r2StagingStub(env: Parameters<typeof getSessionIngestDO>[0]) {
  return {
    isDeleted: async () => false,
    isRetired: async () => false,
    markDeleted: async () => undefined,
    clear: async () => undefined,
    stageR2Object: async (
      params: { key: string },
      body: ReadableStream<Uint8Array> | Uint8Array
    ) => {
      await env.SESSION_INGEST_R2.put(params.key, body);
      return true;
    },
    stageBoundedR2Object: async (
      params: { key: string },
      body: ReadableStream<Uint8Array> | Uint8Array,
      maxBytes: number
    ) => {
      if (body instanceof Uint8Array) {
        if (body.byteLength > maxBytes) return 'too_large' as const;
        await env.SESSION_INGEST_R2.put(params.key, body);
        return true;
      }
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const result = await reader.read();
          if (result.done) break;
          total += result.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            return 'too_large' as const;
          }
          chunks.push(result.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      await env.SESSION_INGEST_R2.put(params.key, bytes);
      return true;
    },
  };
}

/** A frozen hosted share reads its publication revision from Session Sync. */
function shareCreationEnv(): TestBindings {
  return makeTestEnv({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    SESSION_SYNC: {
      fetch: async () =>
        Response.json({
          version: 1,
          sessionID: 'ses_12345678901234567890123456',
          deleted: false,
          position: 0,
          revision: 4,
        }),
    } as unknown as Fetcher,
    STS: testSts({
      SESSION_SHARE_JWT_SECRET: 'session-share-secret-for-tests-32-bytes',
      NEXTAUTH_SECRET: 'next-auth-secret-for-tests-32-bytes',
    }),
  });
}

function shareIngestStub() {
  return {
    captureShareInfo: vi.fn(async (_publicId: string, _duration: string) => Date.now()),
    deleteShareInfo: vi.fn(async (_publicId: string) => undefined),
  };
}

/**
 * Runs one unshare whose database read or write fails and checks the fixed retryable answer, the
 * single fixed log line, and that no console call carries an owner or session identifier.
 */
async function expectUnshareFailure(reason: string): Promise<void> {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/unshare', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      success: false,
      error: 'share_unavailable',
      reason: 'database_error',
    });
    expect(errorSpy.mock.calls).toStrictEqual([['share_unavailable', { reason }]]);
    const logged = [...errorSpy.mock.calls, ...warnSpy.mock.calls, ...logSpy.mock.calls]
      .flat()
      .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
      .join('\n');
    expect(logged).not.toContain('usr_test');
    expect(logged).not.toContain('ses_12345678901234567890123456');
    expect(logged).not.toContain('failed for');
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  }
}

function prepareIngestRoute(
  ingest: ReturnType<typeof vi.fn> = vi.fn(async () => ({ accepted: true, changes: [] }))
) {
  const { db } = makeDbFakes();
  vi.mocked(getWorkerDb).mockReturnValue(db);
  vi.mocked(getSessionAccessCacheDO).mockReturnValue({ has: vi.fn(async () => true) } as never);
  vi.mocked(getSessionIngestDO).mockImplementation(
    env => ({ ...r2StagingStub(env), ingest }) as never
  );
  vi.mocked(getUserConnectionDO).mockReturnValue({
    hasActiveCliSession: vi.fn(async () => true),
  } as never);
  vi.mocked(applyMetadataChanges).mockResolvedValue(undefined);
  return { app: makeApiApp(), ingest };
}

function makeDbFakes() {
  type Db = ReturnType<typeof getWorkerDb>;

  const dbRef: Record<string, unknown> = {};

  // Drizzle insert chain: db.insert(table).values({}).onConflictDoNothing()/onConflictDoUpdate()
  const insertResult = vi.fn<() => Promise<unknown[]>>(async () => []);
  const insert = {
    values: vi.fn(() => insert),
    onConflictDoNothing: vi.fn(() => insert),
    onConflictDoUpdate: vi.fn(() => insert),
    returning: vi.fn(() => insert),
    then: vi.fn((resolve: (v: unknown) => unknown) => resolve(insertResult())),
  };

  // Drizzle select chain: db.select({}).from(table).where().limit()
  const selectResult = vi.fn<() => Promise<unknown[]>>(async () => []);
  const retirementResult = vi.fn<() => Promise<unknown[]>>(async () => []);
  const selectTables: unknown[] = [];
  let selectedTable: unknown;
  const select = {
    from: vi.fn((table: unknown) => {
      selectedTable = table;
      selectTables.push(table);
      return select;
    }),
    leftJoin: vi.fn(() => select),
    where: vi.fn((_condition: unknown) => select),
    orderBy: vi.fn(() => select),
    limit: vi.fn(() => select),
    unionAll: vi.fn(async () => {
      const manifestRows = await selectResult();
      const legacyRows = await selectResult();
      return [
        ...manifestRows.map(row => ({
          sourcePriority: 0,
          ...(row as Record<string, unknown>),
        })),
        ...legacyRows.map(row => ({
          sourcePriority: 1,
          ...(row as Record<string, unknown>),
        })),
      ];
    }),
    for: vi.fn(() => select),
    then: vi.fn((resolve: (v: unknown) => unknown) =>
      resolve(selectedTable === cli_session_retirements ? retirementResult() : selectResult())
    ),
  };

  // Drizzle update chain: db.update(table).set({}).where().returning()
  const updateResult = vi.fn<() => Promise<unknown>>(async () => undefined);
  const updateSet = vi.fn((_values: unknown) => update);
  const updateWhere = vi.fn((_condition: unknown) => update);
  const updateReturning = vi.fn(() => update);
  const update = {
    set: updateSet,
    where: updateWhere,
    returning: updateReturning,
    then: vi.fn((resolve: (v: unknown) => unknown) => resolve(updateResult())),
  };

  // Drizzle delete chain: db.delete(table).where()
  const deleteResult = vi.fn<() => Promise<unknown>>(async () => undefined);
  const del = {
    where: vi.fn((_condition: unknown) => del),
    returning: vi.fn(() => del),
    then: vi.fn((resolve: (v: unknown) => unknown) => resolve(deleteResult())),
  };

  // db.execute(sql`...`) for raw SQL (recursive CTE)
  const executeResult = vi.fn(async (_query?: unknown) => ({
    rows: [] as Array<Record<string, unknown>>,
  }));

  // db.transaction(async (tx) => { ... })
  const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbRef as unknown));

  const insertFn = vi.fn(() => insert);
  const selectFn = vi.fn(() => select);
  const updateFn = vi.fn(() => update);
  const deleteFn = vi.fn(() => del);

  const db = {
    insert: insertFn,
    select: selectFn,
    update: updateFn,
    delete: deleteFn,
    execute: executeResult,
    transaction,
  } as unknown as Db;

  Object.assign(dbRef, db);

  return {
    db,
    fns: {
      insert: insertFn,
      insertResult,
      select: selectFn,
      selectWhere: select.where,
      selectFor: select.for,
      selectTables,
      update: updateFn,
      updateSet,
      updateWhere,
      updateReturning,
      delete: deleteFn,
      deleteWhere: del.where,
      selectResult,
      retirementResult,
      updateResult,
      deleteResult,
      executeResult,
      transaction,
    },
  };
}

describe('api routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionIngestDO).mockImplementation(env => r2StagingStub(env) as never);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as never);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    tombstoneSessionSyncMock.mockReset().mockResolvedValue('unavailable');
  });

  afterEach(() => {
    // A failed test must not leave fake timers active for the next one.
    vi.useRealTimers();
  });

  it('POST /workspaces/notify uses one authorization query and one RPC for a maximum batch', async () => {
    const worktreeIds = Array.from(
      { length: 200 },
      (_, index) => `worktree_${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`
    );
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce(worktreeIds.map(worktreeId => ({ worktreeId })));
    const notifyWorkspaceUpdates = vi.fn(async () => ({ delivered: 2 }));
    vi.mocked(getUserConnectionDO).mockReturnValue({ notifyWorkspaceUpdates } as never);
    const response = await makeApiApp().fetch(
      new Request('http://local/workspaces/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: null, worktreeIds }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: 2 });
    expect(fns.select).toHaveBeenCalledTimes(1);
    expect(notifyWorkspaceUpdates.mock.calls).toEqual([[worktreeIds]]);
    expect(fns.update).not.toHaveBeenCalled();
  });

  it('POST /workspaces/notify matches the bound organization id case-insensitively', async () => {
    const organizationId = '550e8400-e29b-41d4-a716-446655440000';
    const response = await makeApiApp({ legacyOrganizationId: organizationId }).fetch(
      new Request('http://local/workspaces/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: organizationId.toUpperCase(),
          worktreeIds: [],
        }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: 0 });
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('POST /workspaces/notify forwards the organization scope to the live fanout', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const worktreeIds = ['worktree_11111111-1111-4111-8111-111111111111'];
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ worktreeId: worktreeIds[0] }]);
    const notifyWorkspaceUpdates = vi.fn(async () => ({ delivered: 1 }));
    vi.mocked(getUserConnectionDO).mockReturnValue({ notifyWorkspaceUpdates } as never);
    const response = await makeApiApp().fetch(
      new Request('http://local/workspaces/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId, worktreeIds }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: 1 });
    expect(notifyWorkspaceUpdates.mock.calls).toEqual([[worktreeIds, organizationId]]);
  });

  it('POST /workspaces/notify rejects the entire batch before notifying when one ID is inaccessible', async () => {
    const worktreeIds = [
      'worktree_11111111-1111-4111-8111-111111111111',
      'worktree_22222222-2222-4222-8222-222222222222',
    ];
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ worktreeId: worktreeIds[0] }]);
    const response = await makeApiApp().fetch(
      new Request('http://local/workspaces/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: null, worktreeIds }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(404);
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  });

  it.each([
    { worktreeIds: ['invalid'] },
    {
      worktreeIds: [
        'worktree_11111111-1111-4111-8111-111111111111',
        'worktree_11111111-1111-4111-8111-111111111111',
      ],
    },
    {
      worktreeIds: Array.from(
        { length: 201 },
        (_, index) => `worktree_${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`
      ),
    },
    { worktreeIds: null },
    { worktreeIds: [], organizationId: undefined },
  ])('POST /workspaces/notify rejects invalid batch %#', async input => {
    const response = await makeApiApp().fetch(
      new Request('http://local/workspaces/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: null, ...input }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(400);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  });

  it('POST /workspaces/notify handles an empty batch without querying or notifying', async () => {
    const response = await makeApiApp().fetch(
      new Request('http://local/workspaces/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: null, worktreeIds: [] }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: 0 });
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid sessionId on ingest/delete/share/unshare', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);

    const sessionCache = {
      getAccess: vi.fn(async () => null),
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const ingestStub = {
      ingest: vi.fn(async () => ({
        changes: [],
      })),
      clear: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const app = makeApiApp();
    const env = makeTestEnv();

    const invalid = 'not-a-session';
    const ingestRes = await app.fetch(
      new Request(`http://local/session/${invalid}/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );
    expect(ingestRes.status).toBe(400);

    const deleteRes = await app.fetch(
      new Request(`http://local/session/${invalid}`, {
        method: 'DELETE',
      }),
      env
    );
    expect(deleteRes.status).toBe(400);

    const shareRes = await app.fetch(
      new Request(`http://local/session/${invalid}/share`, {
        method: 'POST',
      }),
      env
    );
    expect(shareRes.status).toBe(400);

    const unshareRes = await app.fetch(
      new Request(`http://local/session/${invalid}/unshare`, {
        method: 'POST',
      }),
      env
    );
    expect(unshareRes.status).toBe(400);
  });

  it('POST /session refuses an ID with a committed retirement', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.retirementResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);
    const probe = vi.fn(async () => {
      throw new Error('probe unavailable');
    });
    vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted: probe, isRetired: probe } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ success: false, error: 'session_retired' });
    expect(fns.insert).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it('POST /session enforces the parent retirement fence on child creation', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const parentSessionId = 'ses_11111111111111111111111111';
    const childSessionId = 'ses_22222222222222222222222222';
    // One lookup checks the child and parent IDs together and finds the retired parent.
    fns.retirementResult.mockResolvedValueOnce([{ sessionId: parentSessionId }]);
    const probe = vi.fn(async () => false);
    vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted: probe } as never);

    const app = makeApiApp({ userBearer: 'uts' });
    const res = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: childSessionId, parentSessionId }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ success: false, error: 'session_retired' });
    expect(fns.retirementResult).toHaveBeenCalledTimes(1);
    const condition = fns.selectWhere.mock.calls[0]?.[0];
    expect(condition).toBeInstanceOf(SQL);
    const queriedIds = new PgDialect()
      .sqlToQuery(condition as SQL)
      .params.flatMap(param => (Array.isArray(param) ? param : [param]))
      .filter((param): param is string => typeof param === 'string' && param.startsWith('ses_'));
    expect(queriedIds.sort()).toEqual([childSessionId, parentSessionId].sort());
    expect(fns.insert).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it('POST /session rejects oversized JSON bodies with 413 before opening a database handle', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'ses_12345678901234567890123456',
          padding: 'x'.repeat(3000),
        }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(413);
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.insert).not.toHaveBeenCalled();
  });

  it('POST /session emits created only for newly inserted rows', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);

    const sessionCache = {
      getAccess: vi.fn(async () => null),
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const app = makeApiApp();
    const env = makeTestEnv();
    const res = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(notifyUserSessionEvent).toHaveBeenCalledWith(
      expect.anything(),
      'usr_test',
      expect.objectContaining({ type: 'session.created' })
    );
    // The session-ready push fires from the queue consumer on first ingest
    // (where parentID is known), never at creation.
    expect(env.NOTIFICATIONS.sendSessionReadyNotification).not.toHaveBeenCalled();
  });

  it('POST /session does not emit created when row already exists', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([]);

    const sessionCache = {
      getAccess: vi.fn(async () => null),
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const app = makeApiApp();
    const env = makeTestEnv();
    const res = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    expect(env.NOTIFICATIONS.sendSessionReadyNotification).not.toHaveBeenCalled();
  });

  it('POST /session rolls back when a tombstone appears after preflight', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const tombstone = vi.fn(async () => true).mockResolvedValueOnce(false);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      isDeleted: tombstone,
      isRetired: tombstone,
    } as never);
    const sessionCache = {
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'session_deleted' });
    expect(fns.delete).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    expect(sessionCache.putValidated).not.toHaveBeenCalled();
  });

  it('POST /session rejects a pre-existing DO-only tombstone before attempting insertion', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insert.mockImplementation(() => {
      throw new Error('inserting a tombstoned ID must not be attempted');
    });
    const tombstone = vi.fn(async () => true);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      isDeleted: tombstone,
      isRetired: tombstone,
    } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'session_deleted' });
    expect(fns.delete).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it('POST /session overlaps preflight tombstone probe with user admission query', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insert.mockImplementation(() => {
      throw new Error('inserting a tombstoned ID must not be attempted');
    });
    const probeStarted = Promise.withResolvers<void>();
    const firstProbe = Promise.withResolvers<boolean>();
    const isDeleted = vi.fn(() => {
      probeStarted.resolve();
      return firstProbe.promise;
    });
    vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted } as never);

    const pending = makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );
    try {
      await probeStarted.promise;
      // The admission query runs while the first tombstone probe is still pending.
      await vi.waitFor(() => {
        expect(fns.selectTables).toContain(kilocode_users);
      });
      expect(fns.insert).not.toHaveBeenCalled();
    } finally {
      firstProbe.resolve(true);
    }

    const res = await pending;
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'session_deleted' });
    expect(isDeleted).toHaveBeenCalledTimes(1);
    expect(fns.insert).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'POST /session keeps a new row after an inconclusive preflight: %s',
    async inconclusive => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
      fns.insertResult.mockResolvedValueOnce([
        {
          session_id: 'ses_12345678901234567890123456',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          title: null,
          created_on_platform: null,
          organization_id: null,
          git_url: null,
          git_branch: null,
          parent_session_id: null,
          status: null,
          status_updated_at: null,
        },
      ]);
      const isDeleted = vi.fn(async () => false);
      if (inconclusive) isDeleted.mockRejectedValueOnce(new Error('transient DO outage'));
      vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted, isRetired: isDeleted } as never);
      vi.mocked(getSessionAccessCacheDO).mockReturnValue({
        getInvalidationEpoch: vi.fn(async () => 0),
        putValidated: vi.fn(async () => undefined),
      } as never);

      const res = await makeApiApp().fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(isDeleted).toHaveBeenCalledTimes(2);
      expect(fns.insert).toHaveBeenCalledTimes(1);
      expect(fns.delete).not.toHaveBeenCalled();
      expect(notifyUserSessionEvent).toHaveBeenCalledWith(
        expect.anything(),
        'usr_test',
        expect.objectContaining({ type: 'session.created' })
      );
    }
  );

  it('POST /session bounds the tombstone probe retry window by its deadline', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted: vi.fn(async () => false) } as never);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
    } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(getSessionIngestDO).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(getSessionIngestDO).mock.calls) {
      const retry = call[2]?.retry;
      // A 2-second probe budget: the runtime may not retry past it.
      if (retry === undefined || !('timeoutMs' in retry)) {
        throw new Error('Expected a deadline-bounded retry window');
      }
      expect(retry.timeoutMs).toBeGreaterThan(0);
      expect(retry.timeoutMs).toBeLessThanOrEqual(2_000);
    }
  });

  it('POST /session does not compensate with a separate delete when the final probe fails', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const tombstone = vi
      .fn<() => Promise<boolean>>(async () => {
        throw new Error('DO unavailable');
      })
      .mockResolvedValueOnce(false);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      isDeleted: tombstone,
      isRetired: tombstone,
    } as never);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
        }),
        makeTestEnv()
      );
      expect(res.status).toBe(500);
    } finally {
      consoleWarn.mockRestore();
      consoleError.mockRestore();
    }

    expect(fns.delete).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it.each([
    [
      'timeout',
      () => new DOMException('Durable Object call deadline exceeded', 'TimeoutError'),
      'timeout',
    ],
    [
      'transient reset',
      () => new Error("The Durable Object's code has been updated"),
      'transient_failure',
    ],
  ] as const)(
    'POST /session returns a retryable 503 when the final tombstone probe fails with %s',
    async (_name, makeError, outcome) => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
      fns.insertResult.mockResolvedValueOnce([
        {
          session_id: 'ses_12345678901234567890123456',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          title: null,
          created_on_platform: null,
          organization_id: null,
          git_url: null,
          git_branch: null,
          parent_session_id: null,
          status: null,
          status_updated_at: null,
        },
      ]);
      const tombstone = vi
        .fn<() => Promise<boolean>>(async () => {
          throw makeError();
        })
        .mockResolvedValueOnce(false);
      vi.mocked(getSessionIngestDO).mockReturnValue({
        isDeleted: tombstone,
        isRetired: tombstone,
      } as never);
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const res = await makeApiApp().fetch(
          new Request('http://local/session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
          }),
          makeTestEnv()
        );
        expect(res.status).toBe(503);
        expect(res.headers.get('retry-after')).toBe('5');
        expect(await res.json()).toEqual({
          success: false,
          error: 'Service temporarily unavailable',
        });
        expect(consoleWarn).toHaveBeenCalledWith({
          event: 'session_create_tombstone_probe_unavailable',
          outcome,
        });
        const logged = JSON.stringify(consoleWarn.mock.calls);
        expect(logged).not.toContain('usr_test');
        expect(logged).not.toContain('ses_12345678901234567890123456');
      } finally {
        consoleWarn.mockRestore();
      }

      expect(fns.delete).not.toHaveBeenCalled();
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    }
  );

  it('POST /session caches a newly created personal session', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);

    const sessionCache = {
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(fns.insert).toHaveBeenCalled();
    expect(sessionCache.putValidated).toHaveBeenCalledWith(
      {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: null,
        cloudAgentSessionScopeId: null,
      },
      0
    );

    const json = await res.json();
    expect(json).toEqual({
      id: 'ses_12345678901234567890123456',
      ingestPath: '/api/session/ses_12345678901234567890123456/ingest',
    });
  });

  it('POST /session caches an organization-bound legacy session under its organization', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: sessionId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: organizationId,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const sessionCache = {
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const res = await makeApiApp({ legacyOrganizationId: organizationId }).fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(sessionCache.putValidated).toHaveBeenCalledWith(
      { sessionId, organizationId, cloudAgentSessionScopeId: null },
      0
    );
  });

  it('POST /session returns 200 without awaiting putValidated and registers it with executionCtx.waitUntil', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const putDeferred = Promise.withResolvers<void>();
    const putValidated = vi.fn(() => putDeferred.promise);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv(),
      { waitUntil } as unknown as ExecutionContext
    );

    expect(res.status).toBe(200);
    expect(putValidated).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const warmed = waitUntil.mock.calls[0]?.[0];
    if (!(warmed instanceof Promise)) {
      throw new Error('Expected waitUntil to receive the cache warm promise');
    }
    let settled = false;
    void warmed.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    putDeferred.resolve();
    await warmed;
    expect(settled).toBe(true);
  });

  it('POST /session succeeds when cache warming is unavailable during rollout', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: 'ses_12345678901234567890123456',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const putValidated = vi.fn(async () => {
      throw new Error('The RPC receiver does not implement "putValidated".');
    });
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(putValidated).toHaveBeenCalled();
    consoleWarn.mockRestore();
    consoleError.mockRestore();
  });

  it('POST /session fences org-scoped cache warm-up with pre-create invalidation epoch and skips on epoch read failure', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const created = {
      session_id: sessionId,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      title: null,
      created_on_platform: null,
      organization_id: organizationId,
      git_url: null,
      git_branch: null,
      parent_session_id: null,
      status: null,
      status_updated_at: null,
    };

    const runCreate = async (cacheStub: {
      getInvalidationEpoch: () => Promise<number>;
      putValidated: ReturnType<typeof vi.fn>;
    }) => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
      fns.insertResult.mockResolvedValueOnce([created]);
      fns.executeResult.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
        rows: [
          {
            revision: 'rev-1',
            organizationId,
            cloudAgentSessionId: null,
            cloudAgentSessionScopeId: null,
            cloudAgentWorktreeId: null,
            authorized: true,
          },
        ],
      });
      vi.mocked(getSessionAccessCacheDO).mockReturnValue(cacheStub as never);
      const pending: Promise<unknown>[] = [];
      const res = await makeApiApp({
        runtimeSession: { rootSessionId: sessionId, organizationId },
      }).fetch(
        new Request('http://local/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        }),
        makeTestEnv(),
        { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as never
      );
      await Promise.all(pending);
      return { res, transactionOrder: fns.transaction.mock.invocationCallOrder[0] };
    };

    // Revocation between create and warm-up bumps epoch so stale warm-up is rejected.
    let liveEpoch = 4;
    const stored = new Map<string, unknown>();
    const getInvalidationEpoch = vi.fn(async () => liveEpoch);
    const putValidated = vi.fn(async (entry: { sessionId: string }, expectedEpoch?: number) => {
      if (expectedEpoch !== undefined && expectedEpoch !== liveEpoch) return;
      stored.set(entry.sessionId, entry);
    });
    const first = await runCreate({
      getInvalidationEpoch: async () => {
        const epoch = await getInvalidationEpoch();
        liveEpoch += 1;
        return epoch;
      },
      putValidated,
    });
    expect(first.res.status).toBe(200);
    expect(getInvalidationEpoch.mock.invocationCallOrder[0]).toBeLessThan(first.transactionOrder);
    expect(putValidated).toHaveBeenCalledWith(
      { sessionId, organizationId, cloudAgentSessionScopeId: null },
      4
    );
    expect(stored.has(sessionId)).toBe(false);

    // If reading the epoch fails, org-scoped warm-up is skipped completely.
    const skippedPut = vi.fn(async () => undefined);
    const second = await runCreate({
      getInvalidationEpoch: async () => {
        throw new Error('cache DO unavailable');
      },
      putValidated: skippedPut,
    });
    expect(second.res.status).toBe(200);
    expect(skippedPut).not.toHaveBeenCalled();
  });

  it('POST /session completes the invalidation epoch read before the transaction starts', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: sessionId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const epochDeferred = Promise.withResolvers<number>();
    const epochStarted = Promise.withResolvers<void>();
    const getInvalidationEpoch = vi.fn(() => {
      epochStarted.resolve();
      return epochDeferred.promise;
    });
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated,
    } as never);

    const pending: Promise<unknown>[] = [];
    const resPromise = makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      makeTestEnv(),
      { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as never
    );
    await epochStarted.promise;
    await Promise.resolve();

    // The transaction must not begin until the epoch snapshot has completed.
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.insert).not.toHaveBeenCalled();

    epochDeferred.resolve(7);
    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(getInvalidationEpoch).toHaveBeenCalledTimes(1);
    expect(getInvalidationEpoch.mock.invocationCallOrder[0]).toBeLessThan(
      fns.transaction.mock.invocationCallOrder[0]
    );
    expect(fns.insert).toHaveBeenCalledTimes(1);

    await Promise.all(pending);
    expect(putValidated).toHaveBeenCalledWith(
      { sessionId, organizationId: null, cloudAgentSessionScopeId: null },
      7
    );
  });

  it('POST /session bounds the invalidation epoch read by its deadline and skips cache warm', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: sessionId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const epochStarted = Promise.withResolvers<void>();
    const getInvalidationEpoch = vi.fn(() => {
      epochStarted.resolve();
      return new Promise<number>(() => undefined);
    });
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated,
    } as never);

    const pending: Promise<unknown>[] = [];
    const resPromise = makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      makeTestEnv(),
      { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as never
    );
    await epochStarted.promise;
    await Promise.resolve();
    expect(fns.transaction).not.toHaveBeenCalled();
    const cacheCall = vi.mocked(getSessionAccessCacheDO).mock.calls[0];
    const retry = cacheCall?.[2]?.retry;
    if (retry === undefined || !('timeoutMs' in retry)) {
      throw new Error('Expected a deadline-bounded retry window');
    }
    expect(retry.timeoutMs).toBeGreaterThan(0);
    expect(retry.timeoutMs).toBeLessThanOrEqual(2_000);

    await vi.advanceTimersByTimeAsync(2_000);
    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(fns.insert).toHaveBeenCalledTimes(1);
    expect(putValidated).not.toHaveBeenCalled();
    await Promise.all(pending);
    expect(putValidated).not.toHaveBeenCalled();
  });

  it('POST /session starts the preflight tombstone probe before the transaction and overlaps setup', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: sessionId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);
    const preflightProbe = Promise.withResolvers<boolean>();
    const probeStarted = Promise.withResolvers<void>();
    const epochDeferred = Promise.withResolvers<number>();
    const epochStarted = Promise.withResolvers<void>();
    const isDeleted = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => {
        probeStarted.resolve();
        return preflightProbe.promise;
      })
      .mockResolvedValueOnce(false);
    vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted } as never);
    const getInvalidationEpoch = vi.fn(() => {
      epochStarted.resolve();
      return epochDeferred.promise;
    });
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated: vi.fn(async () => undefined),
    } as never);

    const resPromise = makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      makeTestEnv()
    );
    await Promise.all([probeStarted.promise, epochStarted.promise]);

    // The preflight probe overlaps both the epoch read and the transaction wait.
    expect(isDeleted).toHaveBeenCalledTimes(1);
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.selectTables).not.toContain(kilocode_users);

    epochDeferred.resolve(5);
    await vi.waitFor(() => {
      expect(fns.selectTables).toContain(kilocode_users);
    });
    expect(isDeleted.mock.invocationCallOrder[0]).toBeLessThan(
      getInvalidationEpoch.mock.invocationCallOrder[0]
    );
    expect(getInvalidationEpoch.mock.invocationCallOrder[0]).toBeLessThan(
      fns.transaction.mock.invocationCallOrder[0]
    );
    expect(fns.insert).not.toHaveBeenCalled();

    preflightProbe.resolve(false);
    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(isDeleted).toHaveBeenCalledTimes(2);
  });

  it('POST /session fences personal cache warm-up against a remove() between create and waitUntil warm-up', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }]);
    fns.insertResult.mockResolvedValueOnce([
      {
        session_id: sessionId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        title: null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
      },
    ]);

    let liveEpoch = 2;
    const stored = new Map<string, unknown>();
    const warmGate = Promise.withResolvers<void>();
    const getInvalidationEpoch = vi.fn(async () => liveEpoch);
    const remove = vi.fn(async (id: string) => {
      liveEpoch += 1;
      stored.delete(id);
    });
    const putValidated = vi.fn(async (entry: { sessionId: string }, expectedEpoch?: number) => {
      await warmGate.promise;
      if (expectedEpoch !== undefined && expectedEpoch !== liveEpoch) return;
      stored.set(entry.sessionId, entry);
    });
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch,
      putValidated,
      remove,
    } as never);

    const pending: Promise<unknown>[] = [];
    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      makeTestEnv(),
      { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as never
    );

    expect(res.status).toBe(200);
    expect(getInvalidationEpoch.mock.invocationCallOrder[0]).toBeLessThan(
      fns.transaction.mock.invocationCallOrder[0]
    );
    // Simulate a delete/remove invalidating the session before the waitUntil warm-up lands.
    await remove(sessionId);
    warmGate.resolve();
    await Promise.all(pending);

    expect(putValidated).toHaveBeenCalledWith(
      { sessionId, organizationId: null, cloudAgentSessionScopeId: null },
      2
    );
    expect(stored.has(sessionId)).toBe(false);
  });

  it('POST /session returns 403 and does not insert when blocked_reason is set', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ blocked_reason: 'tos' }]);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(403);
    expect(fns.insert).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    expect(putValidated).not.toHaveBeenCalled();
  });

  it('POST /session returns 403 and does not insert when the block timestamp is set', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([
      { blocked_at: '2026-01-15T12:00:00.000Z', blocked_reason: null },
    ]);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(403);
    expect(fns.insert).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it('POST /session returns 403 and does not insert when the user is missing', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([]);
    const putValidated = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      getInvalidationEpoch: vi.fn(async () => 0),
      putValidated,
    } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'ses_12345678901234567890123456' }),
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(403);
    expect(fns.insert).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    expect(putValidated).not.toHaveBeenCalled();
  });

  it('POST /session/:sessionId/ingest streams to R2 after access is resolved', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);

    const app = makeApiApp();
    const env = makeTestEnv();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [{ type: 'session', data: { title: 'Hello' } }],
        }),
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
      env,
      {
        kiloUserId: 'usr_test',
        kiloSessionId: 'ses_12345678901234567890123456',
      },
      undefined
    );
    expect(env.SESSION_INGEST_R2.put).toHaveBeenCalledTimes(1);
    expect(env.INGEST_QUEUE.send).toHaveBeenCalledTimes(1);

    const queueMsg = env.INGEST_QUEUE.send.mock.calls[0][0] as Record<string, unknown>;
    expect(queueMsg).toMatchObject({
      kiloUserId: 'usr_test',
      sessionId: 'ses_12345678901234567890123456',
      ingestVersion: 0,
    });
    expect(queueMsg['r2Key']).toMatch(/^ingest\/usr_test\/ses_12345678901234567890123456\//);
    expect(typeof queueMsg['ingestedAt']).toBe('number');
  });

  it('POST /session/:sessionId/ingest preserves a personal UTS upload tenant sentinel', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const env = makeTestEnv();
    const res = await makeApiApp({ userBearer: 'uts', utsUploadOrganizationId: null }).fetch(
      new Request('http://local/session/ses_12345678901234567890123456/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
      env,
      {
        kiloUserId: 'usr_test',
        kiloSessionId: 'ses_12345678901234567890123456',
        expectedOrganizationId: null,
      },
      undefined
    );
  });

  it('labels an ingest access lookup failure and keeps the 500 response', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'select "session_id" from "cli_session_retirements" where "kilo_user_id" = $1',
      ['usr_test', sessionId],
      Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    );
    vi.mocked(resolveAccessibleKiloSession).mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp({ reportUnhandledFailures: true }).fetch(
        new Request(`http://local/session/${sessionId}/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(500);
      expect(await res.text()).toBe('Internal Server Error');
      // Exactly one line: the labeled operation, with the boundary staying silent.
      expect(errorSpy.mock.calls).toStrictEqual([
        [
          {
            event: 'db_operation_failed',
            operation: 'session_access_read',
            errorClass: 'DrizzleQueryError',
            sqlState: null,
            reason: 'connection_lost',
          },
        ],
      ]);
      const labeled = JSON.stringify(errorSpy.mock.calls[0]?.[0]);
      expect(labeled).not.toContain('cli_session_retirements');
      expect(labeled).not.toContain('usr_test');
      expect(labeled).not.toContain(sessionId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('labels a Drizzle query error whose cause is unclassified', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'select "session_id" from "cli_session_retirements" where "kilo_user_id" = $1',
      ['usr_test', sessionId],
      new Error('driver failed')
    );
    vi.mocked(resolveAccessibleKiloSession).mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp({ reportUnhandledFailures: true }).fetch(
        new Request(`http://local/session/${sessionId}/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(500);
      expect(await res.text()).toBe('Internal Server Error');
      expect(errorSpy.mock.calls).toStrictEqual([
        [
          {
            event: 'db_operation_failed',
            operation: 'session_access_read',
            errorClass: 'DrizzleQueryError',
            sqlState: null,
            reason: 'unknown',
          },
        ],
      ]);
      const labeled = JSON.stringify(errorSpy.mock.calls[0]?.[0]);
      expect(labeled).not.toContain('cli_session_retirements');
      expect(labeled).not.toContain('usr_test');
      expect(labeled).not.toContain(sessionId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('leaves a non-database access failure to the request boundary', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(resolveAccessibleKiloSession).mockRejectedValueOnce(
      new Error('durable object stub unavailable')
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp({ reportUnhandledFailures: true }).fetch(
        new Request('http://local/session/ses_12345678901234567890123456/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(500);
      expect(errorSpy.mock.calls).toStrictEqual([
        [
          {
            event: 'unhandled_request_error',
            method: 'POST',
            route: '/session/:sessionId/ingest',
            errorClass: 'Error',
            sqlState: null,
            reason: 'unknown',
          },
        ],
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('timestamps a gate-miss legacy message after R2 staging', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({ has: vi.fn(async () => true) } as never);

    const app = makeApiApp();
    const env = makeTestEnv();
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(123).mockReturnValueOnce(456);

    const response = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/ingest', {
        method: 'POST',
        body: JSON.stringify({ data: [] }),
      }),
      env
    );
    now.mockRestore();

    expect(response.status).toBe(200);
    expect(env.INGEST_QUEUE.send).toHaveBeenCalledWith(
      expect.objectContaining({ ingestedAt: 456 })
    );
  });

  it('deletes the staged object when queue enqueue fails', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({ has: vi.fn(async () => true) } as never);

    const app = makeApiApp();
    const env = makeTestEnv();
    env.INGEST_QUEUE.send.mockRejectedValueOnce(new Error('queue unavailable'));

    const response = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(response.status).toBe(500);
    const r2Key = env.SESSION_INGEST_R2.put.mock.calls[0][0];
    expect(env.SESSION_INGEST_R2.delete).toHaveBeenCalledWith(r2Key);
  });

  it('POST /session/:sessionId/share removes only the retired snapshot', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: 'previous-generation' }]);
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) throw new Error('Expected share query');
      return { rows: [{ public_id: new PgDialect().sqlToQuery(query).params[0] }] };
    });
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const response = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', { method: 'POST' }),
      makeTestEnv()
    );
    expect(response.status).toBe(200);
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledExactlyOnceWith('previous-generation');
    expect(fns.selectFor).toHaveBeenCalledWith('update');
  });

  it('POST /session/:sessionId/share never wakes the ingest object for a hosted share', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    fns.selectResult
      .mockResolvedValueOnce([
        {
          worktreeId,
          organizationId: null,
          sessionManifest: [
            {
              sessionId,
              cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
              createdAt: '2026-08-19T10:00:00.000Z',
            },
          ],
        },
      ])
      .mockResolvedValueOnce([{ worktreeId }])
      .mockResolvedValueOnce([{ publicId: null }]);
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) return { rows: [] };
      const generated = new PgDialect().sqlToQuery(query);
      if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      return { rows: [{ public_id: generated.params[0] }] };
    });
    vi.mocked(getSessionIngestDO).mockImplementation(() => {
      throw new Error('The ingest object must not be touched for a hosted share');
    });

    const response = await makeApiApp().fetch(
      new Request(`http://local/session/${sessionId}/share`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ include_new_messages: true }),
      }),
      makeTestEnv()
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { share_token: string };
    await expect(verifySessionShareToken(makeTestEnv(), body.share_token)).resolves.toMatchObject({
      include_new_messages: true,
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('shares a workspace chat and locks its manifest workspace', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    fns.selectResult
      // The manifest names the chat, so the workspace row also guards the publication.
      .mockResolvedValueOnce([
        {
          worktreeId,
          organizationId: null,
          sessionManifest: [
            {
              sessionId,
              cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
              createdAt: '2026-08-19T10:00:00.000Z',
            },
          ],
        },
      ])
      // The locked workspace is live and still names the chat.
      .mockResolvedValueOnce([{ worktreeId }])
      // The locked legacy row is present: PR 2 dual-writes it with the manifest entry.
      .mockResolvedValueOnce([{ publicId: 'previous-generation' }]);
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) throw new Error('Expected share query');
      const generated = new PgDialect().sqlToQuery(query);
      if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      return { rows: [{ public_id: generated.params[0] }] };
    });
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce({
      kiloSessionId: sessionId,
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_11111111-1111-4111-8111-111111111111',
    });
    vi.mocked(getSessionIngestDO).mockImplementation(() => {
      throw new Error('The ingest object must not be touched for a hosted share');
    });
    const env = shareCreationEnv();

    const response = await makeApiApp({ userBearer: 'uts' }).fetch(
      new Request(`http://local/session/${sessionId}/share`, { method: 'POST' }),
      env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { share_token: string; public_id: string };
    expect(body.public_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    await expect(verifySessionShareToken(env, body.share_token)).resolves.toMatchObject({
      include_new_messages: false,
      sync_revision: 4,
    });
    // Identity reads the workspace once, and the transaction locks it before the session row.
    expect(fns.selectTables.filter(table => table === cloud_agent_worktrees)).toHaveLength(2);
    expect(fns.selectFor).toHaveBeenCalledWith('update');
    expect(fns.update).toHaveBeenCalledWith(shared_cloud_agent_sessions);
    expect(fns.insert).toHaveBeenCalledWith(shared_cloud_agent_sessions);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('shares a hosted standalone session through Session Sync', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    // No workspace manifest carries the chat; the legacy row still names its runtime id.
    fns.selectResult
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId: null,
        },
      ])
      // The standalone chat has no workspace row to lock, but its legacy row is present.
      .mockResolvedValueOnce([{ publicId: null }]);
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) return { rows: [] };
      const generated = new PgDialect().sqlToQuery(query);
      if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      return { rows: [{ public_id: generated.params[0] }] };
    });
    vi.mocked(getSessionIngestDO).mockImplementation(() => {
      throw new Error('The ingest object must not be touched for a hosted share');
    });
    const env = shareCreationEnv();

    const response = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', { method: 'POST' }),
      env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { share_token: string };
    await expect(verifySessionShareToken(env, body.share_token)).resolves.toMatchObject({
      include_new_messages: false,
      sync_revision: 4,
    });
    // Only the identity read touches the workspace table: there is no workspace row to lock.
    expect(fns.selectTables.filter(table => table === cloud_agent_worktrees)).toHaveLength(1);
    expect(fns.insert).toHaveBeenCalledWith(shared_cloud_agent_sessions);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('answers 404 when a standalone chat is deleted after share authorization', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const legacyRow = {
      cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
    };
    // The identity comes from the legacy row, which still exists while authorization is recorded
    // and is gone by the time the share transaction locks it. The fake would let a blind
    // publication look successful, so only the locked re-check can refuse it.
    fns.selectResult
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([legacyRow])
      .mockResolvedValueOnce([]);
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) return { rows: [] };
      const generated = new PgDialect().sqlToQuery(query);
      if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      return { rows: [{ public_id: generated.params[0] }] };
    });

    const response = await makeApiApp().fetch(
      new Request(`http://local/session/${sessionId}/share`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ include_new_messages: true }),
      }),
      makeTestEnv()
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'session_not_found' });
    // No generation is published for the deleted session: the transaction ran no share update.
    expect(fns.insert).not.toHaveBeenCalled();
    const executed = fns.executeResult.mock.calls.map(([query]) =>
      query instanceof SQL ? new PgDialect().sqlToQuery(query).sql : ''
    );
    expect(executed.every(statement => statement.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('answers 404 when the workspace stops naming the chat after share authorization', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const worktree = {
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      sessionManifest: [
        {
          sessionId,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          createdAt: '2026-08-19T10:00:00.000Z',
        },
      ],
    };
    fns.selectResult
      .mockResolvedValueOnce([worktree])
      // The workspace row no longer names the chat (removed or deletion started).
      .mockResolvedValueOnce([]);

    const response = await makeApiApp().fetch(
      new Request(`http://local/session/${sessionId}/share`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ include_new_messages: true }),
      }),
      makeTestEnv()
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'session_not_found' });
    expect(fns.insert).not.toHaveBeenCalled();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('answers a retryable 503 with one fixed log line when share authorization cannot read', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'select * from cli_sessions_v2 where kilo_user_id = $1 and session_id = $2',
      ['usr_test', sessionId],
      new Error(`authorization read failed for usr_test ${sessionId}`)
    );
    vi.mocked(resolveAccessibleKiloSession).mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/share`, { method: 'POST' }),
        makeTestEnv()
      );

      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({
        success: false,
        error: 'share_unavailable',
        reason: 'database_error',
      });
      expect(errorSpy.mock.calls).toStrictEqual([
        ['share_unavailable', { reason: 'authorization_failed' }],
      ]);
      const logged = errorSpy.mock.calls
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain(sessionId);
      expect(logged).not.toContain('authorization read failed');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers a retryable 503 with one fixed log line when the hosted identity cannot read', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'select * from cloud_agent_worktrees where kilo_user_id = $1',
      ['usr_test'],
      new Error(`identity read failed for usr_test ${sessionId}`)
    );
    fns.selectResult.mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/share`, { method: 'POST' }),
        makeTestEnv()
      );

      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({
        success: false,
        error: 'share_unavailable',
        reason: 'database_error',
      });
      expect(errorSpy.mock.calls).toStrictEqual([
        ['share_unavailable', { reason: 'identity_failed' }],
      ]);
      const logged = errorSpy.mock.calls
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain(sessionId);
      expect(logged).not.toContain('identity read failed');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers a retryable 503 and drops the unpublished snapshot when the share transaction fails', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    fns.selectResult.mockResolvedValue([]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const failure = new DrizzleQueryError(
      'update cli_sessions_v2 set public_id = $1 where kilo_user_id = $2',
      ['public-id', 'usr_test'],
      new Error(`share write failed for usr_test ${sessionId}`)
    );
    fns.transaction.mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/share`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ include_new_messages: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({
        success: false,
        error: 'share_unavailable',
        reason: 'database_error',
      });
      const capturedPublicId = ingestStub.captureShareInfo.mock.calls[0]?.[0];
      expect(capturedPublicId).toEqual(expect.any(String));
      expect(ingestStub.deleteShareInfo).toHaveBeenCalledExactlyOnceWith(capturedPublicId);
      expect(errorSpy.mock.calls).toStrictEqual([
        ['share_unavailable', { reason: 'publication_failed' }],
      ]);
      const logged = errorSpy.mock.calls
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain(sessionId);
      expect(logged).not.toContain('share write failed');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('keeps a real cancellation on the share transaction instead of answering 503', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    fns.selectResult.mockResolvedValue([]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const controller = new AbortController();
    controller.abort();
    fns.transaction.mockRejectedValueOnce(controller.signal.reason);
    const app = makeApiApp();
    app.onError(error => {
      throw error;
    });

    const outcome = Promise.resolve(
      app.fetch(
        new Request(`http://local/session/${sessionId}/share`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ include_new_messages: false }),
          signal: controller.signal,
        }),
        makeTestEnv()
      )
    ).catch((error: unknown) => error);

    await expect(outcome).resolves.toBe(controller.signal.reason);
    const capturedPublicId = ingestStub.captureShareInfo.mock.calls[0]?.[0];
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledExactlyOnceWith(capturedPublicId);
  });

  it('sanitizes a share database failure on an aborted request instead of rethrowing the abort', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    fns.selectResult.mockResolvedValue([]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const failure = new DrizzleQueryError(
      'update cli_sessions_v2 set public_id = $1',
      ['public-id'],
      new Error(`share write failed for usr_test ${sessionId}`)
    );
    fns.transaction.mockRejectedValueOnce(failure);
    const controller = new AbortController();
    controller.abort();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/share`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ include_new_messages: false }),
          signal: controller.signal,
        }),
        makeTestEnv()
      );

      // The signal is aborted, but the failure is not the abort: it must take the sanitized path.
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({
        success: false,
        error: 'share_unavailable',
        reason: 'database_error',
      });
      expect(errorSpy.mock.calls).toStrictEqual([
        ['share_unavailable', { reason: 'publication_failed' }],
      ]);
      const capturedPublicId = ingestStub.captureShareInfo.mock.calls[0]?.[0];
      expect(ingestStub.deleteShareInfo).toHaveBeenCalledExactlyOnceWith(capturedPublicId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('POST /session/:sessionId/share returns 413 before rotation for an oversized snapshot', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const ingestStub = shareIngestStub();
    ingestStub.captureShareInfo.mockRejectedValue(new Error('Share snapshot is too large'));
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const response = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', { method: 'POST' }),
      makeTestEnv()
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ success: false, error: 'share_snapshot_too_large' });
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.executeResult).not.toHaveBeenCalled();
  });

  it('keeps a pending share snapshot when unshare commits before the share', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    let currentPublicId: string | null = 'previous-generation';
    const snapshots = new Set([currentPublicId]);
    const captured = Promise.withResolvers<string>();
    const resumeCapture = Promise.withResolvers<void>();
    fns.selectResult.mockImplementation(async () => [{ publicId: currentPublicId }]);
    fns.updateResult.mockImplementation(async () => {
      currentPublicId = null;
    });
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) throw new Error('Expected share query');
      currentPublicId = String(new PgDialect().sqlToQuery(query).params[0]);
      return { rows: [{ public_id: currentPublicId }] };
    });
    const ingestStub = {
      captureShareInfo: async (publicId: string) => {
        snapshots.add(publicId);
        captured.resolve(publicId);
        await resumeCapture.promise;
        return Date.now();
      },
      deleteShareInfo: async (publicId: string) => {
        snapshots.delete(publicId);
      },
      clearShareInfo: async () => {
        snapshots.clear();
      },
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const app = makeApiApp();
    const env = makeTestEnv();
    const pendingShare = app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', { method: 'POST' }),
      env
    );
    const pendingPublicId = await captured.promise;
    try {
      const unshare = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/unshare', {
          method: 'POST',
        }),
        env
      );
      expect(unshare.status).toBe(200);
      expect(currentPublicId).toBeNull();
      expect(snapshots).toEqual(new Set([pendingPublicId]));
    } finally {
      resumeCapture.resolve();
    }
    const response = await pendingShare;
    expect(response.status).toBe(200);
    const body = (await response.json()) as { share_token: string };
    const token = await verifySessionShareToken(env, body.share_token);
    expect(currentPublicId).toBe(token?.jti);
    expect(snapshots).toEqual(new Set([token?.jti]));
  });

  it('POST /session/:sessionId/unshare denies a removed organization member before mutations', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([
      {
        session_id: 'ses_12345678901234567890123456',
        public_id: '11111111-1111-4111-8111-111111111111',
      },
    ]);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/unshare', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(fns.select).not.toHaveBeenCalled();
    expect(fns.executeResult).not.toHaveBeenCalled();
    expect(fns.update).not.toHaveBeenCalled();
    expect(fns.delete).not.toHaveBeenCalled();
  });

  it('DELETE /session/:sessionId denies a removed organization member without clearing state', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: sessionId }]);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const res = await makeApiApp().fetch(
      new Request(`http://local/session/${sessionId}`, { method: 'DELETE' }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'session_not_found' });
    expect(fns.select).toHaveBeenCalled();
    expect(fns.executeResult).not.toHaveBeenCalled();
    expect(fns.delete).not.toHaveBeenCalled();
    expect(sessionCache.remove).not.toHaveBeenCalled();
    expect(ingestStub.clear).not.toHaveBeenCalled();
  });

  it('POST /session/:sessionId/ingest denies a removed organization member before side effects', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);

    const app = makeApiApp();
    const env = makeTestEnv();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      }),
      env
    );

    expect(res.status).toBe(404);
    expect(fns.select).not.toHaveBeenCalled();
    expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
    expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
  });

  describe('direct ingest', () => {
    it('persists an eligible payload with one DO RPC and no R2 or queue writes', async () => {
      const ingest = vi.fn(async () => ({
        accepted: true as const,
        changes: [{ name: 'title' as const, value: 'Direct' }],
      }));
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      const body = JSON.stringify({ data: [{ type: 'session', data: { title: 'Direct' } }] });
      const now = vi.spyOn(Date, 'now').mockReturnValue(1234);

      const response = await app.fetch(ingestRequest(body), env);
      now.mockRestore();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(ingest).toHaveBeenCalledWith(
        [{ type: 'session', data: { title: 'Direct' } }],
        'usr_test',
        'ses_12345678901234567890123456',
        1,
        1234
      );
      expect(applyMetadataChanges).toHaveBeenCalledTimes(1);
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
    });

    it('accepts the old DO response shape during gradual deployment', async () => {
      const ingest = vi.fn(async () => ({
        changes: [{ name: 'title' as const, value: 'Legacy DO' }],
      }));
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      const body = JSON.stringify({ data: [{ type: 'session', data: { title: 'Legacy DO' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(applyMetadataChanges).toHaveBeenCalledTimes(1);
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
    });

    it.skip('dispatches attention signals for an eligible direct ingest', async () => {
      const ingest = vi.fn(async () => ({
        accepted: true as const,
        changes: [],
        attentionSignals: [
          { signalId: 'msg_1', kind: 'completed' as const, messageExcerpt: 'All done' },
        ],
      }));
      const { app } = prepareIngestRoute(ingest);
      const { db, fns } = makeDbFakes();
      fns.selectResult.mockResolvedValueOnce([{ parentSessionId: null }]);
      vi.mocked(getWorkerDb).mockReturnValue(db);
      const env = makeTestEnv();
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(env.NOTIFICATIONS.sendCloudAgentSessionNotification).toHaveBeenCalledWith({
        userId: 'usr_test',
        cliSessionId: 'ses_12345678901234567890123456',
        executionId: 'remote:msg_1',
        status: 'completed',
        body: 'All done',
        suppressIfViewingSession: true,
      });
    });

    it.skip('keeps direct ingest successful when attention dispatch fails', async () => {
      const ingest = vi.fn(async () => ({
        accepted: true as const,
        changes: [],
        attentionSignals: [
          { signalId: 'msg_1', kind: 'completed' as const, messageExcerpt: 'All done' },
        ],
      }));
      const { app } = prepareIngestRoute(ingest);
      const { db, fns } = makeDbFakes();
      fns.selectResult.mockResolvedValueOnce([{ parentSessionId: null }]);
      vi.mocked(getWorkerDb).mockReturnValue(db);
      const env = makeTestEnv();
      env.NOTIFICATIONS.sendCloudAgentSessionNotification.mockRejectedValueOnce(
        new Error('notifications unavailable')
      );
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_attention_error' })
      );
      error.mockRestore();
    });

    it('completes a bodyless gate miss with an empty staged stream', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const request = new Request(
        'http://local/session/ses_12345678901234567890123456/ingest?v=1',
        { method: 'POST' }
      );

      const response = await app.fetch(request, env);

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      const stagedBody = env.SESSION_INGEST_R2.put.mock.calls[0][1] as ReadableStream<Uint8Array>;
      await expect(new Response(stagedBody).arrayBuffer()).resolves.toHaveProperty('byteLength', 0);
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['invalid max bytes', { DIRECT_INGEST_MAX_BYTES: 'invalid' }, 'gate_config'],
    ] as const)('uses the legacy path for %s', async (_name, overrides, reason) => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv(overrides);
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).toHaveBeenCalledTimes(1);
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_legacy', reason })
      );
      info.mockRestore();
      error.mockRestore();
    });

    it.each([
      ['missing', undefined, 'no_content_length'],
      ['negative', '-1', 'invalid_content_length'],
      ['fractional', '1.5', 'invalid_content_length'],
      ['non-numeric', 'abc', 'invalid_content_length'],
    ] as const)(
      'uses the legacy path for %s Content-Length',
      async (_name, contentLength, reason) => {
        const { app, ingest } = prepareIngestRoute();
        const env = makeTestEnv();
        const headers =
          contentLength === undefined ? undefined : { 'content-length': contentLength };
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const request = new Request(
          'http://local/session/ses_12345678901234567890123456/ingest?v=1',
          { method: 'POST', headers, body: '{}' }
        );

        const response = await app.fetch(request, env);

        expect(response.status).toBe(200);
        expect(ingest).not.toHaveBeenCalled();
        expect(env.SESSION_INGEST_R2.put).toHaveBeenCalledTimes(1);
        const staged = env.SESSION_INGEST_R2.put.mock.calls[0][1];
        const stagedText =
          staged instanceof Uint8Array
            ? new TextDecoder().decode(staged)
            : await new Response(staged).text();
        expect(stagedText).toBe('{}');
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'direct_ingest_legacy', reason })
        );
        info.mockRestore();
      }
    );

    it('answers a declared zero-length body with a no-op that writes nothing', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const request = new Request(
        'http://local/session/ses_12345678901234567890123456/ingest?v=1',
        { method: 'POST', headers: { 'content-length': '0' }, body: '{}' }
      );

      const response = await app.fetch(request, env);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_noop',
          reason: 'empty_body',
          declaredBytes: 0,
        })
      );
      info.mockRestore();
    });

    it.each([
      ['malformed JSON', '{"data":[{"type":"message","data":{"id":"msg_1"}},broken'],
      ['unterminated object', '{"data":['],
    ] as const)(
      'answers a buffered legacy body the format cannot parse with a client error',
      async (_name, body) => {
        const { app, ingest } = prepareIngestRoute();
        const env = makeTestEnv();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const response = await app.fetch(ingestRequest(body), env);

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ success: false, error: 'malformed_json' });
        expect(ingest).not.toHaveBeenCalled();
        expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
        expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'direct_ingest_parse_reject',
            declaredBytes: new TextEncoder().encode(body).byteLength,
          })
        );
        warn.mockRestore();
      }
    );

    it.each([
      ['declared over cap', '4194305'],
      ['declared far over cap', String(TEST_STAGING_MAX_BYTES)],
    ] as const)('stages a %s body through the queue', async (_name, contentLength) => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [] });

      const response = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/ingest?v=1', {
          method: 'POST',
          headers: { 'content-length': contentLength },
          body,
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).toHaveBeenCalledTimes(1);
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_legacy', reason: 'oversized_body' })
      );
      info.mockRestore();
    });

    it('enforces the staging ceiling without staging', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/ingest?v=1', {
          method: 'POST',
          headers: { 'content-length': String(TEST_STAGING_MAX_BYTES + 1) },
          body: 'x'.repeat(8),
        }),
        env
      );

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ success: false, error: 'payload_too_large' });
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_reject',
          reason: 'staging_budget_exceeded',
        })
      );
      warn.mockRestore();
    });

    it('enforces the staging ceiling for a streamed body without staging', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const drained: Uint8Array[] = [];
      env.SESSION_INGEST_R2.put.mockImplementationOnce(async (_key, body) => {
        try {
          drained.push(await new Response(body).arrayBuffer().then(b => new Uint8Array(b)));
        } catch {
          drained.length = 0;
        }
        return undefined;
      });
      const chunk = new Uint8Array(TEST_STAGING_MAX_BYTES / 4).fill(1);
      const body = new Blob([chunk, chunk, chunk, chunk, chunk]).stream();

      const response = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/ingest?v=1', {
          method: 'POST',
          body,
          duplex: 'half',
        } as RequestInit),
        env
      );

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ success: false, error: 'payload_too_large' });
      expect(ingest).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_reject',
          reason: 'staging_budget_exceeded',
        })
      );
      warn.mockRestore();
    });

    it('keeps gate-miss staging failures out of the direct fallback denominator', async () => {
      const { app } = prepareIngestRoute();
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: 'invalid' });
      env.SESSION_INGEST_R2.put.mockRejectedValueOnce(new Error('r2 failed'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest('{}'), env);

      expect(response.status).toBe(500);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_legacy',
          reason: 'gate_config',
          failureStage: 'staging_upload',
        })
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_fallback' })
      );
      warn.mockRestore();
    });

    it('returns a retryable 503 when direct staging fails with a transient R2 error', async () => {
      const { app } = prepareIngestRoute();
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: 'invalid' });
      env.SESSION_INGEST_R2.put.mockRejectedValueOnce(
        new Error('put: We encountered an internal error. Please try again. (10001)')
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const response = await app.fetch(ingestRequest('{}'), env);

        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('5');
        expect(await response.json()).toEqual({
          success: false,
          error: 'Service temporarily unavailable',
        });
        expect(warn).toHaveBeenCalledWith({
          event: 'direct_ingest_unavailable',
          stage: 'staging_upload',
          outcome: 'transient_failure',
        });
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain('usr_test');
        expect(logged).not.toContain('ses_12345678901234567890123456');
        expect(logged).not.toContain('We encountered an internal error');
      } finally {
        warn.mockRestore();
      }
    });

    it('returns 413 when actual bytes exceed the declaration', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const body = JSON.stringify({ data: [] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest(body, body.length - 1), env);

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ success: false, error: 'payload_too_large' });
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_reject',
          reason: 'declared_bytes_exceeded',
        })
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_legacy' })
      );
      warn.mockRestore();
    });

    it('logs a terminal event when the selected request body stream fails', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const body = new ReadableStream<Uint8Array>({
        pull() {
          throw new Error('body disconnected');
        },
      });
      const request = new Request(
        'http://local/session/ses_12345678901234567890123456/ingest?v=1',
        {
          method: 'POST',
          headers: { 'content-length': '10' },
          body,
          duplex: 'half',
        } as RequestInit
      );

      const response = await app.fetch(request, env);

      expect(response.status).toBe(500);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_error',
          stage: 'body_read',
          error: 'body disconnected',
        })
      );
      warn.mockRestore();
      error.mockRestore();
    });

    it('accepts a body exactly at the configured cap', async () => {
      const { app, ingest } = prepareIngestRoute();
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_cap' } }] });
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: String(body.length) });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
    });

    it.each([
      ['malformed JSON', '{"data":[', 400, 'malformed_json'],
      [
        'valid prefix with malformed tail',
        '{"data":[{"type":"message","data":{"id":"msg_1"}},broken',
        400,
        'malformed_json',
      ],
    ] as const)('rejects %s without persistence', async (_name, body, status, responseError) => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ success: false, error: responseError });
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it.each([
      ['empty', { data: [] }, 'empty_data'],
      ['missing', {}, 'missing_data'],
      ['wrong-shaped', { data: {} }, 'wrong_type_data'],
      ['all-invalid', { data: [{ type: 'message', data: {} }] }, 'no_valid_items'],
    ])('returns a no-op for %s data', async (_name, payload, reason) => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest(JSON.stringify(payload)), env);

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_noop', reason, items: 0 })
      );
      expect(info).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'direct_ingest_ok' }));
      info.mockRestore();
      warn.mockRestore();
    });

    it('routes an item requiring R2 offload through the queue with exact bytes', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: '3000000' });
      const body = JSON.stringify({
        data: [{ type: 'message', data: { id: 'msg_large', content: 'x'.repeat(2_100_000) } }],
      });
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).toHaveBeenCalledWith(
        expect.stringMatching(/\/ses_12345678901234567890123456\//),
        expect.any(Uint8Array)
      );
      expect(await new Response(env.SESSION_INGEST_R2.put.mock.calls[0][1]).text()).toBe(body);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_legacy', reason: 'oversized_item' })
      );
      info.mockRestore();
    });

    it('routes more than 128 valid items through the queue', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv();
      const items = Array.from({ length: 129 }, (_, index) => ({
        type: 'message',
        data: { id: `msg_${index}` },
      }));
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});

      const response = await app.fetch(ingestRequest(JSON.stringify({ data: items })), env);

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_legacy',
          reason: 'multi_chunk',
          items: 129,
        })
      );
      info.mockRestore();
    });

    it('falls back with the original bytes and timestamp when the direct RPC fails', async () => {
      const retryableError = Object.assign(new Error('rpc failed'), { retryable: true });
      const ingest = vi.fn(async () => {
        throw retryableError;
      });
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const now = vi.spyOn(Date, 'now').mockReturnValue(4567);
      const requestId = vi
        .spyOn(crypto, 'randomUUID')
        .mockReturnValue('11111111-1111-4111-8111-111111111111');

      const response = await app.fetch(ingestRequest(body), env);
      now.mockRestore();
      requestId.mockRestore();

      expect(response.status).toBe(200);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(env.SESSION_INGEST_R2.put).toHaveBeenCalledWith(
        'ingest/usr_test/ses_12345678901234567890123456/11111111-1111-4111-8111-111111111111',
        expect.any(Uint8Array)
      );
      expect(await new Response(env.SESSION_INGEST_R2.put.mock.calls[0][1]).text()).toBe(body);
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledWith(
        expect.objectContaining({ ingestedAt: 4567 })
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_fallback', stage: 'do_rpc' })
      );
      warn.mockRestore();
    });

    const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
    const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
    const TRACESTATE = 'kilo=test';

    it('carries validated trace context on legacy staged queue messages', async () => {
      const { app, ingest } = prepareIngestRoute();
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: 'invalid' });
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(
        ingestRequest(body, undefined, { traceparent: TRACEPARENT, tracestate: TRACESTATE }),
        env
      );

      expect(response.status).toBe(200);
      expect(ingest).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledWith(
        expect.objectContaining({
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        })
      );
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_legacy',
          reason: 'gate_config',
          traceId: TRACE_ID,
        })
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain(TRACESTATE);
      info.mockRestore();
    });

    it('carries validated trace context on direct-ingest fallback queue messages', async () => {
      const retryableError = Object.assign(new Error('rpc failed'), { retryable: true });
      const ingest = vi.fn(async () => {
        throw retryableError;
      });
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(
        ingestRequest(body, undefined, { traceparent: TRACEPARENT, tracestate: TRACESTATE }),
        env
      );

      expect(response.status).toBe(200);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(env.INGEST_QUEUE.send).toHaveBeenCalledWith(
        expect.objectContaining({
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        })
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_fallback', traceId: TRACE_ID })
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(TRACESTATE);
      warn.mockRestore();
    });

    it('drops malformed trace metadata without changing legacy staging', async () => {
      const { app } = prepareIngestRoute();
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: 'invalid' });
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const malformed = await app.fetch(
        ingestRequest(body, undefined, {
          traceparent: `ff-${TRACE_ID}-00f067aa0ba902b7-01`,
          tracestate: TRACESTATE,
        }),
        env
      );
      expect(malformed.status).toBe(200);
      const firstQueued = env.INGEST_QUEUE.send.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(firstQueued).not.toHaveProperty('trace_context');
      expect(info.mock.calls[0]?.[0]).not.toHaveProperty('traceId');

      info.mockClear();
      const oversized = await app.fetch(
        ingestRequest(body, undefined, { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) }),
        env
      );
      expect(oversized.status).toBe(200);
      const secondQueued = env.INGEST_QUEUE.send.mock.calls[1]?.[0] as Record<string, unknown>;
      expect(secondQueued).toMatchObject({
        trace_context: { traceparent: TRACEPARENT },
      });
      expect(secondQueued['trace_context']).not.toHaveProperty('tracestate');
      expect(info.mock.calls[0]?.[0]).toMatchObject({ traceId: TRACE_ID });
      expect(JSON.stringify(info.mock.calls)).not.toContain('k'.repeat(513));
      info.mockRestore();
    });

    it('omits the trace carrier for untraced legacy messages', async () => {
      const { app } = prepareIngestRoute();
      const env = makeTestEnv({ DIRECT_INGEST_MAX_BYTES: 'invalid' });
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      const queued = env.INGEST_QUEUE.send.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(queued).not.toHaveProperty('trace_context');
      expect(queued).not.toHaveProperty('traceId');
      expect(info).toHaveBeenCalledWith(
        expect.not.objectContaining({ traceId: expect.anything() })
      );
      info.mockRestore();
    });

    it.each([
      ['staging upload', 'staging_upload'],
      ['queue send', 'queue_send'],
    ] as const)('logs the %s stage when durable fallback fails', async (failure, stage) => {
      const ingest = vi.fn(async () => {
        throw new Error('rpc failed');
      });
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      if (stage === 'staging_upload') {
        env.SESSION_INGEST_R2.put.mockRejectedValueOnce(new Error('r2 failed'));
      } else {
        env.INGEST_QUEUE.send.mockRejectedValueOnce(new Error('queue failed'));
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(500);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_fallback',
          stage,
          directError: 'rpc failed',
        })
      );
      warn.mockRestore();
    });

    it('returns 404 for a tombstoned direct ingest without metadata or fallback', async () => {
      const ingest = vi.fn(
        async () => ({ accepted: false, reason: 'deleted', changes: [] }) as const
      );
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(404);
      expect(applyMetadataChanges).not.toHaveBeenCalled();
      expect(env.SESSION_INGEST_R2.put).not.toHaveBeenCalled();
      expect(env.INGEST_QUEUE.send).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_tombstone' })
      );
      info.mockRestore();
    });

    it('keeps direct success when synchronous metadata projection fails', async () => {
      const ingest = vi.fn(async () => ({
        accepted: true as const,
        changes: [{ name: 'title' as const, value: 'Direct' }],
      }));
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      vi.mocked(applyMetadataChanges).mockRejectedValueOnce(new Error('metadata failed'));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'session', data: { title: 'Direct' } }] });

      const response = await app.fetch(ingestRequest(body), env);

      expect(response.status).toBe(200);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_metadata_error' })
      );
      error.mockRestore();
      info.mockRestore();
    });

    it('schedules caught metadata projection with ExecutionContext', async () => {
      const ingest = vi.fn(async () => ({
        accepted: true as const,
        changes: [{ name: 'title' as const, value: 'Direct' }],
      }));
      const { app } = prepareIngestRoute(ingest);
      const env = makeTestEnv();
      vi.mocked(applyMetadataChanges).mockRejectedValueOnce(new Error('metadata failed'));
      const waitUntil = vi.fn();
      const executionContext = {
        waitUntil,
        passThroughOnException: vi.fn(),
      } as unknown as ExecutionContext;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const body = JSON.stringify({ data: [{ type: 'session', data: { title: 'Direct' } }] });

      const response = await app.fetch(ingestRequest(body), env, executionContext);
      await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

      expect(response.status).toBe(200);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'direct_ingest_metadata_error' })
      );
      error.mockRestore();
      info.mockRestore();
    });
  });

  it('GET /session/:sessionId/export returns 400 for invalid sessionId', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);

    const app = makeApiApp();
    const invalid = 'not%20a%20session';
    const res = await app.fetch(
      new Request(`http://local/session/${invalid}/export`, {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid sessionId' });
  });

  it('GET /session/:sessionId/export serves a session created before the canonical id shape', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'xmw2l780h18' }]);

    const payload = JSON.stringify({ success: true, events: [] });
    const ingestStub = {
      getAllStream: vi.fn(async () => new Response(payload).body!),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const res = await makeApiApp().fetch(
      new Request('http://local/session/xmw2l780h18/export', { method: 'GET' }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(payload);
  });

  it('GET /session/:sessionId/export returns 404 when access is denied', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/export', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ success: false, error: 'session_not_found' });
    expect(fns.select).not.toHaveBeenCalled();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('GET /session/:sessionId/export returns DO payload for valid session', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const payload = JSON.stringify({ success: true, events: [] });
    const ingestStub = {
      getAllStream: vi.fn(async () => new Response(payload).body!),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/export', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe(payload);
    expect(ingestStub.getAllStream).toHaveBeenCalled();
  });

  it('GET /session/:sessionId/diff returns 404 without reading the DO when access is denied', async () => {
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/diff', { method: 'GET' }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ success: false, error: 'session_not_found' });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('GET /session/:sessionId/diff returns 404 when the stored diff is missing', async () => {
    const ingestStub = {
      readSessionDiff: vi.fn(async () => ({ kind: 'missing' as const })),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await makeApiApp().fetch(
        new Request('http://local/session/ses_12345678901234567890123456/diff', { method: 'GET' }),
        makeTestEnv()
      );

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ success: false, error: 'session_diff_missing' });
      expect(log).toHaveBeenCalledWith({
        event: 'session_diff_read',
        sessionId: 'ses_12345678901234567890123456',
        outcome: 'missing',
        fileCount: 0,
      });
    } finally {
      log.mockRestore();
    }
  });

  it('GET /session/:sessionId/export passes an upToMessageId cut to the DO export', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const payload = JSON.stringify({ info: {}, messages: [], sessionDiff: [] });
    const ingestStub = {
      getAllStream: vi.fn(async () => new Response(payload).body!),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const app = makeApiApp();
    const res = await app.fetch(
      new Request(
        'http://local/session/ses_12345678901234567890123456/export?upToMessageId=msg_02',
        { method: 'GET' }
      ),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(payload);
    expect(ingestStub.getAllStream).toHaveBeenCalledWith('msg_02');
  });

  it('GET /session/:sessionId/export returns 404 clone_cut_not_found for an absent cut message', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const ingestStub = {
      getAllStream: vi.fn(async () => null),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const app = makeApiApp();
    const res = await app.fetch(
      new Request(
        'http://local/session/ses_12345678901234567890123456/export?upToMessageId=msg_99',
        { method: 'GET' }
      ),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'clone_cut_not_found' });
    expect(ingestStub.getAllStream).toHaveBeenCalledWith('msg_99');
  });

  it('GET /session/:sessionId/export returns 400 for an invalid upToMessageId', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request(
        'http://local/session/ses_12345678901234567890123456/export?upToMessageId=not-a-message',
        { method: 'GET' }
      ),
      makeTestEnv()
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid upToMessageId' });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('GET /session/:sessionId/messages returns 400 for invalid sessionId', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/not%20a%20session/messages', { method: 'GET' }),
      makeTestEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid sessionId' });
  });

  it('GET /session/:sessionId/messages serves the page of a session created before the canonical id shape', async () => {
    // The store still holds sessions minted before `ses_` + 26 became the only
    // issued shape. Its row and its transcript are addressed by that id, and
    // the access check — not the id shape — decides who may read it.
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'xmw2l780h18' }]);
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/xmw2l780h18/messages?limit=50', { method: 'GET' }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      kiloSessionId: 'xmw2l780h18',
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({ limit: 50, before: undefined });
  });

  it('GET /session/:sessionId/messages returns 400 for an invalid limit', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=999', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid limit' });
  });

  it('GET /session/:sessionId/messages returns 400 for limit=0 (the generic endpoint is always bounded)', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=0', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid limit' });
  });

  it('GET /session/:sessionId/messages returns 400 for limit=0 even when a cursor is supplied', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request(
        'http://local/session/ses_12345678901234567890123456/messages?limit=0&before=eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MTc2MTAwMDAwMDEwMH0',
        { method: 'GET' }
      ),
      makeTestEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid limit' });
  });

  it('GET /session/:sessionId/messages returns 400 when before is supplied without a positive limit', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?before=not-valid', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid paging input' });
  });

  it('GET /session/:sessionId/messages returns 400 for an over-length before cursor', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request(
        `http://local/session/ses_12345678901234567890123456/messages?limit=50&before=${'A'.repeat(
          MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH + 1
        )}`,
        { method: 'GET' }
      ),
      makeTestEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ success: false, error: 'Invalid before' });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('GET /session/:sessionId/messages returns 404 when the user does not own the session', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([]);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ success: false, error: 'session_not_found' });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('GET /session/:sessionId/messages returns the bounded page for an owned session', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const sdkStoredMessage = {
      info: {
        id: 'msg_user_01',
        sessionID: 'ses_12345678901234567890123456',
        role: 'user',
        time: { created: 1761000000100 },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      },
      parts: [
        {
          id: 'prt_user_01',
          sessionID: 'ses_12345678901234567890123456',
          messageID: 'msg_user_01',
          type: 'text',
          text: 'hello',
        },
      ],
    };
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [sdkStoredMessage],
      nextCursor: 'opaque-cursor',
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      kiloSessionId: 'ses_12345678901234567890123456',
      history: {
        messages: [sdkStoredMessage],
        nextCursor: 'opaque-cursor',
        omittedItemCount: 0,
      },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({ limit: 50, before: undefined });
  });

  it('does not let a stalled session-metadata read hold the page open', async () => {
    // Fake only the timer APIs `withCallScope` uses, so the request's own async
    // work settles without the clock moving.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

      const history = { messages: [], nextCursor: null, omittedItemCount: 0 };
      const snapshotStarted = Promise.withResolvers<void>();
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(async () => history),
        // The best-effort metadata read never answers.
        readKiloSdkSessionSnapshot: vi.fn(() => {
          snapshotStarted.resolve();
          return new Promise<unknown>(() => {});
        }),
      } as never);

      const pending = makeApiApp().fetch(
        new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
          method: 'GET',
        }),
        makeTestEnv()
      );
      // The metadata deadline is armed before the read starts, so its deferred
      // is the signal that the budget timer exists. Run past it only then: the
      // page must answer with the history and no metadata rather than wait.
      await awaitStartedOrEarlyResponse(snapshotStarted.promise, pending, 'session-metadata read');
      await vi.advanceTimersByTimeAsync(5_000);
      const res = await pending;

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        success: true,
        kiloSessionId: 'ses_12345678901234567890123456',
        history,
        sessionMetadata: null,
      });
      expect(warn).toHaveBeenCalledWith(
        'Failed to fetch session snapshot for session ses_12345678901234567890123456:',
        expect.anything()
      );
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('requires a live organization when authorizing message reads', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => null),
    } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    const condition = fns.selectWhere.mock.calls[0]?.[0];
    if (!(condition instanceof SQL)) {
      throw new Error('Expected where condition');
    }
    const generated = new PgDialect().sqlToQuery(condition);
    expect(generated.sql).toMatch(/"organizations"\."deleted_at" is null/i);
    expect(generated.sql).toMatch(/"organization_memberships"\."id" is not null/i);
  });

  it('GET /session/:sessionId/messages forwards the ingest snapshot metadata alongside the page', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const sessionMetadata = { 'kilo.goal': { text: 'Ship p7 objective', status: 'paused' } };
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    const readKiloSdkSessionSnapshot = vi.fn(async () => ({
      kind: 'value',
      info: { id: 'ses_12345678901234567890123456', metadata: sessionMetadata },
      byteLength: 64,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages,
      readKiloSdkSessionSnapshot,
    } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      kiloSessionId: 'ses_12345678901234567890123456',
      sessionMetadata,
    });
  });

  it('GET /session/:sessionId/messages degrades to null metadata when the snapshot read fails', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    const readKiloSdkSessionSnapshot = vi.fn(async () => {
      throw new Error('snapshot unavailable');
    });
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages,
      readKiloSdkSessionSnapshot,
    } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      kiloSessionId: 'ses_12345678901234567890123456',
      sessionMetadata: null,
    });
  });

  it('GET /session/:sessionId/messages defaults an omitted limit to the shared page size', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    expect(readKiloSdkMessages).toHaveBeenCalledWith({
      limit: 50,
      before: undefined,
    });
  });

  it('GET /session/:sessionId/messages preserves durable retryable / too_large / invalid_data outcomes', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    const app = makeApiApp();

    for (const history of [
      { kind: 'retryable_failure', phase: 'page_parts' },
      { kind: 'too_large', maximumBytes: 8 * 1024 * 1024, phase: 'message_scan' },
      { kind: 'invalid_data' },
    ]) {
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(async () => history),
      } as never);
      const res = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/messages?limit=10', {
          method: 'GET',
        }),
        makeTestEnv()
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        success: true,
        kiloSessionId: 'ses_12345678901234567890123456',
        history,
      });
    }
  });

  it('answers a transient Durable Object read failure as retryable rather than as a defect', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reset = Object.assign(
      new Error("Durable Object's isolate exceeded its memory limit and was reset."),
      { retryable: true }
    );
    const readKiloSdkMessages = vi.fn(async () => {
      throw reset;
    });
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    warn.mockRestore();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      kiloSessionId: 'ses_12345678901234567890123456',
      history: { kind: 'retryable_failure', phase: 'message_scan' },
      sessionMetadata: null,
    });
    // The caller makes one attempt: retries are the runtime's, on a marked read.
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(1);
    // The runtime retry window is bounded by the read budget, never open-ended.
    expect(getSessionIngestDO).toHaveBeenCalledWith(
      expect.anything(),
      { kiloUserId: 'usr_test', sessionId: 'ses_12345678901234567890123456' },
      { retry: { timeoutMs: expect.any(Number) } }
    );
  });

  it('answers a Durable Object storage startup reset as the retryable read failure', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The platform raises this when the object's storage fails to start. It is
      // not marked retryable and it appends an instance reference, so the read
      // can only answer it as a platform failure the page retries.
      const startupReset = new Error(
        'Internal error while starting up Durable Object storage caused object to be reset; reference = test-reference'
      );
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(async () => {
          throw startupReset;
        }),
      } as never);

      const res = await makeApiApp().fetch(
        new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
          method: 'GET',
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        success: true,
        kiloSessionId: 'ses_12345678901234567890123456',
        history: { kind: 'retryable_failure', phase: 'message_scan' },
      });
      expect(warn).toHaveBeenCalledWith({
        event: 'kilo_sdk_history_read_failed',
        stage: 'history_do_read',
        budget: 'session_history_read',
        outcome: 'transient_failure',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('answers an unreadable read outcome as retryable instead of claiming the history is gone', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    // An outcome this worker does not know (a newer version's failure kind, a
    // lost body) is not a page and says nothing about the stored history.
    const readKiloSdkMessages = vi.fn(async () => ({ kind: 'future_failure_kind' }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      history: { kind: 'retryable_failure', phase: 'message_scan' },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(1);
  });

  it('answers a messages-only body as retryable instead of claiming the history is gone', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    // No `nextCursor`: this is not a page the contract rejected, so nothing
    // here is evidence the stored page is unreadable.
    const readKiloSdkMessages = vi.fn(async () => ({ messages: [] }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      history: { kind: 'retryable_failure', phase: 'message_scan' },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(1);
  });

  it('keeps invalid_data for a page the contract rejects on both reads', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    // Page-shaped but unreadable: the stored page itself, which a retry cannot
    // fix, so the terminal kind survives.
    const readKiloSdkMessages = vi.fn(async () => ({ messages: [], nextCursor: 42 }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, history: { kind: 'invalid_data' } });
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'invalid_data',
        stage: 'history_page_contract',
        contractIssues: ['nextCursor:invalid_type'],
      })
    );
    log.mockRestore();
  });

  it('logs structural contractIssues for a bad field inside messages, without leaking values', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [
        {
          info: {
            id: 'msg_user_01',
            sessionID: 'ses_12345678901234567890123456',
            role: 'user',
            time: { created: 1761000000100 },
            agent: 'build',
            // A string where the contract requires the model object.
            model: 'do-not-log-model-value',
          },
          parts: [
            {
              id: 'prt_user_01',
              sessionID: 'ses_12345678901234567890123456',
              messageID: 'msg_user_01',
              type: 'text',
              text: 'do-not-log-part-text',
            },
          ],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, history: { kind: 'invalid_data' } });
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'kilo_sdk_history_read',
        outcome: 'invalid_data',
        stage: 'history_page_contract',
        contractIssues: ['messages[].info.model:invalid_type'],
      })
    );
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain('do-not-log-model-value');
    expect(logged).not.toContain('do-not-log-part-text');
    log.mockRestore();
  });

  it('serves a page whose assistant errors are ContentFilterError or a name this contract does not list', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    const assistantMessage = (id: string, error: unknown) => ({
      info: {
        id,
        sessionID: 'ses_12345678901234567890123456',
        role: 'assistant',
        time: { created: 1761000000100, completed: 1761000000200 },
        parentID: 'msg_user_01',
        modelID: 'claude',
        providerID: 'anthropic',
        mode: 'code',
        agent: 'build',
        path: { cwd: '/', root: '/' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        error,
      },
      parts: [],
    });
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [
        assistantMessage('msg_asst_01', {
          name: 'ContentFilterError',
          data: { message: 'blocked by policy' },
        }),
        assistantMessage('msg_asst_02', {
          name: 'FutureQuotaError',
          data: { message: 'quota hit' },
        }),
      ],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      history: {
        messages: [
          {
            info: {
              error: { name: 'ContentFilterError', data: { message: 'blocked by policy' } },
            },
          },
          {
            info: {
              error: {
                name: 'UnknownError',
                data: { message: 'quota hit', originalName: 'FutureQuotaError' },
              },
            },
          },
        ],
      },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: 'invalid_data' }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('invalid_data');
    log.mockRestore();
  });

  it('masks a dynamic record key under info.tools in contractIssues', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [
        {
          info: {
            id: 'msg_user_01',
            sessionID: 'ses_12345678901234567890123456',
            role: 'user',
            time: { created: 1761000000100 },
            agent: 'build',
            model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
            // A string where the contract requires a boolean record value.
            tools: { 'secret-workspace-tool-name-123': 'yes' },
          },
          parts: [],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, history: { kind: 'invalid_data' } });
    expect(readKiloSdkMessages).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'kilo_sdk_history_read',
        outcome: 'invalid_data',
        stage: 'history_page_contract',
        contractIssues: ['messages[].info.tools[*]:invalid_type'],
      })
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-workspace-tool-name-123');
    log.mockRestore();
  });

  describe('summarizeHistoryContractIssues', () => {
    it('masks numeric path segments and deduplicates identical entries', () => {
      const schema = z.object({
        messages: z.array(
          z.object({
            info: z.object({ model: z.object({ providerID: z.string(), modelID: z.string() }) }),
          })
        ),
      });
      const parsed = schema.safeParse({
        messages: [{ info: { model: 'do-not-log-model-value' } }, { info: { model: 42 } }],
      });
      if (parsed.success) throw new Error('expected the fixture to fail the schema');
      expect(
        summarizeHistoryContractIssues([...parsed.error.issues, ...parsed.error.issues])
      ).toEqual(['messages[].info.model:invalid_type']);
    });

    it('caps the summary at five entries in order', () => {
      const schema = z.object({
        a: z.number(),
        b: z.number(),
        c: z.number(),
        d: z.number(),
        e: z.number(),
        f: z.number(),
        g: z.number(),
      });
      const parsed = schema.safeParse({ a: 'x', b: 'x', c: 'x', d: 'x', e: 'x', f: 'x', g: 'x' });
      if (parsed.success) throw new Error('expected the fixture to fail the schema');
      const summarized = summarizeHistoryContractIssues(parsed.error.issues);
      expect(summarized).toHaveLength(MAX_HISTORY_CONTRACT_ISSUES);
      expect(summarized).toEqual([
        'a:invalid_type',
        'b:invalid_type',
        'c:invalid_type',
        'd:invalid_type',
        'e:invalid_type',
      ]);
    });

    it('prefixes the deepest union branch and renders an empty path as $', () => {
      const schema = z.object({
        wrapper: z.union([
          z.object({
            kind: z.literal('page'),
            messages: z.array(
              z.object({
                info: z.object({
                  model: z.object({ providerID: z.string() }),
                }),
              })
            ),
          }),
          z.object({ kind: z.literal('failure'), phase: z.number() }),
        ]),
      });
      const parsed = schema.safeParse({
        wrapper: { kind: 'other', messages: [{ info: { model: 42 } }], phase: 'x' },
      });
      if (parsed.success) throw new Error('expected the fixture to fail the schema');
      expect(summarizeHistoryContractIssues(parsed.error.issues)).toEqual([
        'wrapper.kind:invalid_value',
        'wrapper.messages[].info.model:invalid_type',
      ]);

      const root = z.string().safeParse(42);
      if (root.success) throw new Error('expected the fixture to fail the schema');
      expect(summarizeHistoryContractIssues(root.error.issues)).toEqual(['$:invalid_type']);
    });

    it('masks record keys even when they look like identifiers', () => {
      const schema = z.object({
        info: z.object({ tools: z.record(z.string(), z.boolean()) }),
      });
      const parsed = schema.safeParse({ info: { tools: { someSecretTool: 'do-not-log' } } });
      if (parsed.success) throw new Error('expected the fixture to fail the schema');
      const summarized = summarizeHistoryContractIssues(parsed.error.issues);
      expect(summarized).toEqual(['info.tools[*]:invalid_type']);
      expect(JSON.stringify(summarized)).not.toContain('someSecretTool');
    });

    it('masks string segments that are not plain schema field names', () => {
      const unusual = 'a-very-long-unusual-key-name-that-exceeds-limits';
      const schema = z.object({ info: z.object({ [unusual]: z.number() }) });
      const parsed = schema.safeParse({ info: { [unusual]: 'do-not-log' } });
      if (parsed.success) throw new Error('expected the fixture to fail the schema');
      const summarized = summarizeHistoryContractIssues(parsed.error.issues);
      expect(summarized).toEqual(['info[*]:invalid_type']);
      expect(JSON.stringify(summarized)).not.toContain(unusual);
    });
  });

  it('serves the page when the same read answers it on the confirming read', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

    // Ingest rewrote the rows between the reads: the first read saw identities
    // that did not line up, the second read answers the page.
    const readKiloSdkMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [], nextCursor: 42 })
      .mockResolvedValueOnce({ messages: [], nextCursor: null, omittedItemCount: 0 });
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const res = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });
  });

  describe('GET /session/:sessionId/messages read-outcome logging', () => {
    it('logs outcome ok for a page and invalid_data for a page the contract rejects, without changing the response', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const app = makeApiApp();

      const sdkStoredMessage = {
        info: {
          id: 'msg_user_01',
          sessionID: 'ses_12345678901234567890123456',
          role: 'user',
          time: { created: 1761000000100 },
          agent: 'build',
          model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
        },
        parts: [
          {
            id: 'prt_user_01',
            sessionID: 'ses_12345678901234567890123456',
            messageID: 'msg_user_01',
            type: 'text',
            text: 'hello',
          },
        ],
      };
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(async () => ({
          messages: [sdkStoredMessage],
          nextCursor: 'opaque-cursor',
          omittedItemCount: 2,
        })),
      } as never);

      const pageRes = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/messages?limit=10', {
          method: 'GET',
        }),
        makeTestEnv()
      );
      expect(pageRes.status).toBe(200);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'kilo_sdk_history_read',
          sessionId: 'ses_12345678901234567890123456',
          limit: 10,
          hasCursor: false,
          outcome: 'ok',
          messageCount: 1,
          omittedItemCount: 2,
          hasNextCursor: true,
        })
      );

      log.mockClear();
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(async () => ({ kind: 'invalid_data' })),
      } as never);

      const invalidRes = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/messages?limit=10', {
          method: 'GET',
        }),
        makeTestEnv()
      );
      expect(invalidRes.status).toBe(200);
      expect(await invalidRes.json()).toMatchObject({
        success: true,
        kiloSessionId: 'ses_12345678901234567890123456',
        history: { kind: 'invalid_data' },
      });
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'kilo_sdk_history_read',
          sessionId: 'ses_12345678901234567890123456',
          limit: 10,
          outcome: 'invalid_data',
          stage: 'history_do_read',
          messageCount: 0,
          omittedItemCount: 0,
          hasNextCursor: false,
        })
      );
      expect(log.mock.calls.at(-1)?.[0]).not.toHaveProperty('contractIssues');
      log.mockRestore();
    });

    it('attributes a rejected DO read without logging its raw error or hiding the failure', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(async () => {
          throw new Error('Durable Object is overloaded');
        }),
      } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/messages?limit=10', {
          method: 'GET',
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(500);
      expect(warn).toHaveBeenCalledWith({
        event: 'kilo_sdk_history_read_failed',
        stage: 'history_do_read',
        budget: 'session_history_read',
        outcome: 'rejected',
      });
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
      warn.mockRestore();
    });

    it('identifies the history DO deadline without turning it into terminal invalid data', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValue([{ session_id: 'ses_12345678901234567890123456' }]);
      vi.mocked(getSessionIngestDO).mockReturnValue({
        readKiloSdkMessages: vi.fn(() => new Promise<never>(() => {})),
        readKiloSdkSessionSnapshot: vi.fn(async () => null),
      } as never);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        const pending = makeApiApp().fetch(
          new Request('http://local/session/ses_12345678901234567890123456/messages'),
          makeTestEnv()
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const res = await pending;
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          history: { kind: 'retryable_failure', phase: 'message_scan' },
        });
        expect(warn).toHaveBeenCalledWith({
          event: 'kilo_sdk_history_read_failed',
          stage: 'history_do_read',
          budget: 'session_history_read',
          outcome: 'timeout',
        });
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }
    });
  });

  it('GET /session/:sessionId/messages normalizes a persisted textless reasoning part instead of degrading to invalid_data', async () => {
    // Mirrors the e1 device seed (e1-seed.log): the DO holds a reasoning part
    // with NO text field. Before the read-seam normalization the strict part
    // schema rejected it, this endpoint answered `history: {kind:
    // 'invalid_data'}`, and the agent chat screen showed "Couldn't load this
    // session" instead of the transcript.
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValueOnce([{ session_id: 'ses_12345678901234567890123456' }]);

    const assistantInfo = {
      id: 'msg_asst_01',
      sessionID: 'ses_12345678901234567890123456',
      role: 'assistant',
      time: { created: 2, completed: 3 },
      parentID: 'msg_user_01',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const textlessReasoningPart = {
      id: 'prt_r_bad',
      sessionID: 'ses_12345678901234567890123456',
      messageID: 'msg_asst_01',
      type: 'reasoning',
      time: { start: 1, end: 2 },
    };
    const whitespaceReasoningPart = {
      ...textlessReasoningPart,
      id: 'prt_r_ws',
      time: { start: 2, end: 3 },
      text: '   \n\t  ',
    };
    const answerPart = {
      id: 'prt_t_ok',
      sessionID: 'ses_12345678901234567890123456',
      messageID: 'msg_asst_01',
      type: 'text',
      text: 'Release ships on Tuesday',
    };
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: {
              id: 'msg_user_01',
              sessionID: 'ses_12345678901234567890123456',
              role: 'user',
              time: { created: 1 },
              agent: 'build',
              model: { providerID: 'anthropic', modelID: 'claude' },
            },
            parts: [
              {
                id: 'prt_q',
                sessionID: 'ses_12345678901234567890123456',
                messageID: 'msg_user_01',
                type: 'text',
                text: 'Question about the queue',
              },
            ],
          },
          {
            info: assistantInfo,
            parts: [textlessReasoningPart, whitespaceReasoningPart, answerPart],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      })),
    } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/messages?limit=50', {
        method: 'GET',
      }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      kiloSessionId: 'ses_12345678901234567890123456',
      history: {
        messages: [
          {
            info: { id: 'msg_user_01' },
            parts: [{ id: 'prt_q', type: 'text', text: 'Question about the queue' }],
          },
          {
            info: { id: 'msg_asst_01' },
            parts: [
              { id: 'prt_r_bad', type: 'reasoning', text: '' },
              { id: 'prt_r_ws', type: 'reasoning', text: '   \n\t  ' },
              { id: 'prt_t_ok', type: 'text', text: 'Release ships on Tuesday' },
            ],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });
  });

  it('keeps the newest messages when a persisted part cannot be parsed while the session keeps streaming', async () => {
    // A CLI-driven session keeps writing parts after the app has read the page
    // once. The ingest seam (`SessionItemSchema`) deliberately enforces only
    // `id` + `messageID` on a part, so a later part can carry a shape this read
    // contract cannot parse. One such part must not degrade the WHOLE page to
    // `invalid_data`: the app would keep its older transcript (its context %
    // stuck with it) while the separately projected session cost kept updating.
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: sessionId }]);

    const userInfo = {
      id: 'msg_user_01',
      sessionID: sessionId,
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'anthropic', modelID: 'claude' },
    };
    const assistantInfo = {
      id: 'msg_asst_01',
      sessionID: sessionId,
      role: 'assistant',
      time: { created: 2, completed: 3 },
      parentID: 'msg_user_01',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const questionPart = {
      id: 'prt_q',
      sessionID: sessionId,
      messageID: 'msg_user_01',
      type: 'text',
      text: 'Question about the queue',
    };
    // Both shapes carry a well-formed persisted identity but a body this
    // client cannot parse: a known type whose required `state` never arrived,
    // and a part type this build does not know yet.
    const toolPartWithoutState = {
      id: 'prt_tool_no_state',
      sessionID: sessionId,
      messageID: 'msg_asst_01',
      type: 'tool',
      callID: 'call_1',
      tool: 'bash',
    };
    const unknownTypePart = {
      id: 'prt_future_01',
      sessionID: sessionId,
      messageID: 'msg_asst_01',
      type: 'future-safe-part',
    };

    const readKiloSdkMessages = vi.fn();
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);
    const app = makeApiApp();

    // First read: the app loads the transcript once, before the new parts land.
    readKiloSdkMessages.mockResolvedValueOnce({
      messages: [{ info: userInfo, parts: [questionPart] }],
      nextCursor: null,
      omittedItemCount: 0,
    });
    const first = await app.fetch(
      new Request(`http://local/session/${sessionId}/messages?limit=50`, { method: 'GET' }),
      makeTestEnv()
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      success: true,
      history: {
        messages: [{ info: { id: 'msg_user_01' } }],
        omittedItemCount: 0,
      },
    });

    // The session keeps receiving parts: the newest assistant message now
    // carries parts the read contract cannot parse alongside a parseable text
    // part. The page must still render the newest messages.
    readKiloSdkMessages.mockResolvedValueOnce({
      messages: [
        { info: userInfo, parts: [questionPart] },
        {
          info: assistantInfo,
          parts: [
            toolPartWithoutState,
            unknownTypePart,
            {
              id: 'prt_t_ok',
              sessionID: sessionId,
              messageID: 'msg_asst_01',
              type: 'text',
              text: 'latest answer',
            },
          ],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    });
    const second = await app.fetch(
      new Request(`http://local/session/${sessionId}/messages?limit=50`, { method: 'GET' }),
      makeTestEnv()
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      success: true,
      history: {
        messages: [
          { info: { id: 'msg_user_01' } },
          {
            info: { id: 'msg_asst_01' },
            parts: [{ id: 'prt_t_ok', type: 'text', text: 'latest answer' }],
          },
        ],
        omittedItemCount: 2,
      },
    });
  });

  it('drops-and-counts a part whose persisted identity is well-formed but carries no sessionID', async () => {
    // The ingest seam (`SessionItemSchema` needs `id` + `messageID` on a part)
    // and the Durable Object's own part reader (`readPartIdentity`) both define
    // a persisted part's identity without `sessionID`
    // (services/session-ingest/src/util/compaction.ts keys a part by its message
    // id and part id). A
    // stored part that omits `sessionID` is therefore well-formed persisted
    // data; its body still fails this read contract's union (every variant
    // declares `sessionID`). It must be dropped and counted, not pushed back
    // through to degrade the whole page to `invalid_data`.
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: sessionId }]);

    const userInfo = {
      id: 'msg_user_01',
      sessionID: sessionId,
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'anthropic', modelID: 'claude' },
    };
    const assistantInfo = {
      id: 'msg_asst_01',
      sessionID: sessionId,
      role: 'assistant',
      time: { created: 2, completed: 3 },
      parentID: 'msg_user_01',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };

    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [
        {
          info: userInfo,
          parts: [
            {
              id: 'prt_q',
              sessionID: sessionId,
              messageID: 'msg_user_01',
              type: 'text',
              text: 'Question about the queue',
            },
          ],
        },
        {
          info: assistantInfo,
          parts: [
            // Persisted identity `id` + `messageID`, no `sessionID`, unknown body.
            { id: 'prt_future_01', messageID: 'msg_asst_01', type: 'future-safe-part' },
            {
              id: 'prt_t_ok',
              sessionID: sessionId,
              messageID: 'msg_asst_01',
              type: 'text',
              text: 'latest answer',
            },
          ],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request(`http://local/session/${sessionId}/messages?limit=50`, { method: 'GET' }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      history: {
        messages: [
          { info: { id: 'msg_user_01' } },
          {
            info: { id: 'msg_asst_01' },
            parts: [{ id: 'prt_t_ok', type: 'text', text: 'latest answer' }],
          },
        ],
        omittedItemCount: 1,
      },
    });
  });

  it('still degrades the page to invalid_data when a part has no persisted identity', async () => {
    // `SessionItemSchema` rejects a part without both `id` and `messageID`, so
    // such a part is corrupt rather than merely unreadable by this build: the
    // page keeps surfacing it as `invalid_data` instead of dropping it.
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ session_id: sessionId }]);

    const userInfo = {
      id: 'msg_user_01',
      sessionID: sessionId,
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'anthropic', modelID: 'claude' },
    };
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [
        {
          info: userInfo,
          parts: [{ id: 'prt_orphan', type: 'text', text: 'orphan messageID' }],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request(`http://local/session/${sessionId}/messages?limit=50`, { method: 'GET' }),
      makeTestEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      history: { kind: 'invalid_data' },
    });
  });

  it.each(
    [
      { route: 'legacy', stages: ['access_checks'] },
      { route: 'legacy', stages: ['access_checks', 'delete_transaction'] },
      { route: 'scoped personal', stages: ['delete_transaction', 'erase_worklist'] },
      { route: 'scoped personal retry', stages: ['delete_transaction', 'retirement_lookup'] },
      {
        route: 'managed personal retry',
        stages: ['access_checks', 'delete_transaction', 'retirement_lookup'],
      },
    ].map(({ route, stages }) => ({ route, stages, stalledStage: stages.at(-1) }))
  )(
    '$route DELETE retains $stalledStage when canceled before completion',
    async ({ route, stages, stalledStage }) => {
      const sessionId = 'ses_12345678901234567890123456';
      const suppliedId = crypto.randomUUID();
      const deleteAttemptKey = createHash('sha256')
        .update(`x-kilo-session-delete-attempt-id:${suppliedId}`)
        .digest('hex');
      const controller = new AbortController();
      const suffix =
        route === 'managed personal retry'
          ? '/managed-personal?cloudAgentSessionId=workspace_12345678-1234-4234-9234-123456789abc'
          : '';
      const request = new Request(`http://localhost/session/${sessionId}${suffix}`, {
        method: 'DELETE',
        headers: { [SESSION_DELETE_ATTEMPT_ID_HEADER]: suppliedId },
        signal: controller.signal,
      });
      const entered = Promise.withResolvers<void>();
      const worklist = Promise.withResolvers<unknown[]>();
      const stall = () => {
        entered.resolve();
        return new Promise<never>((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          });
        });
      };
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      if (route === 'legacy') {
        fns.executeResult.mockResolvedValueOnce({
          rows: [{ session_id: sessionId, has_access: true }],
        });
      }
      if (stalledStage === 'access_checks') {
        vi.mocked(resolveAccessibleKiloSession).mockImplementationOnce(stall);
      } else if (stalledStage === 'delete_transaction') {
        fns.transaction.mockImplementationOnce(stall);
      } else if (stalledStage === 'retirement_lookup') {
        fns.retirementResult.mockImplementationOnce(stall);
      } else if (stalledStage === 'erase_worklist') {
        fns.executeResult.mockResolvedValueOnce({ rows: [{ session_id: sessionId }] });
        fns.selectResult
          .mockResolvedValueOnce([{ blocked_at: null, blocked_reason: null }])
          .mockResolvedValueOnce([
            {
              session_id: sessionId,
              organization_id: null,
              cloud_agent_session_id: null,
              cloud_agent_worktree_id: null,
              cloud_agent_session_scope_id: null,
            },
          ]);
        fns.deleteResult.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
        fns.retirementResult.mockImplementationOnce(() => {
          entered.resolve();
          return worklist.promise;
        });
      }

      const app = makeApiApp({
        userBearer: route.startsWith('scoped personal') ? 'uts' : undefined,
      });
      app.onError(error => {
        throw error;
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const outcome = Promise.resolve(app.fetch(request, makeTestEnv())).catch(
          (error: unknown) => error
        );
        await Promise.race([
          entered.promise,
          outcome.then(() => {
            throw new Error('Delete completed before the stalled stage');
          }),
        ]);
        const canceled = new Promise<unknown>(resolve => {
          request.signal.addEventListener('abort', () => resolve(request.signal.reason), {
            once: true,
          });
        });
        controller.abort();
        expect(await Promise.race([outcome, canceled])).toBe(request.signal.reason);
        if (stalledStage !== 'erase_worklist') expect(await outcome).toBe(request.signal.reason);
        const lines = log.mock.calls.map(([line]) => String(line));
        expect(lines.join('\n')).not.toContain(suppliedId);
        expect(
          lines
            .filter(line => line.includes('session_ingest_delete_stage_entered'))
            .map(line => JSON.parse(line))
        ).toEqual(
          stages.map((stage, index) => ({
            event: 'session_ingest_delete_stage_entered',
            deleteAttemptKey,
            stage,
            stageSequence: index + 1,
          }))
        );
        if (stalledStage === 'erase_worklist') {
          worklist.resolve([]);
          expect(await outcome).toMatchObject({ status: 200 });
        }
      } finally {
        worklist.resolve([]);
        log.mockRestore();
      }
    }
  );

  /**
   * Fails on the wait itself when the request settles before the stage the
   * budget bounds, instead of hanging until the test timeout and hiding the
   * status that ended it.
   */
  async function awaitStartedOrEarlyResponse(
    started: Promise<void>,
    responsePromise: Promise<Response> | Response,
    stage: string
  ): Promise<void> {
    let entered = false;
    await Promise.race([
      started.then(() => {
        entered = true;
      }),
      Promise.resolve(responsePromise).then(res => {
        if (!entered) {
          throw new Error(`${stage} never ran: request settled early with HTTP ${res.status}`);
        }
      }),
    ]);
  }

  function prepareLegacyTreeDelete(sessionId: string) {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    // The worktree lookup finds no workspace to check.
    fns.selectResult.mockResolvedValueOnce([{ worktreeId: null, scopeId: null }]);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult.mockResolvedValueOnce([
      {
        session_id: sessionId,
        parent_session_id: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        created_on_platform: null,
        cloud_agent_session_scope_id: null,
      },
    ]);
    return { db, fns };
  }

  function legacyDeleteRequest(sessionId: string) {
    return new Request(`http://local/session/${sessionId}`, {
      method: 'DELETE',
      headers: { [SESSION_DELETE_ATTEMPT_ID_HEADER]: crypto.randomUUID() },
    });
  }

  const setDeleteTestTimeout = setTimeout;
  const clearDeleteTestTimeout = clearTimeout;

  function startLegacyDelete(sessionId: string) {
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const response = Promise.resolve(
      makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv(), {
        waitUntil,
      } as unknown as ExecutionContext)
    );
    return {
      response,
      waitUntil,
      async waitForEntry(entered: Promise<void>, operation: string) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            entered,
            response.then(({ status }) => {
              throw new Error(`Delete answered HTTP ${status} before ${operation}`);
            }),
            new Promise<never>((_resolve, reject) => {
              timeout = setDeleteTestTimeout(
                () => reject(new Error(`Delete did not reach ${operation}`)),
                1_000
              );
            }),
          ]);
        } finally {
          if (timeout !== undefined) clearDeleteTestTimeout(timeout);
        }
      },
      async drain() {
        await Promise.allSettled([response]);
        await Promise.allSettled(waitUntil.mock.calls.map(([work]) => work));
      },
    };
  }

  it('DELETE /session/:sessionId answers cleanupPending when access eviction misses its budget', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    prepareLegacyTreeDelete(sessionId);
    const cachedSessions = new Set([sessionId]);
    const evictionEntered = Promise.withResolvers<void>();
    const firstEviction = Promise.withResolvers<void>();
    const retryEviction = Promise.withResolvers<void>();
    let evictionAttempts = 0;
    const sessionCache = {
      remove: vi.fn(async (id: string) => {
        evictionAttempts += 1;
        if (evictionAttempts === 1) {
          evictionEntered.resolve();
          await firstEviction.promise;
        } else await retryEviction.promise;
        cachedSessions.delete(id);
      }),
      has: (id: string) => cachedSessions.has(id),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    } as never);
    const connectionStub = { clearSession: vi.fn(async () => undefined) };
    vi.mocked(getUserConnectionDO).mockReturnValue(connectionStub as never);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const request = startLegacyDelete(sessionId);
    try {
      await request.waitForEntry(evictionEntered.promise, 'access eviction');
      expect(sessionCache.remove).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SESSION_DELETE_CONFIRM_BUDGET_MS);
      const res = await request.response;

      // The answer arrives at the confirmation budget, not at the wider cleanup
      // bound.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, cleanupPending: true });
      // The cache entry is still there when the caller is told about the delete.
      expect(sessionCache.has(sessionId)).toBe(true);

      // The handoff retries the eviction, so a cached read is refused afterwards.
      expect(request.waitUntil).toHaveBeenCalledTimes(1);
      retryEviction.resolve();
      await request.waitUntil.mock.calls[0]?.[0];
      expect(sessionCache.has(sessionId)).toBe(false);
      expect(connectionStub.clearSession).toHaveBeenCalledWith(sessionId);

      const stages = log.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('session_ingest_delete_stage_entered'));
      expect(stages).toHaveLength(3);
      expect(warnLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        type: 'session_delete_cleanup_pending',
        code: 'eviction_budget_exceeded',
        sessionCount: 1,
      });
      expect(errorLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        type: 'session_delete_cleanup_failed',
        sessionCount: 1,
        failedCount: 1,
        failures: [{ object: 'access_cache', code: 'deadline_exceeded', count: 1 }],
      });
    } finally {
      firstEviction.resolve();
      retryEviction.resolve();
      await request.drain();
      vi.useRealTimers();
      log.mockRestore();
      warnLog.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('DELETE /session/:sessionId answers success only after access eviction, then hands off the rest', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    prepareLegacyTreeDelete(sessionId);
    const eviction = Promise.withResolvers<void>();
    const evictionEntered = Promise.withResolvers<void>();
    const sessionCache = {
      remove: vi.fn(() => {
        evictionEntered.resolve();
        return eviction.promise;
      }),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    const ingestClear = Promise.withResolvers<void>();
    const ingestStub = {
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(() => ingestClear.promise),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const connectionClear = Promise.withResolvers<void>();
    const connectionStub = { clearSession: vi.fn(() => connectionClear.promise) };
    vi.mocked(getUserConnectionDO).mockReturnValue(connectionStub as never);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const request = startLegacyDelete(sessionId);
    try {
      let settled = false;
      void request.response.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await request.waitForEntry(evictionEntered.promise, 'access eviction');
      await new Promise<void>(resolve => setTimeout(resolve, 0));

      // The access eviction still holds the answer, and the rest has not started.
      expect(settled).toBe(false);
      expect(ingestStub.clear).not.toHaveBeenCalled();
      expect(request.waitUntil).not.toHaveBeenCalled();

      eviction.resolve();
      const res = await request.response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(request.waitUntil).toHaveBeenCalledTimes(1);
      expect(ingestStub.clear).toHaveBeenCalledWith({ kiloUserId: 'usr_test', sessionId });
      expect(connectionStub.clearSession).toHaveBeenCalledWith(sessionId);
      expect(
        log.mock.calls
          .map(([line]) => String(line))
          .filter(line => line.includes('session_ingest_delete_stage_entered'))
          .map(line => JSON.parse(line).stage)
      ).toEqual(['access_checks', 'delete_transaction', 'durable_object_cleanup']);

      ingestClear.resolve();
      connectionClear.resolve();
      await request.waitUntil.mock.calls[0]?.[0];
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      eviction.resolve();
      ingestClear.resolve();
      connectionClear.resolve();
      await request.drain();
      log.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('DELETE /session/:sessionId revokes the share generations inside the delete transaction', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { fns } = prepareLegacyTreeDelete(sessionId);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => undefined),
    } as never);
    const ingestStub = {
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const response = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv(), {
      waitUntil: vi.fn(),
    } as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    expect(fns.delete).toHaveBeenCalledWith(shared_cloud_agent_sessions);
    const dialect = new PgDialect();
    const shareDeletePredicate = fns.deleteWhere.mock.calls
      .map(([predicate]) => predicate)
      .find(
        predicate =>
          predicate instanceof SQL &&
          dialect.sqlToQuery(predicate).sql.includes('"shared_cloud_agent_sessions"')
      );
    if (!(shareDeletePredicate instanceof SQL)) {
      throw new Error('Expected share delete predicate');
    }
    const shareDeleteQuery = dialect.sqlToQuery(shareDeletePredicate);
    expect(shareDeleteQuery.sql.toLowerCase()).not.toContain('revoked_at');
    expect(shareDeleteQuery.params).toEqual(['usr_test', sessionId]);
  });

  it('DELETE /session/:sessionId keeps the cleanup handoff running after an early clear failure', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    prepareLegacyTreeDelete(sessionId);
    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    const ingestStub = {
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => {
        throw new Error('ingest unavailable');
      }),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const connectionClear = Promise.withResolvers<void>();
    const connectionStub = { clearSession: vi.fn(() => connectionClear.promise) };
    vi.mocked(getUserConnectionDO).mockReturnValue(connectionStub as never);

    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv(), {
        waitUntil,
      } as unknown as ExecutionContext);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });

      const cleanup = waitUntil.mock.calls[0]?.[0] ?? Promise.resolve();
      let settled = false;
      void cleanup.then(() => {
        settled = true;
      });
      await new Promise<void>(resolve => setTimeout(resolve, 0));

      // The failed ingest clear did not end the handoff while the connection
      // clear still runs.
      expect(settled).toBe(false);
      expect(connectionStub.clearSession).toHaveBeenCalledTimes(1);

      connectionClear.resolve();
      await cleanup;
      expect(settled).toBe(true);
      expect(errorLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        type: 'session_delete_cleanup_failed',
        sessionCount: 1,
        failedCount: 1,
        failures: [{ object: 'ingest', code: 'do_error', count: 1 }],
      });
      // The structured line carries a fixed code, never the exception text.
      expect(errorLog.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain(
        'ingest unavailable'
      );
    } finally {
      connectionClear.resolve();
      warnLog.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('DELETE /session/:sessionId ends the cleanup handoff at its deadline', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    prepareLegacyTreeDelete(sessionId);
    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    const ingestStub = {
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(() => new Promise<void>(() => {})),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as never);

    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv(), {
        waitUntil,
      } as unknown as ExecutionContext);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });

      const cleanup = waitUntil.mock.calls[0]?.[0] ?? Promise.resolve();
      let settled = false;
      void cleanup.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(SESSION_DELETE_CLEANUP_BUDGET_MS);
      await cleanup;

      expect(settled).toBe(true);
      expect(errorLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        type: 'session_delete_cleanup_failed',
        sessionCount: 1,
        failedCount: 1,
        failures: [{ object: 'ingest', code: 'deadline_exceeded', count: 1 }],
      });
    } finally {
      vi.useRealTimers();
      warnLog.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('DELETE /session/:sessionId answers success only after the ingest marker is written', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    prepareLegacyTreeDelete(sessionId);
    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    const marker = Promise.withResolvers<void>();
    const markerEntered = Promise.withResolvers<void>();
    const ingestStub = {
      markDeleted: vi.fn(() => {
        markerEntered.resolve();
        return marker.promise;
      }),
      clear: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as never);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const request = startLegacyDelete(sessionId);
    try {
      let settled = false;
      void request.response.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await request.waitForEntry(markerEntered.promise, 'ingest marker');
      await new Promise<void>(resolve => setTimeout(resolve, 0));

      // The marker write holds the answer, and physical cleanup has not started.
      expect(settled).toBe(false);
      expect(ingestStub.markDeleted).toHaveBeenCalledWith('usr_test', sessionId);
      expect(ingestStub.clear).not.toHaveBeenCalled();

      marker.resolve();
      const res = await request.response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(request.waitUntil).toHaveBeenCalledTimes(1);
      expect(ingestStub.clear).toHaveBeenCalledWith({ kiloUserId: 'usr_test', sessionId });
      await request.waitUntil.mock.calls[0]?.[0];
    } finally {
      marker.resolve();
      await request.drain();
      log.mockRestore();
    }
  });

  it('DELETE /session/:sessionId answers cleanupPending when the ingest marker misses its budget', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    prepareLegacyTreeDelete(sessionId);
    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    const marker = Promise.withResolvers<void>();
    const markerEntered = Promise.withResolvers<void>();
    const ingestStub = {
      markDeleted: vi.fn(() => {
        markerEntered.resolve();
        return marker.promise;
      }),
      clear: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as never);

    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const request = startLegacyDelete(sessionId);
    try {
      await request.waitForEntry(markerEntered.promise, 'ingest marker');
      expect(ingestStub.markDeleted).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SESSION_DELETE_CONFIRM_BUDGET_MS);
      const res = await request.response;

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, cleanupPending: true });
      // The physical clear still runs in the handoff and writes the marker again.
      expect(ingestStub.clear).toHaveBeenCalledWith({ kiloUserId: 'usr_test', sessionId });
      await request.waitUntil.mock.calls[0]?.[0];

      expect(warnLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        type: 'session_delete_cleanup_pending',
        code: 'marker_budget_exceeded',
        sessionCount: 1,
      });
      expect(errorLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        type: 'session_delete_cleanup_failed',
        sessionCount: 1,
        failedCount: 1,
        failures: [{ object: 'ingest_marker', code: 'deadline_exceeded', count: 1 }],
      });
    } finally {
      marker.resolve();
      await request.drain();
      vi.useRealTimers();
      warnLog.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('DELETE /session/:sessionId revokes read access while the stored content remains', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const actualSessionAccess = await vi.importActual<typeof SessionAccessModule>(
      '../services/session-access'
    );
    vi.mocked(resolveAccessibleKiloSession).mockImplementation(
      actualSessionAccess.resolveAccessibleKiloSession
    );
    const cachedSessions = new Map<
      string,
      { sessionId: string; organizationId: string | null; cloudAgentSessionScopeId: string | null }
    >();
    const sessionCache = {
      getAccess: vi.fn(async (id: string) => cachedSessions.get(id) ?? null),
      getAccessWithEpoch: vi.fn(async (id: string) => ({
        access: cachedSessions.get(id) ?? null,
        epoch: 0,
      })),
      putValidated: vi.fn(
        async (entry: {
          sessionId: string;
          organizationId: string | null;
          cloudAgentSessionScopeId: string | null;
        }) => {
          cachedSessions.set(entry.sessionId, entry);
        }
      ),
      remove: vi.fn(async (id: string) => {
        cachedSessions.delete(id);
      }),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(sessionCache as never);
    const clearStall = Promise.withResolvers<void>();
    const ingestState = { content: true };
    const ingestStub = {
      readSessionDiff: vi.fn(async () => ({ kind: 'value' as const, files: [] })),
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => {
        await clearStall.promise;
        ingestState.content = false;
      }),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as never);
    // Warm access answers from the database and fills the cache.
    fns.selectResult
      // The manifest membership read runs first; this historical row has none.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          kiloSessionId: sessionId,
          organizationId: null,
          cloudAgentSessionScopeId: null,
        },
      ])
      // Delete: the worktree lookup, then the deleted rows.
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: null }])
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ]);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    try {
      const warm = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/diff`, { method: 'GET' }),
        makeTestEnv()
      );
      expect(warm.status).toBe(200);
      expect(cachedSessions.has(sessionId)).toBe(true);
      expect(ingestStub.readSessionDiff).toHaveBeenCalledTimes(1);

      const removed = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv(), {
        waitUntil,
      } as unknown as ExecutionContext);
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({ success: true });
      expect(cachedSessions.has(sessionId)).toBe(false);
      expect(ingestStub.markDeleted).toHaveBeenCalledWith('usr_test', sessionId);
      expect(ingestStub.clear).toHaveBeenCalledWith({ kiloUserId: 'usr_test', sessionId });
      // Physical cleanup is stalled, so the stored content is still there.
      expect(ingestState.content).toBe(true);

      const denied = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/diff`, { method: 'GET' }),
        makeTestEnv()
      );
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({ success: false, error: 'session_not_found' });
      // Access resolution refused the read before the stored content was read.
      expect(ingestStub.readSessionDiff).toHaveBeenCalledTimes(1);
      expect(ingestState.content).toBe(true);

      clearStall.resolve();
      await waitUntil.mock.calls[0]?.[0];
      expect(ingestState.content).toBe(false);
    } finally {
      clearStall.resolve();
      log.mockRestore();
    }
  });

  it.each([undefined, 'not-an-opaque-attempt-id'])(
    'DELETE /session/:sessionId does not log a missing or invalid attempt ID (%s)',
    async attemptId => {
      const sessionId = 'ses_12345678901234567890123456';
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);
      fns.selectResult.mockResolvedValueOnce([]).mockResolvedValueOnce([{ session_id: sessionId }]);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const result = await makeApiApp().fetch(
          new Request(`http://localhost/session/${sessionId}`, {
            method: 'DELETE',
            headers:
              attemptId === undefined ? {} : { [SESSION_DELETE_ATTEMPT_ID_HEADER]: attemptId },
          }),
          makeTestEnv()
        );
        expect(result.status).toBe(404);
        expect(await result.json()).toEqual({ success: false, error: 'session_not_found' });
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    }
  );

  it('DELETE /session/:sessionId revokes cache, clears DO, and deletes descendants child-first', async () => {
    const parentSessionId = 'ses_12345678901234567890123456';
    const childSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
      kiloSessionId: parentSessionId,
      organizationId: null,
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
    fns.executeResult.mockResolvedValueOnce({
      rows: [
        { session_id: childSessionId, has_access: true },
        { session_id: parentSessionId, has_access: true },
      ],
    });
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: 'cloud-agent-session-scope-1' }])
      .mockResolvedValueOnce([{ worktreeId: null }]);
    // Rows selected for session.deleted events
    fns.selectResult.mockResolvedValueOnce([
      {
        session_id: parentSessionId,
        parent_session_id: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        created_on_platform: null,
        cloud_agent_session_scope_id: 'cloud-agent-session-scope-1',
      },
      {
        session_id: childSessionId,
        parent_session_id: parentSessionId,
        organization_id: null,
        git_url: null,
        git_branch: null,
        created_on_platform: null,
        cloud_agent_session_scope_id: 'cloud-agent-session-scope-1',
      },
    ]);

    const sessionCache = {
      remove: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const ingestStub = {
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const connectionStub = { clearSession: vi.fn(async () => undefined) };
    vi.mocked(getUserConnectionDO).mockReturnValue(connectionStub as never);

    const app = makeApiApp();
    const env = makeTestEnv();
    const res = await app.fetch(
      new Request(`http://local/session/${parentSessionId}`, {
        method: 'DELETE',
      }),
      env
    );

    expect(res.status).toBe(200);

    const deletedRowsPredicate = fns.selectWhere.mock.calls
      .map(([predicate]) => predicate)
      .find(
        predicate =>
          predicate instanceof SQL &&
          new PgDialect().sqlToQuery(predicate).sql.includes('"session_id" in')
      );
    if (!(deletedRowsPredicate instanceof SQL)) {
      throw new Error('Expected pre-delete predicate');
    }
    const dialect = new PgDialect();
    const deletedRowsQuery = dialect.sqlToQuery(deletedRowsPredicate);
    expect(deletedRowsQuery.sql).toContain(
      '"cli_sessions_v2"."session_id" in ($1, $2) and "cli_sessions_v2"."kilo_user_id" = $3'
    );
    expect(deletedRowsQuery.params).toEqual([childSessionId, parentSessionId, 'usr_test']);
    expect(fns.selectFor).toHaveBeenCalledWith('update');

    expect(fns.deleteWhere).toHaveBeenCalledTimes(3);
    const deletedSessionParams = fns.deleteWhere.mock.calls.map(([predicate]) => {
      if (!(predicate instanceof SQL)) {
        throw new Error('Expected delete predicate');
      }
      return dialect.sqlToQuery(predicate).params;
    });
    expect(deletedSessionParams).toEqual([
      [childSessionId, 'usr_test'],
      [parentSessionId, 'usr_test'],
      ['usr_test', childSessionId, parentSessionId],
    ]);
    expect(sessionCache.remove).toHaveBeenNthCalledWith(1, childSessionId);
    expect(sessionCache.remove).toHaveBeenNthCalledWith(2, parentSessionId);
    expect(getSessionIngestDO).toHaveBeenNthCalledWith(1, env, {
      kiloUserId: 'usr_test',
      sessionId: childSessionId,
    });
    expect(getSessionIngestDO).toHaveBeenNthCalledWith(2, env, {
      kiloUserId: 'usr_test',
      sessionId: parentSessionId,
    });
    expect(ingestStub.clear).toHaveBeenCalledTimes(2);
    expect(getUserConnectionDO).toHaveBeenCalledWith(env, { kiloUserId: 'usr_test' });
    expect(connectionStub.clearSession.mock.calls).toEqual([[childSessionId], [parentSessionId]]);
    expect(notifyUserSessionEvent).toHaveBeenNthCalledWith(1, env, 'usr_test', {
      type: 'session.deleted',
      data: {
        source: 'v2',
        sessionId: childSessionId,
        parentSessionId: parentSessionId,
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        createdOnPlatform: null,
        deletedAt: expect.any(String),
      },
    });
    expect(notifyUserSessionEvent).toHaveBeenNthCalledWith(2, env, 'usr_test', {
      type: 'session.deleted',
      data: {
        source: 'v2',
        sessionId: parentSessionId,
        parentSessionId: null,
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        createdOnPlatform: null,
        deletedAt: expect.any(String),
      },
    });
  });

  it('records a verified hosted binding and tombstones it after the generic tree delete', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: null }])
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          cloud_agent_session_id: cloudAgentSessionId,
          cloud_agent_worktree_id: null,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          status: 'admitted',
          canonical_result: {
            hostedBindings: [
              {
                kiloSessionId: sessionId,
                organizationId: null,
                cloudAgentSessionId,
              },
            ],
          },
        },
      ]);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    } as never);
    tombstoneSessionSyncMock.mockResolvedValue('deleted');

    const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(tombstoneSessionSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: 'usr_test',
        organizationId: null,
        kiloSessionId: sessionId,
        cloudAgentSessionId,
      })
    );
  });

  it('reports pending cleanup when the recorded hosted tombstone is refused', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: null }])
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          cloud_agent_session_id: cloudAgentSessionId,
          cloud_agent_worktree_id: null,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          status: 'admitted',
          canonical_result: {
            hostedBindings: [
              {
                kiloSessionId: sessionId,
                organizationId: null,
                cloudAgentSessionId,
              },
            ],
          },
        },
      ]);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    } as never);
    tombstoneSessionSyncMock.mockResolvedValue('failed');

    const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv());

    // The PostgreSQL delete committed; only the hosted transcript is pending and replayable.
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, cleanupPending: true });
    expect(fns.deleteWhere).toHaveBeenCalled();
  });

  it('logs a safe reason when the hosted tombstone query fails', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: null }])
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          cloud_agent_session_id: cloudAgentSessionId,
          cloud_agent_worktree_id: null,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          status: 'admitted',
          canonical_result: {
            hostedBindings: [
              {
                kiloSessionId: sessionId,
                organizationId: null,
                cloudAgentSessionId,
              },
            ],
          },
        },
      ]);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => undefined),
    } as never);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      markDeleted: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    } as never);
    tombstoneSessionSyncMock.mockRejectedValue(new Error(`query failed for usr_test ${sessionId}`));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv());

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ success: true, cleanupPending: true });
      const logged = errorSpy.mock.calls
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain(sessionId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers a retryable failure and logs safely when the hosted-delete ledger write fails', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: null }])
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          cloud_agent_session_id: cloudAgentSessionId,
          cloud_agent_worktree_id: null,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ]);
    const failure = new DrizzleQueryError(
      'insert into operation_ledgers (kilo_user_id, operation_key) values ($1, $2)',
      ['usr_test', sessionId],
      new Error(`ledger write failed for usr_test ${sessionId}`)
    );
    fns.insertResult.mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv());

      // The transaction rolled back, so the delete is retryable and not a pending cleanup.
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual({
        success: false,
        error: 'session_delete_retry',
      });
      expect(fns.deleteWhere).toHaveBeenCalled();
      expect(tombstoneSessionSyncMock).not.toHaveBeenCalled();
      expect(errorSpy.mock.calls).toStrictEqual([
        ['hosted_delete_failed', { route: 'http_delete', reason: 'database_error' }],
      ]);
      const logged = [...errorSpy.mock.calls, ...logSpy.mock.calls]
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain(sessionId);
      expect(logged).not.toContain('ledger write failed');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('sanitizes a database failure on an aborted request instead of rethrowing the abort', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: null, scopeId: null }])
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          cloud_agent_session_id: null,
          cloud_agent_worktree_id: null,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ]);
    const failure = new DrizzleQueryError(
      'delete from cli_sessions_v2 where kilo_user_id = $1',
      ['usr_test'],
      new Error(`delete failed for usr_test ${sessionId}`)
    );
    fns.transaction.mockRejectedValueOnce(failure);
    const controller = new AbortController();
    controller.abort();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}`, {
          method: 'DELETE',
          headers: { [SESSION_DELETE_ATTEMPT_ID_HEADER]: crypto.randomUUID() },
          signal: controller.signal,
        }),
        makeTestEnv()
      );

      // The signal is aborted, but the failure is not the abort: it must take the sanitized path.
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual({
        success: false,
        error: 'session_delete_retry',
      });
      expect(errorSpy.mock.calls).toStrictEqual([
        ['hosted_delete_failed', { route: 'http_delete', reason: 'database_error' }],
      ]);
      const logged = [...errorSpy.mock.calls, ...logSpy.mock.calls]
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain(sessionId);
      expect(logged).not.toContain('delete failed');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('rejects a revoked organization member before any hosted tombstone', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: false }],
    });
    fns.selectResult.mockResolvedValueOnce([{ worktreeId: null, scopeId: null }]);

    const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv());

    expect(res.status).toBe(404);
    expect(tombstoneSessionSyncMock).not.toHaveBeenCalled();
    expect(fns.deleteWhere).not.toHaveBeenCalled();
  });

  it('rejects deleting the final workspace root before any hosted tombstone', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [{ session_id: sessionId, has_access: true }],
    });
    fns.selectResult
      // isWorktreeSessionDeleting: the session names a workspace, and the workspace is live.
      .mockResolvedValueOnce([{ worktreeId, scopeId: null }])
      .mockResolvedValueOnce([{ started: null }])
      // The rows selected for deletion, including the verified hosted binding.
      .mockResolvedValueOnce([
        {
          session_id: sessionId,
          parent_session_id: null,
          organization_id: null,
          cloud_agent_session_id: cloudAgentSessionId,
          cloud_agent_worktree_id: worktreeId,
          git_url: null,
          git_branch: null,
          created_on_platform: null,
          cloud_agent_session_scope_id: null,
        },
      ])
      // lockAndAssertWorkspaceRootSurvives: the live workspace row, then only itself as a root.
      .mockResolvedValueOnce([
        { deletionStartedAt: null, organizationId: null, ownerId: 'usr_test' },
      ])
      .mockResolvedValueOnce([
        {
          sessionId,
          cloudAgentSessionId,
          worktreeId,
          parentSessionId: null,
        },
      ]);

    const res = await makeApiApp().fetch(legacyDeleteRequest(sessionId), makeTestEnv());

    expect(res.status).toBe(409);
    expect(tombstoneSessionSyncMock).not.toHaveBeenCalled();
    expect(fns.deleteWhere).not.toHaveBeenCalled();
  });

  it('DELETE /session/:sessionId rejects the cascade when a descendant is inaccessible', async () => {
    const parentSessionId = 'ses_12345678901234567890123456';
    const childSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.executeResult.mockResolvedValueOnce({
      rows: [
        { session_id: childSessionId, has_access: false },
        { session_id: parentSessionId, has_access: true },
      ],
    });

    const app = makeApiApp();
    const res = await app.fetch(
      new Request(`http://local/session/${parentSessionId}`, { method: 'DELETE' }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'session_not_found' });
    expect(fns.delete).not.toHaveBeenCalled();
  });

  it('DELETE /session/:sessionId clears DO/cache when the owned row is already gone', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);
    fns.selectResult.mockResolvedValue([]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const env = makeTestEnv();
    const res = await makeApiApp().fetch(
      new Request(`http://local/session/${sessionId}`, { method: 'DELETE' }),
      env
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      success: false,
      error: 'session_not_found',
      cleanup: 'done',
    });
    expect(fns.delete).not.toHaveBeenCalled();
    expect(fns.executeResult).not.toHaveBeenCalled();
    expect(sessionCache.remove).toHaveBeenCalledWith(sessionId);
    expect(getSessionIngestDO).toHaveBeenCalledWith(env, {
      kiloUserId: 'usr_test',
      sessionId,
    });
    expect(ingestStub.clear).toHaveBeenCalledTimes(1);
  });

  it('DELETE /session/:sessionId service audience deletes an org session without membership', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);
    const orgSession = {
      session_id: sessionId,
      parent_session_id: null,
      organization_id: '11111111-1111-4111-8111-111111111111',
      git_url: null,
      git_branch: null,
      created_on_platform: null,
      cloud_agent_session_scope_id: null,
      cloud_agent_session_id: 'workspace_12345678-1234-4234-9234-123456789abc',
      cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc',
    };
    fns.selectResult
      .mockResolvedValueOnce([{ worktreeId: orgSession.cloud_agent_worktree_id, scopeId: null }])
      .mockResolvedValueOnce([{ started: null }])
      .mockResolvedValueOnce([orgSession])
      .mockResolvedValueOnce([{ worktreeId: orgSession.cloud_agent_worktree_id }])
      .mockResolvedValueOnce([orgSession])
      .mockResolvedValueOnce([]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const env = makeTestEnv();
    const res = await makeApiApp({ deletionAudience: true }).fetch(
      new Request(`http://local/session/${sessionId}`, { method: 'DELETE' }),
      env
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(resolveAccessibleKiloSession).not.toHaveBeenCalled();
    expect(fns.deleteWhere).toHaveBeenCalledTimes(2);
    const dialect = new PgDialect();
    const deletePredicates = fns.deleteWhere.mock.calls.map(([predicate]) => {
      if (!(predicate instanceof SQL)) {
        throw new Error('Expected delete predicate');
      }
      return dialect.sqlToQuery(predicate);
    });
    const shareDeleteQuery = deletePredicates.find(query =>
      query.sql.includes('"shared_cloud_agent_sessions"')
    );
    if (!shareDeleteQuery) throw new Error('Expected share delete predicate');
    expect(shareDeleteQuery.sql.toLowerCase()).not.toContain('revoked_at');
    expect(shareDeleteQuery.params).toEqual(['usr_test', sessionId]);
    const sessionDeleteQuery = deletePredicates.find(
      query => !query.sql.includes('"shared_cloud_agent_sessions"')
    );
    expect(sessionDeleteQuery?.params).toEqual([sessionId, 'usr_test']);
    expect(sessionCache.remove).toHaveBeenCalledWith(sessionId);
    expect(ingestStub.clear).toHaveBeenCalledTimes(1);
  });

  it('DELETE /session/:sessionId service audience returns 409 when the row is not a leaf', async () => {
    const parentSessionId = 'ses_12345678901234567890123456';
    const childSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const parentRow = {
      session_id: parentSessionId,
      parent_session_id: null,
      organization_id: null,
      git_url: null,
      git_branch: null,
      created_on_platform: null,
      cloud_agent_session_scope_id: null,
    };
    fns.selectResult
      .mockResolvedValueOnce([parentRow])
      .mockResolvedValueOnce([parentRow])
      .mockResolvedValueOnce([parentRow])
      .mockResolvedValueOnce([{ session_id: childSessionId }]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const res = await makeApiApp({ deletionAudience: true }).fetch(
      new Request(`http://local/session/${parentSessionId}`, { method: 'DELETE' }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'session_not_leaf' });
    expect(fns.delete).not.toHaveBeenCalled();
    expect(sessionCache.remove).not.toHaveBeenCalled();
    expect(ingestStub.clear).not.toHaveBeenCalled();
  });

  it('DELETE /session/:sessionId service audience deletes only the selected leaf', async () => {
    const parentSessionId = 'ses_12345678901234567890123456';
    const childSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const childRow = {
      session_id: childSessionId,
      parent_session_id: parentSessionId,
      organization_id: null,
      git_url: null,
      git_branch: null,
      created_on_platform: null,
      cloud_agent_session_scope_id: null,
    };
    fns.selectResult
      .mockResolvedValueOnce([childRow])
      .mockResolvedValueOnce([childRow])
      .mockResolvedValueOnce([childRow])
      .mockResolvedValueOnce([]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const env = makeTestEnv();
    const res = await makeApiApp({ deletionAudience: true }).fetch(
      new Request(`http://local/session/${childSessionId}`, { method: 'DELETE' }),
      env
    );

    expect(res.status).toBe(200);
    expect(fns.deleteWhere).toHaveBeenCalledTimes(2);
    const dialect = new PgDialect();
    const deletePredicates = fns.deleteWhere.mock.calls.map(([predicate]) => {
      if (!(predicate instanceof SQL)) {
        throw new Error('Expected delete predicate');
      }
      return dialect.sqlToQuery(predicate);
    });
    const shareDeleteQuery = deletePredicates.find(query =>
      query.sql.includes('"shared_cloud_agent_sessions"')
    );
    if (!shareDeleteQuery) throw new Error('Expected share delete predicate');
    expect(shareDeleteQuery.sql.toLowerCase()).not.toContain('revoked_at');
    expect(shareDeleteQuery.params).toEqual(['usr_test', childSessionId]);
    const sessionDeleteQuery = deletePredicates.find(
      query => !query.sql.includes('"shared_cloud_agent_sessions"')
    );
    expect(sessionDeleteQuery?.params).toEqual([childSessionId, 'usr_test']);
    expect(sessionCache.remove).toHaveBeenCalledTimes(1);
    expect(sessionCache.remove).toHaveBeenCalledWith(childSessionId);
    expect(getSessionIngestDO).toHaveBeenCalledTimes(1);
    expect(getSessionIngestDO).toHaveBeenCalledWith(env, {
      kiloUserId: 'usr_test',
      sessionId: childSessionId,
    });
  });

  it('DELETE /session/:sessionId service audience refuses a session whose worktree is deleting', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult
      .mockResolvedValueOnce([
        { worktreeId: 'worktree_12345678-1234-4234-9234-123456789abc', scopeId: null },
      ])
      .mockResolvedValueOnce([{ started: '2026-11-06T00:00:00.000Z' }]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const res = await makeApiApp({ deletionAudience: true }).fetch(
      new Request(`http://local/session/${sessionId}`, { method: 'DELETE' }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'worktree_deleting' });
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.delete).not.toHaveBeenCalled();
    expect(sessionCache.remove).not.toHaveBeenCalled();
    expect(ingestStub.clear).not.toHaveBeenCalled();
  });

  it('DELETE /session/:sessionId service audience refuses a scoped session whose root worktree is deleting', async () => {
    const sessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult
      .mockResolvedValueOnce([
        { worktreeId: null, scopeId: 'workspace_12345678-1234-4234-9234-123456789abc' },
      ])
      .mockResolvedValueOnce([{ worktreeId: 'worktree_12345678-1234-4234-9234-123456789abc' }])
      .mockResolvedValueOnce([{ started: '2026-11-06T00:00:00.000Z' }]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const res = await makeApiApp({ deletionAudience: true }).fetch(
      new Request(`http://local/session/${sessionId}`, { method: 'DELETE' }),
      makeTestEnv()
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'worktree_deleting' });
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.delete).not.toHaveBeenCalled();
    expect(sessionCache.remove).not.toHaveBeenCalled();
    expect(ingestStub.clear).not.toHaveBeenCalled();
  });

  it('DELETE /session/:sessionId service audience clears DO/cache when the row is already gone', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([]);

    const sessionCache = { remove: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      sessionCache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    const ingestStub = { clear: vi.fn(async () => undefined) };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const env = makeTestEnv();
    const res = await makeApiApp({ deletionAudience: true }).fetch(
      new Request(`http://local/session/${sessionId}`, { method: 'DELETE' }),
      env
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      success: false,
      error: 'session_not_found',
      cleanup: 'done',
    });
    expect(resolveAccessibleKiloSession).not.toHaveBeenCalled();
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(fns.delete).not.toHaveBeenCalled();
    expect(sessionCache.remove).toHaveBeenCalledWith(sessionId);
    expect(ingestStub.clear).toHaveBeenCalledTimes(1);
  });

  it.each(
    sessionShareDurationSchema.options.flatMap(duration =>
      [false, true].map(include_new_messages => ({ duration, include_new_messages }))
    )
  )('creates a share with $duration / $include_new_messages', async shareOptions => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) throw new Error('Expected share query');
      return { rows: [{ public_id: new PgDialect().sqlToQuery(query).params[0] }] };
    });
    const ingestStub = shareIngestStub();
    const capturedAt = Date.now() - 10000;
    ingestStub.captureShareInfo.mockResolvedValue(capturedAt);
    vi.mocked(getSessionIngestDO).mockReturnValue(ingestStub as never);
    const response = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shareOptions),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { share_token: string };
    const token = await verifySessionShareToken(makeTestEnv(), body.share_token);
    expect(token).toMatchObject(shareOptions);
    if (token?.version !== 2) throw new Error('Expected current token');
    expect(token.exp).toBe(getSessionShareExpiresAt(shareOptions.duration, token.iat) ?? undefined);
    if (shareOptions.include_new_messages) {
      expect(ingestStub.captureShareInfo).not.toHaveBeenCalled();
    } else {
      expect(ingestStub.captureShareInfo).toHaveBeenCalledWith(token.jti, shareOptions.duration);
      expect(token.shared_at).toBe(capturedAt);
    }
  });

  it.each([
    '{"duration":"100d"}',
    '{"duration":null}',
    '{"include_new_messages":"true"}',
    'null',
    '{',
  ])('rejects invalid share options before mutation: %s', async body => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const response = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
        body,
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(400);
    expect(fns.transaction).not.toHaveBeenCalled();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('rejects oversized share options before reading JSON or mutating state', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const response = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
        body: JSON.stringify({ padding: 'x'.repeat(2048) }),
      }),
      makeTestEnv()
    );
    expect(response.status).toBe(413);
    expect(fns.transaction).not.toHaveBeenCalled();
  });

  it('POST /session/:sessionId/share rotates the generation and returns a JWT', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    let sharedPublicId: string | undefined;
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) {
        throw new Error('Expected share query');
      }
      const generated = new PgDialect().sqlToQuery(query);
      if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      expect(generated.sql).not.toContain('COALESCE');
      sharedPublicId = generated.params[0] as string;
      return { rows: [{ public_id: sharedPublicId }] };
    });

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { share_token: string; public_id: string };
    expect(body).toMatchObject({ success: true });
    expect(body).toHaveProperty('share_token', expect.any(String));
    /* The capability it wrote, so the app can tell its own link from one a later
       rotation made. */
    expect(body.public_id).toBe(sharedPublicId);
    expect(sharedPublicId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(ingestStub.captureShareInfo).toHaveBeenCalledWith(sharedPublicId, '7d');
    await expect(verifySessionShareToken(makeTestEnv(), body.share_token)).resolves.toMatchObject({
      sub: 'ses_12345678901234567890123456',
      jti: sharedPublicId,
    });
  });

  it('POST /session/:sessionId/share invalidates the previous generation', async () => {
    vi.useFakeTimers();
    try {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValue([{ publicId: null }]);
      const ingestStub = shareIngestStub();
      vi.mocked(getSessionIngestDO).mockReturnValue(
        ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
      );
      const issuedPublicIds: string[] = [];
      fns.executeResult.mockImplementation(async query => {
        if (!(query instanceof SQL)) {
          throw new Error('Expected share query');
        }
        const generated = new PgDialect().sqlToQuery(query);
        if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
        const publicId = generated.params[0] as string;
        issuedPublicIds.push(publicId);
        return { rows: [{ public_id: publicId }] };
      });

      const app = makeApiApp();
      const firstIssuedAt = new Date('2026-08-17T12:00:00.000Z');
      vi.setSystemTime(firstIssuedAt);
      const firstResponse = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/share', {
          method: 'POST',
        }),
        makeTestEnv()
      );
      const first = (await firstResponse.json()) as { share_token: string };

      vi.setSystemTime(new Date(firstIssuedAt.getTime() + 1000));
      const secondResponse = await app.fetch(
        new Request('http://local/session/ses_12345678901234567890123456/share', {
          method: 'POST',
        }),
        makeTestEnv()
      );
      const second = (await secondResponse.json()) as { share_token: string };

      expect(issuedPublicIds).toHaveLength(2);
      expect(issuedPublicIds[0]).not.toBe(issuedPublicIds[1]);
      expect(ingestStub.captureShareInfo).toHaveBeenNthCalledWith(1, issuedPublicIds[0], '7d');
      expect(ingestStub.captureShareInfo).toHaveBeenNthCalledWith(2, issuedPublicIds[1], '7d');
      await expect(
        verifySessionShareToken(makeTestEnv(), first.share_token)
      ).resolves.toMatchObject({
        sub: 'ses_12345678901234567890123456',
        jti: issuedPublicIds[0],
        iat: Math.floor(firstIssuedAt.getTime() / 1000),
        shared_at: firstIssuedAt.getTime(),
      });
      await expect(
        verifySessionShareToken(makeTestEnv(), second.share_token)
      ).resolves.toMatchObject({
        sub: 'ses_12345678901234567890123456',
        jti: issuedPublicIds[1],
        iat: Math.floor((firstIssuedAt.getTime() + 1000) / 1000),
        shared_at: firstIssuedAt.getTime() + 1000,
      });
      // Two advisory retirement locks and two share UPDATEs.
      expect(fns.executeResult).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('POST /session/:sessionId/share sets a fresh public_id and returns a JWT', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    fns.executeResult.mockImplementation(async query => {
      if (!(query instanceof SQL)) {
        throw new Error('Expected share query');
      }
      const generated = new PgDialect().sqlToQuery(query);
      if (generated.sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      expect(generated.sql).toContain('INNER JOIN "organizations"');
      expect(generated.sql).toMatch(/"organizations"\."deleted_at" is null/i);
      expect(generated.sql).toContain('"organization_memberships"."kilo_user_id" = $4');
      expect(generated.sql).not.toContain('COALESCE');
      expect(generated.sql).toContain('SET public_id = $1');
      return { rows: [{ public_id: generated.params[0] }] };
    });

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    const json: unknown = await res.json();
    expect(json).toMatchObject({ success: true });
    expect(json).toHaveProperty('share_token', expect.any(String));
    expect(json).toHaveProperty('public_id', expect.any(String));
    expect(ingestStub.captureShareInfo).toHaveBeenCalledTimes(1);
    expect(ingestStub.captureShareInfo).toHaveBeenCalledWith(
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      ),
      '7d'
    );
  });

  it('POST /session/:sessionId/share rejects an authoritative access failure', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    fns.executeResult.mockResolvedValueOnce({ rows: [] });

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'session_not_found' });
    expect(ingestStub.captureShareInfo).toHaveBeenCalledTimes(1);
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledWith(
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    );
  });

  it('POST /session/:sessionId/share returns 404 before capture when the session is not accessible', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
    expect(fns.executeResult).not.toHaveBeenCalled();
  });

  it('POST /session/:sessionId/share maps a deleted DO to session_not_found', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    const ingestStub = shareIngestStub();
    ingestStub.captureShareInfo.mockRejectedValue(new Error('Session deleted'));
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(404);
    expect(fns.executeResult).not.toHaveBeenCalled();
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('POST /session/:sessionId/share does not rotate when signing fails', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    fns.selectResult.mockResolvedValue([{ publicId: null }]);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/share', {
        method: 'POST',
      }),
      makeTestEnv({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) },
      })
    );

    expect(res.status).toBe(500);
    expect(fns.executeResult).not.toHaveBeenCalled();
    expect(ingestStub.captureShareInfo).toHaveBeenCalledTimes(1);
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('POST /session/:sessionId/unshare clears public_id when session exists', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    fns.selectResult.mockResolvedValueOnce([{ publicId: 'retired-generation' }]);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/session/ses_12345678901234567890123456/unshare', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(res.status).toBe(200);
    expect(fns.updateSet).toHaveBeenCalled();
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledWith('retired-generation');
    expect(fns.selectFor).toHaveBeenCalledWith('update');
  });

  it('POST /session/:sessionId/unshare re-checks live organization membership inside the transaction', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const ingestStub = shareIngestStub();
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    // Stale/cached admission passed resolveAccessibleKiloSession, but live membership is gone.
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId,
      cloudAgentSessionScopeId: null,
    });
    fns.selectResult
      .mockResolvedValueOnce([{ publicId: 'org-generation', organizationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ directRole: null, inheritedRole: null }]);

    const denied = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/unshare', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(denied.status).toBe(404);
    expect(fns.update).not.toHaveBeenCalled();
    expect(ingestStub.deleteShareInfo).not.toHaveBeenCalled();

    // With active organization membership, unshare mutates both tables and clears the snapshot.
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId,
      cloudAgentSessionScopeId: null,
    });
    fns.selectResult
      .mockResolvedValueOnce([{ publicId: 'org-generation', organizationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ directRole: 'member', inheritedRole: null }]);

    const allowed = await makeApiApp().fetch(
      new Request('http://local/session/ses_12345678901234567890123456/unshare', {
        method: 'POST',
      }),
      makeTestEnv()
    );

    expect(allowed.status).toBe(200);
    expect(fns.updateSet).toHaveBeenCalled();
    expect(ingestStub.deleteShareInfo).toHaveBeenCalledWith('org-generation');
  });

  it('keeps the committed unshare success and warns without identifiers when snapshot cleanup fails', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const livePublicId = 'live-shared-generation';
    // The legacy row exists with no public_id; the live generation comes from the share table.
    fns.selectResult
      .mockResolvedValueOnce([{ publicId: null }])
      .mockResolvedValueOnce([{ publicId: livePublicId }]);
    const ingestStub = {
      deleteShareInfo: vi.fn(async (..._args: unknown[]) => {
        throw new Error(`snapshot cleanup failed for usr_test ${sessionId}`);
      }),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      ingestStub as unknown as ReturnType<typeof getSessionIngestDO>
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const res = await makeApiApp().fetch(
        new Request(`http://local/session/${sessionId}/unshare`, { method: 'POST' }),
        makeTestEnv()
      );

      // The revocation committed, so the caller still sees success.
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ success: true });
      expect(ingestStub.deleteShareInfo).toHaveBeenCalledExactlyOnceWith(livePublicId);
      expect(fns.update).toHaveBeenCalled();
      expect(warnSpy.mock.calls).toStrictEqual([
        ['share_snapshot_cleanup_failed', { stage: 'unshare' }],
      ]);
      const logged = [...errorSpy.mock.calls, ...warnSpy.mock.calls, ...logSpy.mock.calls]
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain(sessionId);
      expect(logged).not.toContain('usr_test');
      expect(logged).not.toContain('snapshot cleanup failed');
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('answers a retryable 503 with one fixed log line when unshare authorization cannot read', async () => {
    const { db } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'select * from cli_sessions_v2 where kilo_user_id = $1 and session_id = $2',
      ['usr_test', sessionId],
      new Error(`authorization read failed for usr_test ${sessionId}`)
    );
    vi.mocked(resolveAccessibleKiloSession).mockRejectedValueOnce(failure);

    await expectUnshareFailure('unshare_authorization_failed');
  });

  it('answers a retryable 503 with one fixed log line when the share-table read cannot read', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'select * from shared_cloud_agent_sessions where kilo_user_id = $1',
      ['usr_test'],
      new Error(`share-table read failed for usr_test ${sessionId}`)
    );
    fns.selectResult.mockResolvedValueOnce([{ publicId: null }]).mockRejectedValueOnce(failure);

    await expectUnshareFailure('unshare_failed');
  });

  it('answers a retryable 503 with one fixed log line when the revocation update cannot write', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const failure = new DrizzleQueryError(
      'update shared_cloud_agent_sessions set revoked_at = $1 where kilo_user_id = $2',
      ['now()', 'usr_test'],
      new Error(`revocation failed for usr_test ${sessionId}`)
    );
    fns.selectResult.mockResolvedValueOnce([{ publicId: 'retired-generation' }]);
    fns.updateResult.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    vi.mocked(getSessionIngestDO).mockImplementation(() => {
      throw new Error('An unshare that rolled back must not clean a snapshot up');
    });

    await expectUnshareFailure('unshare_failed');
    // The transaction rolled back, so no generation was revoked and no snapshot is touched.
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('keeps a real cancellation on the unshare transaction instead of answering 503', async () => {
    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const sessionId = 'ses_12345678901234567890123456';
    const controller = new AbortController();
    controller.abort();
    fns.transaction.mockRejectedValueOnce(controller.signal.reason);
    const app = makeApiApp();
    app.onError(error => {
      throw error;
    });

    const outcome = Promise.resolve(
      app.fetch(
        new Request(`http://local/session/${sessionId}/unshare`, {
          method: 'POST',
          signal: controller.signal,
        }),
        makeTestEnv()
      )
    ).catch((error: unknown) => error);

    await expect(outcome).resolves.toBe(controller.signal.reason);
  });

  it('GET /sessions/active?sessionId targets one session through getActiveSession', async () => {
    const session = {
      id: 'ses_12345678901234567890123456',
      status: 'active',
      title: 'My Session',
      connectionId: 'conn-1',
    };
    const connectionStub = {
      getActiveSessions: vi.fn(async () => [session]),
      getActiveSession: vi.fn(async (sessionId: string) =>
        sessionId === session.id ? session : null
      ),
    };
    vi.mocked(getUserConnectionDO).mockReturnValue(
      connectionStub as unknown as ReturnType<typeof getUserConnectionDO>
    );

    const app = makeApiApp();
    const res = await app.fetch(
      new Request(`http://local/sessions/active?sessionId=${session.id}`, { method: 'GET' }),
      { HYPERDRIVE: { connectionString: 'postgres://test' } }
    );

    expect(res.status).toBe(200);
    expect(connectionStub.getActiveSession).toHaveBeenCalledWith(session.id);
    expect(connectionStub.getActiveSessions).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ sessions: [session] });

    const missing = await app.fetch(
      new Request('http://local/sessions/active?sessionId=ses_missing', { method: 'GET' }),
      { HYPERDRIVE: { connectionString: 'postgres://test' } }
    );
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual({ sessions: [] });
  });

  it('GET /sessions/active returns sessions from UserConnectionDO', async () => {
    const connectionStub = {
      getActiveSessions: vi.fn(async () => [
        {
          id: 'ses_12345678901234567890123456',
          status: 'active',
          title: 'My Session',
          connectionId: 'conn-1',
        },
      ]),
    };
    vi.mocked(getUserConnectionDO).mockReturnValue(
      connectionStub as unknown as ReturnType<typeof getUserConnectionDO>
    );

    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);

    const app = makeApiApp();
    const res = await app.fetch(new Request('http://local/sessions/active', { method: 'GET' }), {
      HYPERDRIVE: { connectionString: 'postgres://test' },
    });

    expect(res.status).toBe(200);
    expect(getUserConnectionDO).toHaveBeenCalledWith(expect.anything(), { kiloUserId: 'usr_test' });
    // Title precedence lives in web's enrichment merge; this route returns
    // the DO payload as-is and must not query Postgres.
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(fns.select).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      sessions: [
        {
          id: 'ses_12345678901234567890123456',
          status: 'active',
          title: 'My Session',
          connectionId: 'conn-1',
        },
      ],
    });
  });

  it('GET /sessions/active returns empty array when no sessions', async () => {
    const connectionStub = {
      getActiveSessions: vi.fn(async () => []),
    };
    vi.mocked(getUserConnectionDO).mockReturnValue(
      connectionStub as unknown as ReturnType<typeof getUserConnectionDO>
    );

    const { db, fns } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db);

    const app = makeApiApp();
    const res = await app.fetch(new Request('http://local/sessions/active', { method: 'GET' }), {
      HYPERDRIVE: { connectionString: 'postgres://test' },
    });

    expect(res.status).toBe(200);
    expect(fns.select).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ sessions: [] });
  });

  it('GET /user/cli returns 426 without Upgrade header', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/user/cli', {
        method: 'GET',
      }),
      { HYPERDRIVE: { connectionString: 'postgres://test' } }
    );

    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({ error: 'Expected WebSocket upgrade' });
  });

  it('GET /user/web returns 426 without Upgrade header', async () => {
    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/user/web', {
        method: 'GET',
      }),
      { HYPERDRIVE: { connectionString: 'postgres://test' } }
    );

    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({ error: 'Expected WebSocket upgrade' });
  });

  it('GET /user/cli forwards to DO fetch with /cli path', async () => {
    const stubFetch = vi.fn(async (_req: Request) => new Response(null, { status: 101 }));
    const connectionStub = { fetch: stubFetch };
    vi.mocked(getUserConnectionDO).mockReturnValue(
      connectionStub as unknown as ReturnType<typeof getUserConnectionDO>
    );

    const app = makeApiApp();
    await app.fetch(
      new Request('http://local/user/cli', {
        method: 'GET',
        headers: { Upgrade: 'websocket' },
      }),
      { HYPERDRIVE: { connectionString: 'postgres://test' } }
    );

    expect(stubFetch).toHaveBeenCalledTimes(1);
    expect(getUserConnectionDO).toHaveBeenCalledWith(expect.anything(), { kiloUserId: 'usr_test' });
    const forwardedReq = stubFetch.mock.calls[0][0];
    const forwardedUrl = new URL(forwardedReq.url);
    expect(forwardedUrl.pathname).toBe('/cli');
  });

  it('GET /user/web forwards to DO fetch with /web path and viewer identity query', async () => {
    const stubFetch = vi.fn(async (_req: Request) => new Response(null, { status: 101 }));
    const connectionStub = { fetch: stubFetch };
    vi.mocked(getUserConnectionDO).mockReturnValue(
      connectionStub as unknown as ReturnType<typeof getUserConnectionDO>
    );

    const app = makeApiApp();
    await app.fetch(
      new Request('http://local/user/web?connectionId=viewer-1&sessionSid=unexpected&ticket=test', {
        method: 'GET',
        headers: { Upgrade: 'websocket' },
      }),
      { HYPERDRIVE: { connectionString: 'postgres://test' } }
    );

    expect(stubFetch).toHaveBeenCalledTimes(1);
    expect(getUserConnectionDO).toHaveBeenCalledWith(expect.anything(), { kiloUserId: 'usr_test' });
    const forwardedReq = stubFetch.mock.calls[0][0];
    const forwardedUrl = new URL(forwardedReq.url);
    expect(forwardedUrl.pathname).toBe('/web');
    expect(Object.fromEntries(forwardedUrl.searchParams)).toEqual({
      connectionId: 'viewer-1',
      kiloUserId: 'usr_test',
    });
  });

  it('GET /user/web forwards UTS grant SSO proof from consumed ticket state only', async () => {
    const stubFetch = vi.fn(async (_req: Request) => new Response(null, { status: 101 }));
    vi.mocked(getUserConnectionDO).mockReturnValue({ fetch: stubFetch } as unknown as ReturnType<
      typeof getUserConnectionDO
    >);
    const now = Math.floor(Date.now() / 1000);
    const app = makeApiApp({
      ticketSession: {
        sub: 'usr_test',
        sid: '00000000-0000-4000-8000-000000000001',
        issuedAt: now - 1,
        expiresAt: now + 60,
        confirmedAt: Date.now(),
      },
      grantSsoAuthenticated: true,
      grantSsoOrganizationId: 'org_workos_match',
    });
    await app.fetch(
      new Request(
        'http://local/user/web?connectionId=viewer-1&sessionSsoAuthenticated=false&sessionSsoOrganizationId=client-value',
        { headers: { Upgrade: 'websocket' } }
      ),
      makeTestEnv()
    );
    const forwardedUrl = new URL(stubFetch.mock.calls[0][0].url);
    expect(forwardedUrl.searchParams.get('sessionSsoAuthenticated')).toBe('true');
    expect(forwardedUrl.searchParams.get('sessionSsoOrganizationId')).toBe('org_workos_match');
  });

  it('POST /user/web-ticket stores UTS grant SSO proof only when authenticated', async () => {
    const mint = vi.fn<
      (ticket: TicketMintRequest, correlation: TicketMintCorrelation) => Promise<void>
    >(async () => undefined);
    const env = makeTestEnv();
    env.CONNECTION_TICKET_DO.idFromName.mockReturnValue({ toString: () => 'c'.repeat(64) });
    env.CONNECTION_TICKET_DO.get.mockReturnValue({ mint });
    const now = Math.floor(Date.now() / 1000);
    const utsSession = {
      sid: '00000000-0000-4000-8000-000000000001',
      issuedAt: now - 1,
      expiresAt: now + 60,
    };

    await makeApiApp({
      utsSession,
      grantSsoAuthenticated: true,
      grantSsoOrganizationId: 'org_workos_match',
    }).fetch(new Request('http://local/user/web-ticket', { method: 'POST' }), env);
    expect(mint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: { sub: 'usr_test', ...utsSession },
        grantSsoAuthenticated: true,
        grantSsoOrganizationId: 'org_workos_match',
      }),
      expect.anything()
    );

    await makeApiApp({
      utsSession,
      grantSsoAuthenticated: false,
      grantSsoOrganizationId: 'org_workos_match',
    }).fetch(new Request('http://local/user/web-ticket', { method: 'POST' }), env);
    const secondTicket = mint.mock.calls[1][0] as unknown as Record<string, unknown>;
    expect(secondTicket).not.toHaveProperty('grantSsoAuthenticated');
    expect(secondTicket).not.toHaveProperty('grantSsoOrganizationId');
  });

  it.each([
    ['cli', undefined],
    ['web', undefined],
    ['cli', '11111111-1111-4111-8111-111111111111'],
    ['web', '11111111-1111-4111-8111-111111111111'],
  ] as const)(
    'GET /user/%s uses only the authenticated device context (%s)',
    async (kind, deviceSessionId) => {
      const stubFetch = vi.fn(async (_req: Request) => new Response(null, { status: 101 }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ fetch: stubFetch } as unknown as ReturnType<
        typeof getUserConnectionDO
      >);
      await makeApiApp({ deviceSessionId }).fetch(
        new Request(
          `http://local/user/${kind}?deviceSessionId=client-value&connectionId=viewer-1`,
          {
            headers: { Upgrade: 'websocket' },
          }
        ),
        makeTestEnv()
      );
      const forwarded = new URL(stubFetch.mock.calls[0][0].url);
      expect(forwarded.searchParams.get('deviceSessionId')).toBe(deviceSessionId ?? null);
      expect(forwarded.searchParams.get('connectionId')).toBe('viewer-1');
    }
  );

  it('POST /user/web-ticket mints seconds for the body and milliseconds for the DO store', async () => {
    const mint = vi.fn(async () => undefined);
    const ticketStub = { mint };
    const env = makeTestEnv();
    const objectId = 'a'.repeat(64);
    env.CONNECTION_TICKET_DO.idFromName.mockReturnValue({ toString: () => objectId });
    env.CONNECTION_TICKET_DO.get.mockReturnValue(ticketStub);

    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    const app = makeApiApp();
    const res = await app.fetch(
      new Request('http://local/user/web-ticket', { method: 'POST' }),
      env
    );
    now.mockRestore();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ticket: string; expiresAt: number };
    expect(body).toEqual({
      ticket: expect.stringMatching(
        new RegExp(`^${objectId}_[0-9a-f]+_[0-9a-f]{64}\\.[0-9a-f-]{36}$`)
      ),
      expiresAt: 1_700_000_060,
    });
    expect(Number.isInteger(body.expiresAt)).toBe(true);
    expect(mint).toHaveBeenCalledWith(
      {
        tenant: 'account',
        userId: 'usr_test',
        expiresAt: 1_700_000_060_000,
        secret: body.ticket.split('.')[1],
      },
      { mintId: expect.any(String), attempt: 1 }
    );
  });

  it.each(['/user/web-ticket', '/user/web-subscription-ticket'])(
    'POST %s answers retryable without allocating when the secret is unavailable',
    async route => {
      const env = makeTestEnv({
        STS: { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) },
      });
      const res = await makeApiApp().fetch(
        new Request(`http://local${route}`, { method: 'POST' }),
        env
      );

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ success: false, error: 'ticket_mint_unavailable' });
      expect(env.CONNECTION_TICKET_DO.idFromName).not.toHaveBeenCalled();
      expect(env.CONNECTION_TICKET_DO.get).not.toHaveBeenCalled();
    }
  );

  it('POST /user/web-ticket attempts an unmarked mint once and stays retryable', async () => {
    const reset = Object.assign(new Error('Durable Object reset because its code was updated.'), {
      retryable: true,
    });
    const mint = vi
      .fn<(ticket: TicketMintRequest, correlation: TicketMintCorrelation) => Promise<void>>()
      .mockRejectedValue(reset);
    const env = makeTestEnv();
    env.CONNECTION_TICKET_DO.idFromName.mockReturnValue({ toString: () => 'b'.repeat(64) });
    env.CONNECTION_TICKET_DO.get.mockReturnValue({ mint });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const res = await makeApiApp().fetch(
        new Request('http://local/user/web-ticket', { method: 'POST' }),
        env
      );

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ success: false, error: 'ticket_mint_unavailable' });
      expect(mint).toHaveBeenCalledTimes(1);
      expect(env.CONNECTION_TICKET_DO.idFromName).toHaveBeenCalledTimes(1);
      expect(mint.mock.calls[0]?.[1]).toEqual({ mintId: expect.any(String), attempt: 1 });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'web_ticket_mint_unavailable',
          outcome: 'transient_failure',
          attempts: [expect.objectContaining({ attempt: 1 })],
        })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['/user/web-ticket', '/user/web-subscription-ticket'])(
    'POST %s answers retryable after one slow mint settles inside the budget',
    async route => {
      const reset = Object.assign(new Error('test reset'), { retryable: true });
      const started = Promise.withResolvers<void>();
      const mint = vi
        .fn<(ticket: TicketMintRequest, correlation: TicketMintCorrelation) => Promise<void>>()
        .mockImplementation(() => {
          started.resolve();
          return new Promise((_, reject) => setTimeout(() => reject(reset), 2_500));
        });
      const env = makeTestEnv();
      env.CONNECTION_TICKET_DO.idFromName.mockReturnValue({ toString: () => 'a'.repeat(64) });
      env.CONNECTION_TICKET_DO.get.mockReturnValue({ mint });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        const start = Date.now();
        const pending = makeApiApp().fetch(
          new Request(`http://local${route}`, { method: 'POST' }),
          env
        );
        await started.promise;
        await vi.advanceTimersByTimeAsync(2_500);

        const res = await pending;
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ success: false, error: 'ticket_mint_unavailable' });
        expect(mint).toHaveBeenCalledTimes(1);
        const mintId = mint.mock.calls[0][1].mintId;
        expect(warn).toHaveBeenCalledWith({
          event: 'web_ticket_mint_unavailable',
          stage: 'web_ticket_do_mint',
          budget: 'session_ingest_web_ticket_mint',
          outcome: 'transient_failure',
          mintId,
          attempts: [{ attempt: 1, dispatchedAtMs: start, settledAtMs: start + 2_500 }],
          observedAtMs: start + 2_500,
        });
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }
    }
  );

  it.each(['/user/web-ticket', '/user/web-subscription-ticket'])(
    'POST %s logs one slow successful mint',
    async route => {
      const started = Promise.withResolvers<void>();
      const mint = vi
        .fn<(ticket: TicketMintRequest, correlation: TicketMintCorrelation) => Promise<void>>()
        .mockImplementation(() => {
          started.resolve();
          return new Promise<void>(resolve => setTimeout(resolve, 2_500));
        });
      const env = makeTestEnv();
      env.CONNECTION_TICKET_DO.idFromName.mockReturnValue({ toString: () => 'd'.repeat(64) });
      env.CONNECTION_TICKET_DO.get.mockReturnValue({ mint });
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        const start = Date.now();
        const pending = makeApiApp().fetch(
          new Request(`http://local${route}`, { method: 'POST' }),
          env
        );
        await started.promise;
        await vi.advanceTimersByTimeAsync(2_500);

        const res = await pending;
        expect(res.status).toBe(200);
        expect(mint).toHaveBeenCalledTimes(1);
        const mintId = mint.mock.calls[0][1].mintId;
        expect(info).toHaveBeenCalledExactlyOnceWith({
          event: 'web_ticket_mint_slow',
          mintId,
          attempts: [{ attempt: 1, dispatchedAtMs: start, settledAtMs: start + 2_500 }],
          observedAtMs: start + 2_500,
        });
      } finally {
        vi.useRealTimers();
        info.mockRestore();
      }
    }
  );

  it.each(['transient_failure', 'timeout'] as const)(
    'POST /user/web-ticket identifies %s while keeping the answer retryable',
    async outcome => {
      const started = Promise.withResolvers<void>();
      const mint =
        vi.fn<(ticket: TicketMintRequest, correlation: TicketMintCorrelation) => Promise<void>>();
      if (outcome === 'timeout') {
        mint.mockImplementation(() => {
          started.resolve();
          return new Promise<never>(() => {});
        });
      } else {
        mint.mockImplementation(() => {
          started.resolve();
          return Promise.reject(new Error('Durable Object is overloaded. Too much data queued.'));
        });
      }
      const env = makeTestEnv();
      env.CONNECTION_TICKET_DO.idFromName.mockReturnValue({ toString: () => 'c'.repeat(64) });
      env.CONNECTION_TICKET_DO.get.mockReturnValue({ mint });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        const start = Date.now();
        const pending = makeApiApp().fetch(
          new Request('http://local/user/web-ticket', { method: 'POST' }),
          env
        );
        await started.promise;
        if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(3_000);
        const res = await pending;
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ success: false, error: 'ticket_mint_unavailable' });
        const correlation = mint.mock.calls[0][1];
        expect(mint).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith({
          event: 'web_ticket_mint_unavailable',
          stage: 'web_ticket_do_mint',
          budget: 'session_ingest_web_ticket_mint',
          outcome,
          mintId: correlation.mintId,
          attempts: [
            {
              attempt: 1,
              dispatchedAtMs: start,
              settledAtMs: outcome === 'timeout' ? null : expect.any(Number),
            },
          ],
          observedAtMs: outcome === 'timeout' ? start + 3_000 : expect.any(Number),
        });
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }
    }
  );

  describe('GET /instances/active', () => {
    it('returns connected instances from the UserConnectionDO', async () => {
      const getConnectedInstances = vi.fn(async () => ({
        instances: [
          { connectionId: 'cli-A', name: 'laptop-A', projectName: 'kilo', version: '0.1.2' },
          { connectionId: 'cli-B', name: 'laptop-B', projectName: 'kilo' },
          {
            connectionId: 'cli-remote',
            name: 'remote-host',
            projectName: 'kilo',
            version: '1.0.0',
            kind: 'remote',
            startedAt: '2026-08-28T12:34:56.789Z',
            gitBranch: 'feature/identity',
            capabilities: { attachments: true, sessionClone: true },
          },
        ],
      }));
      vi.mocked(getUserConnectionDO).mockReturnValue({
        getConnectedInstances,
      } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request('http://local/instances/active', { method: 'GET' }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(getConnectedInstances).toHaveBeenCalledTimes(1);
      expect(await res.json()).toEqual({
        instances: [
          { connectionId: 'cli-A', name: 'laptop-A', projectName: 'kilo', version: '0.1.2' },
          { connectionId: 'cli-B', name: 'laptop-B', projectName: 'kilo' },
          {
            connectionId: 'cli-remote',
            name: 'remote-host',
            projectName: 'kilo',
            version: '1.0.0',
            kind: 'remote',
            startedAt: '2026-08-28T12:34:56.789Z',
            gitBranch: 'feature/identity',
            capabilities: { attachments: true, sessionClone: true },
          },
        ],
      });
    });

    it('keeps a failed instance lookup distinct from an empty list', async () => {
      vi.mocked(getUserConnectionDO).mockReturnValue({
        getConnectedInstances: vi.fn(async () => {
          throw new Error('instance lookup failed');
        }),
      } as never);
      const res = await makeApiApp().fetch(
        new Request('http://local/instances/active', { method: 'GET' }),
        makeTestEnv()
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('Internal Server Error');
    });

    it('returns 200 with an empty `instances` array when no CLIs are connected', async () => {
      vi.mocked(getUserConnectionDO).mockReturnValue({
        getConnectedInstances: vi.fn(async () => ({ instances: [] })),
      } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request('http://local/instances/active', { method: 'GET' }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ instances: [] });
    });
  });

  describe('POST /session/:sessionId/rename-notify cutover policy', () => {
    const sessionId = 'ses_12345678901234567890123456';
    const cutoverEnv = () =>
      makeTestEnv({
        STS_ENVIRONMENT: 'production',
      });

    function tenantRow(organizationId: string | null) {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([{ organizationId }]);
    }

    it('classifies a personal row from SQL even when the access cache says organization', async () => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
        kiloSessionId: sessionId,
        organizationId: 'org_cached',
        cloudAgentSessionScopeId: null,
      } as never);
      tenantRow(null);
      const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp();
      const response = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Personal title', organization_id: null }),
        }),
        cutoverEnv()
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        success: false,
        error: 'scoped_rename_required',
      });
      // Authorization is resolved for exactly the primary tenant (personal), not the cache.
      expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ expectedOrganizationId: null }),
        undefined
      );
      expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
    });

    it('keeps a server-minted internal personal rename on the committed-title policy', async () => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
        kiloSessionId: sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: null,
      } as never);
      tenantRow(null);
      const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp({ internalAssertion: true });
      const response = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Personal title', organization_id: null }),
        }),
        cutoverEnv()
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ delivered: true });
      expect(notifyPersonalSessionRenamed).toHaveBeenCalledWith(
        'usr_test',
        sessionId,
        'Personal title'
      );
    });

    it('holds an organization rename through the tenant-locked delivery', async () => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
        kiloSessionId: sessionId,
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      } as never);
      tenantRow('org_current');
      const notifyOrganizationSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({
        notifyOrganizationSessionRenamed,
      } as never);

      const app = makeApiApp();
      const response = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Organization title', organization_id: 'org_current' }),
        }),
        cutoverEnv()
      );

      expect(response.status).toBe(200);
      expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ expectedOrganizationId: 'org_current' }),
        undefined
      );
      expect(notifyOrganizationSessionRenamed).toHaveBeenCalledWith(
        'usr_test',
        'org_current',
        sessionId,
        'Organization title'
      );
    });

    it('refuses when authorization only covers a different organization than the primary row', async () => {
      // The cached authorization names organization A, while the primary row is organization B.
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);
      tenantRow('org_b');
      const notifyOrganizationSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({
        notifyOrganizationSessionRenamed,
      } as never);

      const app = makeApiApp();
      const response = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Organization title', organization_id: 'org_b' }),
        }),
        cutoverEnv()
      );

      expect(response.status).toBe(404);
      expect(notifyOrganizationSessionRenamed).not.toHaveBeenCalled();
    });

    it.each([
      { declared: null, current: 'org_later', label: 'personal to organization' },
      { declared: 'org_before', current: null, label: 'organization to personal' },
      { declared: 'org_before', current: 'org_after', label: 'one organization to another' },
    ])(
      'refuses a notification whose committed tenant is $declared but the row now reads $current ($label) without delivery',
      async ({ declared, current }) => {
        const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
        const notifyOrganizationSessionRenamed = vi.fn(async () => ({ delivered: true }));
        vi.mocked(getUserConnectionDO).mockReturnValue({
          notifyPersonalSessionRenamed,
          notifyOrganizationSessionRenamed,
        } as never);
        tenantRow(current);
        vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
          kiloSessionId: sessionId,
          organizationId: current,
          cloudAgentSessionScopeId: null,
        } as never);

        const app = makeApiApp({ internalAssertion: true });
        const response = await app.fetch(
          new Request(`http://local/session/${sessionId}/rename-notify`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'Committed title', organization_id: declared }),
          }),
          cutoverEnv()
        );

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ success: false, error: 'tenant_changed' });
        expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
        expect(notifyOrganizationSessionRenamed).not.toHaveBeenCalled();
        expect(resolveAccessibleKiloSession).not.toHaveBeenCalled();
      }
    );
  });

  describe('POST /session/:sessionId/rename-notify', () => {
    const sessionId = 'ses_12345678901234567890123456';

    it('returns 200 {delivered} from the UserConnectionDO RPC', async () => {
      const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'From Web' }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ delivered: true });
      expect(notifyPersonalSessionRenamed).toHaveBeenCalledWith('usr_test', sessionId, 'From Web');
      expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kiloUserId: 'usr_test', kiloSessionId: sessionId }),
        undefined
      );
    });

    it('returns 404 when the session is not accessible', async () => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce(null);
      const notifyPersonalSessionRenamed = vi.fn();
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'From Web' }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(404);
      expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
    });

    it('returns 400 for invalid sessionId or body', async () => {
      const app = makeApiApp();
      const badId = await app.fetch(
        new Request('http://local/session/not-a-session/rename-notify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'x' }),
        }),
        makeTestEnv()
      );
      expect(badId.status).toBe(400);

      const badBody = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: '' }),
        }),
        makeTestEnv()
      );
      expect(badBody.status).toBe(400);
    });

    it('returns 400 for a title over 200 characters', async () => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce({
        kiloSessionId: sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });
      const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'x'.repeat(201) }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(400);
      expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
    });

    it('bounds the body the route parses', async () => {
      vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce({
        kiloSessionId: sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });
      const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'x'.repeat(5000) }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(413);
      expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
    });

    it('accepts a maximally escaped valid title with the tenant field inside the bound', async () => {
      // 200 control characters are the schema maximum and serialize as six bytes each.
      const maximal = '\u0001'.repeat(200);
      expect(maximal.length).toBe(200);
      const body = JSON.stringify({ title: maximal, organization_id: null });
      expect(new TextEncoder().encode(body).length).toBeGreaterThan(1024);

      vi.mocked(resolveAccessibleKiloSession).mockResolvedValueOnce({
        kiloSessionId: sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });
      const notifyPersonalSessionRenamed = vi.fn(async () => ({ delivered: true }));
      vi.mocked(getUserConnectionDO).mockReturnValue({ notifyPersonalSessionRenamed } as never);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/rename-notify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ delivered: true });
      expect(notifyPersonalSessionRenamed).toHaveBeenCalledWith('usr_test', sessionId, maximal);
    });
  });

  describe('POST /session/:sessionId/title', () => {
    const sessionId = 'ses_12345678901234567890123456';
    const defaultTitle = 'New session - 2026-07-30T12:00:00.000Z';

    function fullRow(overrides: Record<string, unknown> = {}) {
      return {
        session_id: sessionId,
        kilo_user_id: 'usr_test',
        created_at: '2026-07-30T12:00:00.000Z',
        updated_at: '2026-07-30T12:00:00.000Z',
        title: null as string | null,
        created_on_platform: null,
        organization_id: null,
        git_url: null,
        git_branch: null,
        parent_session_id: null,
        status: null,
        status_updated_at: null,
        ...overrides,
      };
    }

    function expectTitleUpdateSet(set: unknown, title: string) {
      expect(set).toEqual(expect.objectContaining({ title }));
      const updatedAt = (set as { updated_at?: unknown }).updated_at;
      expect(updatedAt).toBeInstanceOf(SQL);
      expect(new PgDialect().sqlToQuery(updatedAt as SQL).sql).toBe(
        '"cli_sessions_v2"."updated_at"'
      );
    }

    it('generated applies over NULL title and emits session.updated', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      const existingUpdatedAt = '2026-07-30T12:00:00.000Z';
      fns.selectResult.mockResolvedValueOnce([
        fullRow({ title: null, updated_at: existingUpdatedAt }),
      ]);
      const updated = fullRow({
        title: 'Auto Title',
        updated_at: existingUpdatedAt,
      });
      fns.updateResult.mockResolvedValueOnce([updated]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Auto Title', generated: true }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ title: 'Auto Title', applied: true });
      expectTitleUpdateSet(fns.updateSet.mock.calls[0]?.[0], 'Auto Title');
      expect(notifyUserSessionEvent).toHaveBeenCalledWith(
        expect.anything(),
        'usr_test',
        expect.objectContaining({
          type: 'session.updated',
          data: expect.objectContaining({
            source: 'v2',
            changedAt: existingUpdatedAt,
            session: expect.objectContaining({
              sessionId,
              title: 'Auto Title',
              updatedAt: existingUpdatedAt,
            }),
          }),
        })
      );
    });

    it('bounds the body the route parses', async () => {
      const { db } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'x'.repeat(2000), generated: true }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(413);
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    });

    it('generated applies over a default-pattern title', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      const existingUpdatedAt = '2026-07-30T12:00:00.000Z';
      fns.selectResult.mockResolvedValueOnce([
        fullRow({ title: defaultTitle, updated_at: existingUpdatedAt }),
      ]);
      fns.updateResult.mockResolvedValueOnce([
        fullRow({ title: 'Generated', updated_at: existingUpdatedAt }),
      ]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Generated', generated: true }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ title: 'Generated', applied: true });
      expectTitleUpdateSet(fns.updateSet.mock.calls[0]?.[0], 'Generated');
    });

    it('generated refused over a rename returns applied:false with no event or update', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([fullRow({ title: 'User Rename' })]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Would Clobber', generated: true }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ applied: false });
      expect(fns.update).not.toHaveBeenCalled();
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    });

    it('generated refuses when an intervening rename wins the title CAS', async () => {
      // Select still sees NULL/default; update returns zero rows because the
      // conditional WHERE (title IS NULL / title = read value) no longer matches.
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([fullRow({ title: null })]);
      fns.updateResult.mockResolvedValueOnce([]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Would Clobber', generated: true }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ applied: false });
      expect(fns.updateWhere).toHaveBeenCalled();
      const whereArg = fns.updateWhere.mock.calls[0]?.[0] as SQL | undefined;
      expect(whereArg).toBeInstanceOf(SQL);
      const compiled = new PgDialect().sqlToQuery(whereArg!);
      expect(compiled.sql).toMatch(/"title"\s+is\s+null/i);
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    });

    it('generated CAS guards a previously-read default title value', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.selectResult.mockResolvedValueOnce([fullRow({ title: defaultTitle })]);
      fns.updateResult.mockResolvedValueOnce([]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Would Clobber', generated: true }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ applied: false });
      const whereArg = fns.updateWhere.mock.calls[0]?.[0] as SQL | undefined;
      expect(whereArg).toBeInstanceOf(SQL);
      const compiled = new PgDialect().sqlToQuery(whereArg!);
      // CAS on the exact title observed at read time (not merely ownership).
      expect(compiled.sql).toMatch(/"title"\s*=/i);
      expect(compiled.params).toContain(defaultTitle);
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    });

    it('non-generated last-write-wins including over a rename with one update', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      const existingUpdatedAt = '2026-07-30T12:00:00.000Z';
      fns.updateResult.mockResolvedValueOnce([
        fullRow({ title: 'CLI Rename', updated_at: existingUpdatedAt }),
      ]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'CLI Rename', generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ title: 'CLI Rename', applied: true });
      expect(fns.update).toHaveBeenCalledTimes(1);
      expect(fns.select).not.toHaveBeenCalled();
      expectTitleUpdateSet(fns.updateSet.mock.calls[0]?.[0], 'CLI Rename');
      expect(notifyUserSessionEvent).toHaveBeenCalledWith(
        expect.anything(),
        'usr_test',
        expect.objectContaining({
          type: 'session.updated',
          data: expect.objectContaining({ changedAt: existingUpdatedAt }),
        })
      );
    });

    it('non-generated placeholder does not clobber a real title', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.updateResult.mockResolvedValueOnce([]);
      fns.selectResult.mockResolvedValueOnce([fullRow({ title: 'Generated Title' })]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: defaultTitle, generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ applied: false });
      expect(fns.update).toHaveBeenCalledTimes(1);
      expect(fns.select).toHaveBeenCalledTimes(1);
      expect(fns.update.mock.invocationCallOrder[0]).toBeLessThan(
        fns.select.mock.invocationCallOrder[0]!
      );
      const whereArg = fns.updateWhere.mock.calls[0]?.[0] as SQL | undefined;
      const compiled = new PgDialect().sqlToQuery(whereArg!);
      expect(compiled.sql).toMatch(/"title"\s+is\s+null/i);
      expect(compiled.sql).toContain('~');
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    });

    it('non-generated placeholder cannot win against a concurrently committed real title', async () => {
      // The guarded UPDATE misses after a real title commits; the fallback
      // ownership read sees the accessible refused session.
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.updateResult.mockResolvedValueOnce([]);
      fns.selectResult.mockResolvedValueOnce([fullRow({ title: 'Concurrent Rename' })]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: defaultTitle, generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ applied: false });
      expect(fns.update).toHaveBeenCalledTimes(1);
      expect(fns.select).toHaveBeenCalledTimes(1);
      expect(fns.update.mock.invocationCallOrder[0]).toBeLessThan(
        fns.select.mock.invocationCallOrder[0]!
      );
      const whereArg = fns.updateWhere.mock.calls[0]?.[0] as SQL | undefined;
      expect(whereArg).toBeInstanceOf(SQL);
      const compiled = new PgDialect().sqlToQuery(whereArg!);
      expect(compiled.sql).toMatch(/"title"\s+is\s+null/i);
      expect(compiled.sql).toContain('~');
      expect(notifyUserSessionEvent).not.toHaveBeenCalled();
    });

    it('preserves the current database updated_at on title writes', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      const existingUpdatedAt = '2026-07-01T08:00:00.000Z';
      fns.updateResult.mockResolvedValueOnce([
        fullRow({ title: 'After', updated_at: existingUpdatedAt }),
      ]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'After', generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(fns.select).not.toHaveBeenCalled();
      expectTitleUpdateSet(fns.updateSet.mock.calls[0]?.[0], 'After');
      expect(notifyUserSessionEvent).toHaveBeenCalledWith(
        expect.anything(),
        'usr_test',
        expect.objectContaining({
          data: expect.objectContaining({
            changedAt: existingUpdatedAt,
            session: expect.objectContaining({ updatedAt: existingUpdatedAt }),
          }),
        })
      );
    });

    it('returns 400 when title exceeds 200 characters', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'x'.repeat(201), generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(400);
      expect(fns.select).not.toHaveBeenCalled();
      expect(fns.update).not.toHaveBeenCalled();
    });

    it('returns 404 for unknown session and 400 for invalid body', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.updateResult.mockResolvedValueOnce([]);

      const app = makeApiApp();
      const notFound = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'X', generated: false }),
        }),
        makeTestEnv()
      );
      expect(notFound.status).toBe(404);
      expect(fns.update).toHaveBeenCalledTimes(1);
      expect(fns.select).not.toHaveBeenCalled();

      const badBody = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'X' }),
        }),
        makeTestEnv()
      );
      expect(badBody.status).toBe(400);
    });

    it('returns 404 for a session owned by another user', async () => {
      // Ownership is enforced by the update predicate on kilo_user_id; no row → 404.
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.updateResult.mockResolvedValueOnce([]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Nope', generated: false }),
        }),
        makeTestEnv()
      );
      expect(res.status).toBe(404);
      expect(fns.update).toHaveBeenCalledTimes(1);
      expect(fns.select).not.toHaveBeenCalled();
    });

    it('enforces active organization access on legacy title writes', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.updateResult.mockResolvedValueOnce([fullRow({ title: 'Legacy Rename' })]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Legacy Rename', generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(fns.select).not.toHaveBeenCalled();
      const condition = fns.updateWhere.mock.calls[0]?.[0];
      expect(condition).toBeInstanceOf(SQL);
      const compiled = new PgDialect().sqlToQuery(condition as SQL);
      expect(compiled.sql).toContain('organization_memberships');
      expect(compiled.sql).toContain('"organizations"');
      expect(compiled.sql).toMatch(/"organization_id"\s+is\s+null/i);
    });

    it('enforces active organization access on placeholder refusal fallback reads', async () => {
      const { db, fns } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db);
      fns.updateResult.mockResolvedValueOnce([]);
      fns.selectResult.mockResolvedValueOnce([fullRow({ title: 'Generated Title' })]);

      const app = makeApiApp();
      const res = await app.fetch(
        new Request(`http://local/session/${sessionId}/title`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: defaultTitle, generated: false }),
        }),
        makeTestEnv()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ applied: false });
      for (const condition of [
        fns.updateWhere.mock.calls[0]?.[0],
        fns.selectWhere.mock.calls[0]?.[0],
      ]) {
        expect(condition).toBeInstanceOf(SQL);
        const compiled = new PgDialect().sqlToQuery(condition as SQL);
        expect(compiled.sql).toContain('organization_memberships');
        expect(compiled.sql).toContain('"organizations"');
        expect(compiled.sql).toMatch(/"organization_id"\s+is\s+null/i);
      }
    });
  });
});
