import { testSts } from '../../src/sts-test-fixture';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { cli_sessions_v2, kilocode_users, organizations } from '@kilocode/db/schema';
import {
  clearSecretCacheForTest,
  signKiloToken,
  signModernKiloToken,
} from '@kilocode/worker-utils';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { app } from '../../src/app';
import { getSessionAccessCacheDO } from '../../src/dos/SessionAccessCacheDO';
import type { Env } from '../../src/env';
import { applyMetadataChanges } from '../../src/ingest/metadata';
import { UserConnectionDO as UserConnection } from '../../src/dos/UserConnectionDO';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '../../src/sts-token.test-fixture';
import { readPersonalRelayLineage } from '../../src/services/personal-relay-sessions';

vi.mock('cloudflare:workers', () => {
  class WorkerBase {
    constructor(
      protected ctx: DurableObjectState,
      protected env: Env
    ) {}
  }
  return { DurableObject: WorkerBase, WorkerEntrypoint: WorkerBase };
});

const {
  cache,
  getAccess,
  putValidated,
  consumeTicket,
  ingest,
  ingestScoped,
  notifyPersonalSessionRenamed,
} = vi.hoisted(() => {
  type CacheEntry = {
    sessionId: string;
    organizationId: string | null;
    cloudAgentSessionScopeId: string | null;
  };
  const cache = new Map<string, CacheEntry>();
  return {
    cache,
    getAccess: vi.fn(async (id: string) => cache.get(id) ?? null),
    putValidated: vi.fn(async (entry: CacheEntry) => {
      cache.set(entry.sessionId, entry);
    }),
    consumeTicket: vi.fn(),
    ingest: vi.fn(() => ({ accepted: true, changes: [] })),
    ingestScoped: vi.fn(() => ({ accepted: true, changes: [] })),
    notifyPersonalSessionRenamed: vi.fn<
      (
        kiloUserId: string,
        sessionId: string,
        title: string
      ) => Promise<{ delivered: boolean } | null>
    >(async () => ({ delivered: true })),
  };
});

vi.mock('../../src/dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => ({ getAccess, putValidated })),
}));

vi.mock('../../src/dos/SessionIngestDO', () => ({
  getSessionIngestDO: () => {
    const stream = () => new Response('{}').body;
    return {
      isDeleted: () => false,
      getAllStream: stream,
      getLiveSharedSessionStream: stream,
      getSharedSessionStream: stream,
      captureShareInfo: () => Date.now(),
      deleteShareInfo: () => undefined,
      ingest,
      ingestScoped,
    };
  },
}));

vi.mock('../../src/dos/UserConnectionDO', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getUserConnectionDO: () => ({
      fetch: () => new Response(null, { status: 204 }),
      notifyPersonalSessionRenamed,
    }),
  };
});

const nonce = crypto.randomUUID();
const userId = `oauth/r9a-${nonce}`;
const otherUserId = `oauth/r9a-other-${nonce}`;
const orgId = crypto.randomUUID();
const otherOrgId = crypto.randomUUID();
const legacySecret = crypto.randomUUID();
const internalSecret = crypto.randomUUID();
const shareSecret = crypto.randomUUID();
const shareBody = { method: 'POST', body: JSON.stringify({ include_new_messages: true }) };
const diffItem = {
  type: 'session_diff',
  data: [{ file: 'fixture.ts', additions: 1, deletions: 0, patch: '+fixture\n' }],
};

let client: DrizzleClient;
let connectionString: string;
let fixture: UtsFixture;
let stsSigner: TestSigner;
const jwksFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  expect(url).toBe(`${STS_ISSUERS.production}/.well-known/jwks.json`);
  return Response.json(stsSigner.jwks);
});
let legacyBearer: string;
let purposeBearer: string;
let readBearer: string;
let writeBearer: string;
let shareBearer: string;

beforeAll(async () => {
  connectionString = process.env.POSTGRES_URL ?? '';
  if (
    !connectionString ||
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local test database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 4 }, ssl: false });
  await client.db.execute(sql`
    INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id, api_token_pepper)
    VALUES (${userId}, ${`r9a-${nonce}@example.invalid`}, 'Fixture Owner', '', ${`cus_${nonce}`}, 'r9a-pepper'),
           (${otherUserId}, ${`other-r9a-${nonce}@example.invalid`}, 'Fixture Peer', '', ${`cus_other_${nonce}`}, 'r9a-pepper');
  `);
  await client.db.execute(sql`
    INSERT INTO organizations (id, name, created_by_kilo_user_id)
    VALUES (${orgId}, 'Fixture Org', ${userId}), (${otherOrgId}, 'Other Fixture Org', ${userId});
  `);
  await client.db.execute(sql`
    INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
    VALUES (${orgId}, ${userId}, 'owner'), (${otherOrgId}, ${userId}, 'owner');
  `);
  fixture = await createUtsFixture('development');
  stsSigner = await testSigner();
  ({ token: legacyBearer } = await signKiloToken({
    userId,
    pepper: 'r9a-pepper',
    secret: legacySecret,
    expiresInSeconds: 600,
    env: 'development',
  }));
  ({ token: purposeBearer } = await signModernKiloToken({
    userId,
    secret: legacySecret,
    expiresInSeconds: 600,
    pepper: 'r9a-pepper',
    env: 'development',
    audience: 'session-ingest',
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  }));
  readBearer = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.read',
    sub: userId,
  });
  writeBearer = await mintWriteBearer();
  shareBearer = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.share',
    client_id: 'kilo-web',
    sub: userId,
  });
});

afterAll(async () => {
  if (!client) return;
  try {
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId));
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, otherUserId));
    await client.db.delete(organizations).where(eq(organizations.id, orgId));
    await client.db.delete(organizations).where(eq(organizations.id, otherOrgId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, otherUserId));
  } finally {
    await client.pool.end();
  }
});

beforeEach(() => {
  clearSecretCacheForTest();
  vi.clearAllMocks();
  cache.clear();
  vi.stubGlobal('fetch', jwksFetch);
});

afterEach(() => vi.unstubAllGlobals());

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    HYPERDRIVE: { connectionString },
    STS: testSts({
      NEXTAUTH_SECRET: legacySecret,
      INTERNAL_API_SECRET: internalSecret,
      SESSION_SHARE_JWT_SECRET: shareSecret,
    }),
    SESSION_SHARE_TOKEN_MIN_IAT: '0',
    DIRECT_INGEST_PERCENT: '100',
    DIRECT_INGEST_MAX_BYTES: '4194304',
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    WORKER_ENV: 'development',
    UTS_FEED: fixture.feed,
    CONNECTION_TICKET_DO: {
      idFromString: (id: string) => id,
      get: () => ({ consume: consumeTicket }),
    },
    ...overrides,
  } as Env;
}

async function seedSession(
  publicId: string | null = null,
  owner = userId,
  organizationId: string | null = null
): Promise<string> {
  const id = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  await client.db.insert(cli_sessions_v2).values({
    session_id: id,
    kilo_user_id: owner,
    public_id: publicId,
    organization_id: organizationId,
  });
  return id;
}

function request(
  path: string,
  bearer: string | null,
  init: RequestInit & { service?: string } = {},
  env = makeEnv()
) {
  const headers = new Headers(init.headers);
  if (bearer !== null) headers.set('Authorization', `Bearer ${bearer}`);
  if (init.service !== undefined) headers.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, init.service);
  return app.request(`http://localhost:8821${path}`, { ...init, headers }, env);
}

async function mintWriteBearer(claims: { org?: string; sid?: string } = {}) {
  return fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.write',
    sub: userId,
    sid: crypto.randomUUID(),
    ...claims,
  });
}

function upload(
  id: string,
  bearer: string,
  ingestMode: string | null = 'legacy-and-uts',
  items: unknown[] = [diffItem],
  userBearerMode = 'legacy-and-uts'
) {
  const body = JSON.stringify({ data: items });
  return request(
    `/api/session/${id}/ingest`,
    bearer,
    { method: 'POST', body, headers: { 'Content-Length': String(body.length) } },
    makeEnv({
      USER_BEARER_ACCEPT: userBearerMode,
      SESSION_INGEST_UTS_INGEST: ingestMode ?? undefined,
    })
  );
}

async function reclassify(id: string) {
  await client.db
    .update(cli_sessions_v2)
    .set({ organization_id: orgId })
    .where(eq(cli_sessions_v2.session_id, id));
}

async function publicIdOf(id: string): Promise<string | null | undefined> {
  const [row] = await client.db
    .select({ publicId: cli_sessions_v2.public_id })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.session_id, id));
  return row?.publicId;
}

function lookupShareToken(response: Response): Promise<string> {
  return response
    .json()
    .then(body => z.object({ share_token: z.string() }).parse(body).share_token);
}

function mutationBearer(scope: string, overrides: Record<string, unknown> = {}) {
  return fixture.mint({
    aud: 'session-ingest',
    scope,
    client_id: 'kilo-web',
    sub: userId,
    ...overrides,
  });
}

const rename = (title: string) => ({ method: 'POST', body: JSON.stringify({ title }) });
const renameEnv = (selector: string | null = 'legacy-and-uts') =>
  makeEnv({
    SESSION_INGEST_UTS_RENAME_NOTIFY: selector ?? undefined,
    SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    STS_ENVIRONMENT: 'production',
  });

async function waitForBlockedBackend(queryPattern: string, timeoutMs = 2_000): Promise<boolean> {
  const observer = await client.pool.connect();
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { rows } = await observer.query<{ blockers: number[] }>(
        `select pg_blocking_pids(pid) as blockers
           from pg_stat_activity
          where wait_event_type = 'Lock'
            and query like $1
            and pid <> pg_backend_pid()`,
        [queryPattern]
      );
      if (rows.some(row => row.blockers.length > 0)) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  } finally {
    observer.release();
  }
}

async function renameServiceBearer(scope = 'session-ingest:session-rename.notify') {
  return `Bearer ${await signToken(
    stsSigner,
    serviceClaims({
      issuer: STS_ISSUERS.production,
      workload: 'web',
      audience: 'session-ingest',
      scope,
    })
  )}`;
}

describe('Session Ingest personal rename relay', () => {
  it('advertises and admits the rename scope only while its receiver selector is enabled', async () => {
    const scopesSupported = z.object({ scopes_supported: z.array(z.string()) });
    const off = await request('/.well-known/oauth-protected-resource', null);
    expect(scopesSupported.parse(await off.json()).scopes_supported).not.toContain(
      'session-ingest:sessions.rename-notify'
    );

    const on = await request('/.well-known/oauth-protected-resource', null, {}, renameEnv());
    expect(scopesSupported.parse(await on.json()).scopes_supported).toContain(
      'session-ingest:sessions.rename-notify'
    );

    // Discovery follows the same decision as admission: an STS receiver that cannot verify
    // the workload proof does not advertise the scope.
    const noSts = await request(
      '/.well-known/oauth-protected-resource',
      null,
      {},
      makeEnv({
        SESSION_INGEST_UTS_RENAME_NOTIFY: 'legacy-and-uts',
        SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: 'legacy-only',
        STS_ENVIRONMENT: 'production',
      })
    );
    expect(scopesSupported.parse(await noSts.json()).scopes_supported).not.toContain(
      'session-ingest:sessions.rename-notify'
    );
    const stsOnly = await request(
      '/.well-known/oauth-protected-resource',
      null,
      {},
      makeEnv({
        SESSION_INGEST_UTS_RENAME_NOTIFY: 'legacy-and-uts',
        SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: 'sts-only',
        STS_ENVIRONMENT: 'production',
      })
    );
    expect(scopesSupported.parse(await stsOnly.json()).scopes_supported).not.toContain(
      'session-ingest:sessions.rename-notify'
    );
    // A mixed mode without a valid STS environment/origin is not ready either.
    const missingEnvironment = await request(
      '/.well-known/oauth-protected-resource',
      null,
      {},
      makeEnv({
        SESSION_INGEST_UTS_RENAME_NOTIFY: 'legacy-and-uts',
        SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      })
    );
    expect(scopesSupported.parse(await missingEnvironment.json()).scopes_supported).not.toContain(
      'session-ingest:sessions.rename-notify'
    );

    const id = await seedSession();
    const renameBearer = await mutationBearer('session-ingest:sessions.rename-notify');
    const service = await renameServiceBearer();
    const path = `/api/session/${id}/rename-notify`;
    // `sts-only` is a later step: the scoped arm refuses until the shared legacy flows migrate.
    expect(
      (
        await request(
          path,
          renameBearer,
          { ...rename('T'), service },
          makeEnv({
            SESSION_INGEST_UTS_RENAME_NOTIFY: 'legacy-and-uts',
            SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: 'sts-only',
            STS_ENVIRONMENT: 'production',
          })
        )
      ).status
    ).toBe(401);
    expect((await request(path, renameBearer, rename('T'))).status).toBe(401);
    // Selected arm without the STS workload proof refuses before touching the session.
    expect((await request(path, renameBearer, rename('T'), renameEnv())).status).toBe(401);
    // Receiver-off negative: the exact accepted request and environment, selector off only.
    expect(
      (await request(path, renameBearer, { ...rename('T'), service }, renameEnv(null))).status
    ).toBe(401);
    expect(
      (
        await request(
          path,
          renameBearer,
          {
            ...rename('T'),
            service: await renameServiceBearer('session-ingest:active-sessions.read'),
          },
          renameEnv()
        )
      ).status
    ).toBe(403);
    expect(
      (await request(path, shareBearer, { ...rename('T'), service }, renameEnv())).status
    ).toBe(403);
    expect(
      (await request(path, renameBearer, { ...rename('T'), service }, renameEnv())).status
    ).toBe(200);
  });

  it('relays only the committed personal title to the verified user’s CLI', async () => {
    const title = 'Committed personal title';
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, id));
    const foreign = await seedSession(null, otherUserId);
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, foreign));
    const org = await seedSession(null, userId, orgId);
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, org));

    const renameBearer = await mutationBearer('session-ingest:sessions.rename-notify');
    const env = renameEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Old title', status: 'idle' }],
      }),
      send,
    };
    const put = vi.fn(async (): Promise<void> => undefined);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: { put, kv: { get: () => undefined } },
      } as never,
      env
    );
    notifyPersonalSessionRenamed.mockImplementation(
      connection.notifyPersonalSessionRenamed.bind(connection)
    );
    const service = await renameServiceBearer();
    const notify = (sessionId: string, currentTitle = title, bearer = renameBearer) =>
      request(
        `/api/session/${sessionId}/rename-notify`,
        bearer,
        { ...rename(currentTitle), service },
        env
      );

    expect((await notify(id, title, shareBearer)).status).toBe(403);
    expect((await notify(id, 'Uncommitted title')).status).toBe(404);
    expect((await notify(foreign)).status).toBe(404);
    expect((await notify(org)).status).toBe(404);
    expect(put).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    const accepted = await notify(id);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ delivered: true });
    expect(put).toHaveBeenCalledWith(
      `rename:${id}`,
      expect.objectContaining({ title, personalKiloUserId: userId })
    );
    expect(send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'system', event: 'session.renamed', data: { sessionId: id, title } })
    );

    await reclassify(id);
    expect((await notify(id)).status).toBe(404);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('admits a purpose-labelled internal legacy rename and refuses an unpurposed assertion', async () => {
    const title = 'Committed personal title';
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const service = await renameServiceBearer();
    const path = `/api/session/${id}/rename-notify`;

    const accepted = await request(path, purposeBearer, { ...rename(title), service }, env);
    expect(accepted.status).toBe(200);
    expect(notifyPersonalSessionRenamed).toHaveBeenCalledWith(userId, id, title);

    notifyPersonalSessionRenamed.mockClear();
    const refused = await request(path, legacyBearer, { ...rename(title), service }, env);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ success: false, error: 'scoped_rename_required' });
    expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
  });

  it('replays a persisted personal rename on catch-up only while the title is still committed', async () => {
    const title = 'Committed catch-up title';
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    const stored = new Map<string, unknown>([
      [`rename:${id}`, { title, at: Date.now(), personalKiloUserId: userId }],
    ]);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    // The replay only runs inside a heartbeat the DO's websocket protocol drives; calling
    // the (TypeScript-private) method here is the test's only way to observe that branch.
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const catchUpHost = connection as unknown as CatchUpHost;
    catchUpHost.ensureState();
    const catchUp = catchUpHost.catchUpPendingRenames.bind(catchUpHost);
    const sessions = [{ id, title: 'Heartbeat title', status: 'idle' }];

    await catchUp(socket as unknown as WebSocket, sessions);
    expect(send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'system', event: 'session.renamed', data: { sessionId: id, title } })
    );

    send.mockClear();
    await client.db
      .update(cli_sessions_v2)
      .set({ title: 'A newer committed title' })
      .where(eq(cli_sessions_v2.session_id, id));
    await catchUp(socket as unknown as WebSocket, sessions);
    expect(send).not.toHaveBeenCalled();
  });

  it('marks an offline organization notice and rechecks owner and tenant on replay', async () => {
    const id = await seedSession(null, userId, orgId);
    const title = 'Organization offline title';
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const stored = new Map<string, unknown>();
    const connection = new UserConnection(
      {
        getWebSockets: () => [],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    await expect(
      connection.notifyOrganizationSessionRenamed(userId, orgId, id, title)
    ).resolves.toEqual({ delivered: false });
    expect(stored.get(`rename:${id}`)).toMatchObject({
      title,
      organizationId: orgId,
      organizationKiloUserId: userId,
    });

    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    const replay = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const host = replay as unknown as CatchUpHost;
    host.ensureState();
    await host.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title: 'Heartbeat title', status: 'idle' },
    ]);
    expect(send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'system', event: 'session.renamed', data: { sessionId: id, title } })
    );

    // After reclassification the same notice must not replay.
    send.mockClear();
    await client.db
      .update(cli_sessions_v2)
      .set({ organization_id: null })
      .where(eq(cli_sessions_v2.session_id, id));
    await host.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title: 'Heartbeat title', status: 'idle' },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a stale organization notice and never overwrites a newer pending rename', async () => {
    const id = await seedSession(null, userId, orgId);
    await client.db
      .update(cli_sessions_v2)
      .set({ title: 'Newer committed title' })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const newer = {
      title: 'Newer committed title',
      at: Date.now(),
      organizationId: orgId,
      organizationKiloUserId: userId,
    };
    const stored = new Map<string, unknown>([[`rename:${id}`, newer]]);
    const connection = new UserConnection(
      {
        getWebSockets: () => [],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );

    await expect(
      connection.notifyOrganizationSessionRenamed(userId, orgId, id, 'Stale older title')
    ).resolves.toBeNull();
    expect(stored.get(`rename:${id}`)).toEqual(newer);

    // Catch-up refuses the stale marked notice as well.
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    stored.set(`rename:${id}`, { ...newer, title: 'Stale older title' });
    const replay = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const host = replay as unknown as CatchUpHost;
    host.ensureState();
    await host.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title: 'Heartbeat title', status: 'idle' },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it('defers an unmarked entry after cutover instead of replaying it', async () => {
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title: 'Committed now' })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    const stored = new Map<string, unknown>([
      [`rename:${id}`, { title: 'Old pending title', at: Date.now() }],
    ]);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const catchUpHost = connection as unknown as CatchUpHost;
    catchUpHost.ensureState();
    await catchUpHost.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title: 'Heartbeat title', status: 'idle' },
    ]);

    expect(send).not.toHaveBeenCalled();
    expect(stored.has(`rename:${id}`)).toBe(true);
  });

  it('keeps the selector-off legacy replay unchanged', async () => {
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title: 'Committed now' })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = makeEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    const stored = new Map<string, unknown>([
      [`rename:${id}`, { title: 'Legacy pending title', at: Date.now() }],
    ]);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const catchUpHost = connection as unknown as CatchUpHost;
    catchUpHost.ensureState();
    await catchUpHost.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title: 'Heartbeat title', status: 'idle' },
    ]);

    expect(send).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'system',
        event: 'session.renamed',
        data: { sessionId: id, title: 'Legacy pending title' },
      })
    );
  });

  it('defers an unqualified entry that matches another tenant instead of replaying it', async () => {
    const id = await seedSession(null, otherUserId);
    await client.db
      .update(cli_sessions_v2)
      .set({ title: 'Other tenant title' })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    const stored = new Map<string, unknown>([
      [`rename:${id}`, { title: 'Other tenant title', at: Date.now() }],
    ]);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: {
          put: async (key: string, value: unknown) => void stored.set(key, value),
          get: async (key: string) => stored.get(key),
          delete: async (key: string) => void stored.delete(key),
          kv: { get: () => undefined },
        },
      } as never,
      env
    );
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const catchUpHost = connection as unknown as CatchUpHost;
    catchUpHost.ensureState();
    await catchUpHost.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title: 'Heartbeat title', status: 'idle' },
    ]);

    expect(send).not.toHaveBeenCalled();
    expect(stored.has(`rename:${id}`)).toBe(true);
  });

  it('does not delete a newer entry that replaced the one it read', async () => {
    const id = await seedSession();
    const title = 'Same heartbeat title';
    const env = renameEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title, status: 'idle' }],
      }),
      send,
    };
    const stale = { title, at: 1 };
    const replacement = { title: 'New pending title', at: 2, personalKiloUserId: userId };
    let reads = 0;
    const get = vi.fn(async () => (reads++ === 0 ? stale : replacement));
    const remove = vi.fn(async () => undefined);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        storage: { put: async () => undefined, get, delete: remove, kv: { get: () => undefined } },
      } as never,
      env
    );
    type CatchUpHost = {
      ensureState(): void;
      catchUpPendingRenames(ws: WebSocket, sessions: unknown[]): Promise<void>;
    };
    const catchUpHost = connection as unknown as CatchUpHost;
    catchUpHost.ensureState();
    await catchUpHost.catchUpPendingRenames(socket as unknown as WebSocket, [
      { id, title, status: 'idle' },
    ]);

    expect(send).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('holds the committed-title lock while persisting the pending notice', async () => {
    const title = 'Locked title';
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const connectionId = crypto.randomUUID();
    const send = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        role: 'cli',
        connectionId,
        kiloUserId: userId,
        heartbeatAt: Date.now(),
        sessions: [{ id, title: 'Heartbeat title', status: 'idle' }],
      }),
      send,
    };
    let updateSettled = false;
    let updateDone = Promise.resolve();
    const put = vi.fn(async () => {
      // A newer title committing during the notification must reach a real lock wait. The
      // blocker is observed from pg_stat_activity, so removing the transaction lock fails this.
      updateDone = client.db
        .update(cli_sessions_v2)
        .set({ title: 'Newer committed title' })
        .where(eq(cli_sessions_v2.session_id, id))
        .then(() => {
          updateSettled = true;
        });
      expect(await waitForBlockedBackend('%update "cli_sessions_v2"%')).toBe(true);
      expect(updateSettled).toBe(false);
    });
    const connection = new UserConnection(
      { getWebSockets: () => [socket], storage: { put, kv: { get: () => undefined } } } as never,
      env
    );
    notifyPersonalSessionRenamed.mockImplementation(
      connection.notifyPersonalSessionRenamed.bind(connection)
    );
    const renameBearer = await mutationBearer('session-ingest:sessions.rename-notify');
    const service = await renameServiceBearer();
    let response: Response;
    try {
      response = await request(
        `/api/session/${id}/rename-notify`,
        renameBearer,
        { ...rename(title), service },
        env
      );
    } finally {
      // Always settle the competing update, whether the assertion above threw or not.
      await updateDone;
    }

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: true });
    expect(put).toHaveBeenCalledWith(
      `rename:${id}`,
      expect.objectContaining({ title, personalKiloUserId: userId })
    );
    const [row] = await client.db
      .select({ title: cli_sessions_v2.title })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, id));
    expect(row?.title).toBe('Newer committed title');
  });
});

describe('Session Ingest user bearer boundaries', () => {
  it('registers a child only after the parent still passes tenant admission under lock', async () => {
    const parentSessionId = await seedSession();
    const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const move = client.db.transaction(async tx => {
      await tx
        .update(cli_sessions_v2)
        .set({ organization_id: orgId })
        .where(eq(cli_sessions_v2.session_id, parentSessionId));
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
      if (!rows[0]) throw new Error('Missing fixture transaction PID');
      locked.resolve(rows[0].pid);
      await release.promise;
    });
    const holderPid = await locked.promise;
    const created = request('/api/session', writeBearer, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, parentSessionId }),
    });
    try {
      let blocked = false;
      for (let trial = 0; trial < 2000 && !blocked; trial++) {
        const waiting = await client.db.execute(sql`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        blocked = waiting.rows.length > 0;
      }
      expect(blocked).toBe(true);
    } finally {
      release.resolve();
      await Promise.all([move, created]);
    }
    expect((await created).status).toBe(404);
    expect(
      await client.db
        .select()
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionId))
    ).toEqual([]);
  });

  it('resolves a grandchild only while its full ancestry stays personal', async () => {
    const root = await seedSession();
    const child = await seedSession();
    const grandchild = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ parent_session_id: root })
      .where(eq(cli_sessions_v2.session_id, child));
    await client.db
      .update(cli_sessions_v2)
      .set({ parent_session_id: child })
      .where(eq(cli_sessions_v2.session_id, grandchild));

    expect(await readPersonalRelayLineage(client.db, userId, [grandchild, child])).toEqual(
      new Map([
        [grandchild, { id: grandchild, parent: child, root }],
        [child, { id: child, parent: root, root }],
      ])
    );
    await reclassify(root);
    expect(await readPersonalRelayLineage(client.db, userId, [grandchild, child])).toEqual(
      new Map()
    );
  });

  it('refuses UTS ingest before legacy or feed I/O when upload admission is off', async () => {
    const id = await seedSession();
    const legacyRead = vi.fn(async () => {
      throw new Error('unexpected legacy secret read');
    });
    const calls = { ...fixture.calls };
    const response = await request(
      `/api/session/${id}/ingest`,
      writeBearer,
      { method: 'POST' },
      makeEnv({
        STS: testSts({ NEXTAUTH_SECRET: legacyRead }),
      })
    );
    expect(response.status).toBe(401);
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fixture.calls).toEqual(calls);
  });

  it('accepts an owned personal diff upload under the scoped write credential', async () => {
    const id = await seedSession();
    const response = await upload(id, writeBearer);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(ingestScoped).toHaveBeenCalledWith([diffItem], userId, id, 0, expect.any(Number), null);
  });

  it('refuses a read bearer, a revoked grant and a different owner before ingest', async () => {
    const own = await seedSession();
    const peer = await seedSession(null, otherUserId);
    const revoked = await mintWriteBearer({ sid: FIXTURE_REVOKED_SESSION });

    expect((await upload(own, readBearer)).status).toBe(403);
    expect((await upload(own, revoked)).status).toBe(401);
    expect((await upload(peer, writeBearer)).status).toBe(404);
    expect(ingestScoped).not.toHaveBeenCalled();
  });

  it('requires the verified tenant to match even when the owner has access to both organizations', async () => {
    const personal = await seedSession();
    const sameOrg = await seedSession(null, userId, orgId);
    const otherOrg = await seedSession(null, userId, otherOrgId);
    const orgBearer = await mintWriteBearer({ org: orgId });

    expect((await upload(personal, orgBearer)).status).toBe(404);
    expect((await upload(otherOrg, orgBearer)).status).toBe(404);
    expect((await upload(sameOrg, writeBearer)).status).toBe(404);
    expect(ingestScoped).not.toHaveBeenCalled();
    expect((await upload(sameOrg, orgBearer)).status).toBe(200);
    expect(ingestScoped).toHaveBeenCalledWith(
      [diffItem],
      userId,
      sameOrg,
      0,
      expect.any(Number),
      orgId
    );
  });

  it('refuses a matching organization bearer after the owner loses membership', async () => {
    const id = await seedSession(null, userId, otherOrgId);
    const bearer = await mintWriteBearer({ org: otherOrgId });
    expect((await upload(id, legacyBearer)).status).toBe(200);
    await client.db.execute(sql`
      DELETE FROM organization_memberships WHERE organization_id = ${otherOrgId} AND kilo_user_id = ${userId}
    `);
    try {
      ingestScoped.mockClear();
      expect((await upload(id, bearer)).status).toBe(404);
      expect(ingestScoped).not.toHaveBeenCalled();
    } finally {
      await client.db.execute(sql`
        INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
        VALUES (${otherOrgId}, ${userId}, 'owner');
      `);
    }
  });

  it('refuses a UTS upload after the session moves despite a warm personal cache', async () => {
    const id = await seedSession();
    expect((await upload(id, legacyBearer)).status).toBe(200);
    await reclassify(id);
    ingestScoped.mockClear();

    expect((await upload(id, writeBearer)).status).toBe(404);
    expect(ingestScoped).not.toHaveBeenCalled();
  });

  it('keeps organization and parent writes out of scoped uploads without changing legacy input', async () => {
    const id = await seedSession();
    const metadata = { type: 'kilo_meta', data: { platform: 'cli', orgId } };
    const otherTenantParent = await seedSession(null, userId, orgId);
    const session = { type: 'session', data: { title: 'Fixture', parentID: otherTenantParent } };
    const items = [metadata, session, diffItem];

    const scoped = await upload(id, writeBearer, 'legacy-and-uts', items);
    const legacyOff = await upload(id, legacyBearer, null, items);
    const legacyDual = await upload(id, legacyBearer, 'legacy-and-uts', items, 'uts-only');
    expect(scoped.status).toBe(200);
    expect(legacyOff.status).toBe(200);
    expect(legacyDual.status).toBe(200);
    expect(await legacyDual.text()).toBe(await legacyOff.text());
    expect(ingestScoped).toHaveBeenCalledWith(
      [
        { type: 'kilo_meta', data: { platform: 'cli' } },
        { type: 'session', data: { title: 'Fixture' } },
        diffItem,
      ],
      userId,
      id,
      0,
      expect.any(Number),
      null
    );
    expect(ingest.mock.calls).toEqual([
      [items, userId, id, 0, expect.any(Number)],
      [items, userId, id, 0, expect.any(Number)],
    ]);
  });

  it('keeps the legacy oversized bearer refusal when scoped uploads are enabled', async () => {
    const id = await seedSession();
    const oversizedLegacyBearer = `not-a-jwt.${'a'.repeat(9000)}.invalid`;
    const legacy = await upload(id, oversizedLegacyBearer, null);
    const optedIn = await upload(id, oversizedLegacyBearer, 'legacy-and-uts');

    expect(optedIn.status).toBe(legacy.status);
    expect([...optedIn.headers]).toEqual([...legacy.headers]);
    expect(await optedIn.text()).toBe(await legacy.text());
  });

  it('does not project delayed personal metadata into an organization session', async () => {
    const id = await seedSession();
    const changes = new Map([['title', 'Delayed title']]);
    await reclassify(id);
    await applyMetadataChanges(
      makeEnv(),
      userId,
      id,
      changes,
      undefined,
      undefined,
      undefined,
      null
    );

    const [row] = await client.db
      .select({ title: cli_sessions_v2.title })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, id));
    expect(row?.title).toBeNull();
  });

  it('refuses UTS before internal auth or consuming a valid web ticket', async () => {
    const id = await seedSession();
    const internalRead = vi.fn(async () => internalSecret);
    const env = makeEnv({
      STS: testSts({ INTERNAL_API_SECRET: internalRead }),
      SESSION_INGEST_CALLER_ACCEPT: 'legacy-and-binding',
    });
    const calls = { ...fixture.calls };
    const webUpgrade = { headers: { Upgrade: 'websocket' } };
    consumeTicket.mockResolvedValue({ userId });
    expect(
      (await request('/api/user/web?ticket=object.secret', readBearer, webUpgrade, env)).status
    ).toBe(401);
    expect(
      (
        await request(
          '/internal/cloud-agent/v1/session',
          readBearer,
          { method: 'POST', headers: { 'X-Internal-Secret': internalSecret } },
          env
        )
      ).status
    ).toBe(401);
    expect(
      (
        await request(
          `/internal/session/${id}/export`,
          readBearer,
          { headers: { 'X-Internal-Secret': internalSecret, 'X-Kilo-User-Id': userId } },
          env
        )
      ).status
    ).toBe(401);
    expect(consumeTicket).not.toHaveBeenCalled();
    expect(internalRead).not.toHaveBeenCalled();
    expect(fixture.calls).toEqual(calls);
    expect(
      (
        await request(
          '/api/user/web?ticket=object.secret',
          readBearer,
          webUpgrade,
          makeEnv({ USER_BEARER_ACCEPT: 'legacy-only' })
        )
      ).status
    ).toBe(204);
    expect(consumeTicket).toHaveBeenCalledOnce();
  });

  it('refuses the web ticket when a legacy header hides a UTS query token', async () => {
    const path = '/api/user/web?ticket=object.secret';
    const upgrade = { headers: { Upgrade: 'websocket' } };
    const token = encodeURIComponent(readBearer);
    const calls = { ...fixture.calls };
    consumeTicket.mockResolvedValue({ userId });

    expect((await request(`${path}&token=${token}`, legacyBearer, upgrade)).status).toBe(401);
    expect(
      (await request(`${path}&token=legacy&token=${token}`, legacyBearer, upgrade)).status
    ).toBe(401);
    expect(consumeTicket).not.toHaveBeenCalled();
    expect(fixture.calls).toEqual(calls);

    expect((await request(path, legacyBearer, upgrade)).status).toBe(204);
    expect(consumeTicket).toHaveBeenCalledOnce();
  });

  it('refuses UTS HEAD but still serves UTS GET and legacy HEAD', async () => {
    const id = await seedSession();
    const path = `/api/session/${id}/export`;
    const calls = { ...fixture.calls };
    expect((await request(path, readBearer, { method: 'HEAD' })).status).toBe(401);
    expect(fixture.calls).toEqual(calls);
    expect((await request(path, readBearer)).status).toBe(200);
    const response = await request(path, legacyBearer, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('refuses UTS read of a reclassified row even with a warm personal cache', async () => {
    const id = await seedSession();
    const path = `/api/session/${id}/export`;
    expect((await request(path, legacyBearer)).status).toBe(200);
    expect(cache.get(id)?.organizationId).toBeNull();
    await reclassify(id);
    vi.mocked(getSessionAccessCacheDO).mockClear();

    expect((await request(path, readBearer)).status).toBe(404);
    expect(getSessionAccessCacheDO).not.toHaveBeenCalled();
    expect((await request(path, legacyBearer)).status).toBe(200);
  });

  it.each(['share', 'unshare'])(
    'keeps public_id when reclassification commits before %s gets the lock',
    async operation => {
      const oldPublicId = crypto.randomUUID();
      const id = await seedSession(oldPublicId);
      const locked = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const holder = client.db.transaction(async tx => {
        await tx
          .update(cli_sessions_v2)
          .set({ organization_id: orgId })
          .where(eq(cli_sessions_v2.session_id, id));
        const { rows } = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid()::int as pid`
        );
        if (!rows[0]) throw new Error('Missing reclassification backend PID');
        locked.resolve(rows[0].pid);
        await release.promise;
      });
      void holder.catch(locked.reject);
      const holderPid = await locked.promise;
      const pending = request(`/api/session/${id}/${operation}`, shareBearer, shareBody);
      let queued = false;
      try {
        for (let attempt = 0; attempt < 400 && !queued; attempt++) {
          const { rows } = await client.db.execute(sql`
          select 1 from pg_stat_activity where datname = current_database()
            and wait_event_type = 'Lock' and ${holderPid} = any(pg_blocking_pids(pid))
        `);
          queued = rows.length > 0;
        }
      } finally {
        release.resolve();
        await holder;
      }
      const response = await pending;
      expect(queued).toBe(true);
      expect(response.status).toBe(404);
      expect(await publicIdOf(id)).toBe(oldPublicId);
    }
  );

  it.each([true, false])(
    'refuses UTS links after reclassification but not legacy links (live=%s)',
    async includeNewMessages => {
      const utsId = await seedSession();
      const legacyId = await seedSession();
      const init = {
        method: 'POST',
        body: JSON.stringify({ include_new_messages: includeNewMessages }),
      };
      const utsShare = await request(`/api/session/${utsId}/share`, shareBearer, init);
      const legacyShare = await request(`/api/session/${legacyId}/share`, legacyBearer, init);
      expect(utsShare.status).toBe(200);
      expect(legacyShare.status).toBe(200);
      const utsLink = `/session/${await lookupShareToken(utsShare)}`;
      const legacyLink = `/session/${await lookupShareToken(legacyShare)}`;
      const publicId = await publicIdOf(utsId);
      expect(publicId).toEqual(expect.any(String));
      expect((await request(utsLink, null)).status).toBe(200);

      await reclassify(utsId);
      await reclassify(legacyId);
      expect(await publicIdOf(utsId)).toBe(publicId);
      expect((await request(utsLink, null)).status).toBe(404);
      expect((await request(`${utsLink}/metadata`, null)).status).toBe(404);
      expect((await request(legacyLink, null)).status).toBe(200);
      expect((await request(`${legacyLink}/metadata`, null)).status).toBe(200);
    }
  );

  describe('CLI title report and share', () => {
    const titleOf = async (id: string) => {
      const [row] = await client.db
        .select({ title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, id));
      return row?.title;
    };
    const report = (
      id: string,
      bearer: string | null,
      titleMode: string | undefined,
      method = 'POST'
    ) =>
      request(
        `/api/session/${id}/title`,
        bearer,
        { method, body: JSON.stringify({ title: 'Renamed', generated: false }) },
        makeEnv({ SESSION_INGEST_UTS_TITLE: titleMode })
      );

    it('refuses a scoped title report while title admission is off', async () => {
      const id = await seedSession();
      expect((await report(id, writeBearer, undefined)).status).toBe(401);
      expect(await titleOf(id)).toBeNull();
    });

    it('titles only the caller personal row with the write scope', async () => {
      const own = await seedSession();
      const peer = await seedSession(null, otherUserId);
      const orgRow = await seedSession(null, userId, orgId);
      const orgBearer = await mintWriteBearer({ org: orgId });
      const revoked = await mintWriteBearer({ sid: FIXTURE_REVOKED_SESSION });

      expect((await report(own, readBearer, 'legacy-and-uts')).status).toBe(403);
      expect((await report(own, shareBearer, 'legacy-and-uts')).status).toBe(403);
      expect((await report(own, revoked, 'legacy-and-uts')).status).toBe(401);
      expect((await report(own, null, 'legacy-and-uts')).status).toBe(401);
      expect((await report(own, orgBearer, 'legacy-and-uts')).status).toBe(403);
      expect((await report(peer, writeBearer, 'legacy-and-uts')).status).toBe(404);
      expect((await report(orgRow, writeBearer, 'legacy-and-uts')).status).toBe(404);
      expect((await report(own, writeBearer, 'legacy-and-uts', 'PUT')).status).toBe(401);
      expect(await titleOf(own)).toBeNull();
      expect(await titleOf(peer)).toBeNull();
      expect(await titleOf(orgRow)).toBeNull();

      const applied = await report(own, writeBearer, 'legacy-and-uts');
      expect(applied.status).toBe(200);
      expect(await titleOf(own)).toBe('Renamed');
    });

    it('keeps the legacy title report for organization rows', async () => {
      const orgRow = await seedSession(null, userId, orgId);
      expect((await report(orgRow, legacyBearer, 'legacy-and-uts')).status).toBe(200);
      expect(await titleOf(orgRow)).toBe('Renamed');
    });

    it('admits the CLI share bearer for the caller personal row only', async () => {
      const own = await seedSession();
      const orgRow = await seedSession(null, userId, orgId);
      const cliShare = await fixture.mint({
        aud: 'session-ingest',
        scope: 'session-ingest:sessions.share',
        client_id: 'kilo-cli',
        sub: userId,
      });

      expect((await request(`/api/session/${own}/share`, writeBearer, shareBody)).status).toBe(403);
      expect((await request(`/api/session/${orgRow}/share`, cliShare, shareBody)).status).toBe(404);
      expect(await publicIdOf(orgRow)).toBeNull();
      const shared = await request(`/api/session/${own}/share`, cliShare, shareBody);
      expect(shared.status).toBe(200);
      expect(await publicIdOf(own)).toEqual(expect.any(String));
      expect(
        (await request(`/api/session/${own}/unshare`, cliShare, { method: 'POST' })).status
      ).toBe(200);
      expect(await publicIdOf(own)).toBeNull();
    });
  });
});
