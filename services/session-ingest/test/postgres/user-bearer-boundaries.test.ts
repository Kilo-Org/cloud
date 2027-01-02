import { testSts } from '../../src/sts-test-fixture';
import { createDrizzleClient, getWorkerDb, type DrizzleClient } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  device_sessions,
  kilocode_users,
  operation_ledgers,
  organizations,
} from '@kilocode/db/schema';
import {
  cloudAgentSessionScopeHeaders,
  cloudAgentSessionScopeV2Headers,
} from '@kilocode/session-ingest-contracts';
import {
  clearSecretCacheForTest,
  signKiloToken,
  signModernKiloToken,
} from '@kilocode/worker-utils';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { SESSION_INGEST_USER_DELETION_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify/limits';
import { base64url, decodeJwt } from 'jose';

import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import { SESSION_INGEST_DELETE_SCOPE } from '@kilocode/uts-contracts';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { z } from 'zod';
import { app } from '../../src/app';
import { signConnectionTicket } from '../../src/dos/connection-ticket';
import { getSessionAccessCacheDO } from '../../src/dos/SessionAccessCacheDO';
import type { Env } from '../../src/env';
import { applyMetadataChanges } from '../../src/ingest/metadata';
import { UserConnectionDO as UserConnection } from '../../src/dos/UserConnectionDO';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { lockSessionRetirement } from '../../src/services/session-row';
import {
  sendWithSessionRetirementFence,
  sessionRetirementForCreation,
} from '../../src/services/session-creation-fence';
import {
  SessionDeleteRaceError,
  type SessionDeleteTransaction,
} from '../../src/services/session-delete-serialization';
import worker from '../../src/index';
import { deleteHostedWorkspaceSessionRows } from '../../src/services/hosted-workspace-session';
import {
  confirmManagedPersonalSessionTeardown,
  prepareManagedPersonalSessionDelete,
} from '../../src/services/personal-session-tree';
import { sqlStateOf } from '../../src/util/db-failure';

import {
  readPersonalRelayLineage,
  readPersonalRelayLineageWithWitnesses,
} from '../../src/services/personal-relay-sessions';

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
  getAccessWithEpoch,
  getInvalidationEpoch,
  putValidated,
  consumeTicket,
  readDiff,
  readPersonalDiff,
  ingest,
  ingestScoped,
  notifyPersonalSessionRenamed,
  remove,
  clear,
  clearSession,
  notifySessionEvent,
  isRetired,
  ingestState,
} = vi.hoisted(() => {
  type CacheEntry = {
    sessionId: string;
    organizationId: string | null;
    cloudAgentSessionScopeId: string | null;
  };
  const cache = new Map<string, CacheEntry>();
  const deleted = new Set<string>();
  const ingestState = {
    failClearFor: new Set<string>(),
    beforeErase: new Map<string, () => Promise<void>>(),
    failIsRetiredFor: new Set<string>(),
    tombstoneProbes: new Map<string, () => Promise<boolean>>(),
  };
  return {
    cache,
    getAccess: vi.fn(async (id: string) => cache.get(id) ?? null),
    getAccessWithEpoch: vi.fn(async (id: string) => ({ access: cache.get(id) ?? null, epoch: 0 })),
    getInvalidationEpoch: vi.fn(async () => 0),
    putValidated: vi.fn(async (entry: CacheEntry) => {
      cache.set(entry.sessionId, entry);
    }),
    consumeTicket: vi.fn(),
    readDiff: vi.fn(),
    readPersonalDiff: vi.fn(),
    ingest: vi.fn(() => ({ accepted: true, changes: [] })),
    ingestScoped: vi.fn(() => ({ accepted: true, changes: [] })),
    notifyPersonalSessionRenamed: vi.fn<
      (
        kiloUserId: string,
        sessionId: string,
        title: string
      ) => Promise<{ delivered: boolean } | null>
    >(async () => ({ delivered: true })),
    remove: vi.fn(async (id: string) => {
      cache.delete(id);
    }),
    clear: vi.fn(async (kiloUserId: string, sessionId: string) => {
      await ingestState.beforeErase.get(sessionId)?.();
      if (ingestState.failClearFor.delete(sessionId)) throw new Error('erase failed');
      deleted.add(`${kiloUserId}/${sessionId}`);
    }),
    clearSession: vi.fn(async () => undefined),
    notifySessionEvent: vi.fn(async (_event: unknown, _retireSession?: true) => ({ delivered: 0 })),
    isRetired: vi.fn(async (kiloUserId: string, sessionId: string) => {
      const probe = ingestState.tombstoneProbes.get(sessionId);
      if (probe) return probe();
      if (ingestState.failIsRetiredFor.has(sessionId)) throw new Error('probe unavailable');
      return deleted.has(`${kiloUserId}/${sessionId}`);
    }),
    ingestState,
  };
});

vi.mock('../../src/dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => ({
    getAccess,
    getAccessWithEpoch,
    getInvalidationEpoch,
    putValidated,
    remove,
  })),
}));

vi.mock('../../src/dos/SessionIngestDO', () => ({
  getSessionIngestDO: (_env: unknown, params: { kiloUserId: string; sessionId: string }) => {
    const stream = () => new Response('{}').body;
    return {
      getAllStream: stream,
      getLiveSharedSessionStream: stream,
      getSharedSessionStream: stream,
      captureShareInfo: () => Date.now(),
      deleteShareInfo: () => undefined,
      readSessionDiff: readDiff,
      readPersonalSessionDiff: readPersonalDiff,
      ingest,
      ingestScoped,
      clear: () => clear(params.kiloUserId, params.sessionId),
      isDeleted: () => isRetired(params.kiloUserId, params.sessionId),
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
      clearSession,
      notifySessionEvent,
      invalidatePersonalRelayLineage: vi.fn(async () => undefined),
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
let managedBearer: string;

let readBearer: string;
let writeBearer: string;
let shareBearer: string;
let deleteBearer: string;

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

  ({ token: managedBearer } = await signKiloToken({
    userId,
    secret: legacySecret,
    expiresInSeconds: 600,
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
  deleteBearer = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.delete-personal',
    client_id: 'kilo-web',
    sub: userId,
  });
});

afterAll(async () => {
  if (!client) return;
  try {
    await client.db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, userId));
    await client.db
      .delete(cli_session_retirements)
      .where(inArray(cli_session_retirements.kilo_user_id, [userId, otherUserId]));
    await client.db.delete(cli_sessions_v2).where(sql`kilo_user_id in (${userId}, ${otherUserId})`);
    await client.db
      .delete(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
    await client.db.delete(organizations).where(eq(organizations.id, orgId));
    await client.db.delete(organizations).where(eq(organizations.id, otherOrgId));
    await client.db.delete(kilocode_users).where(sql`id in (${userId}, ${otherUserId})`);
  } finally {
    await client.pool.end();
  }
});

beforeEach(() => {
  clearSecretCacheForTest();
  vi.clearAllMocks();
  cache.clear();
  vi.stubGlobal('fetch', jwksFetch);
  ingestState.beforeErase.clear();
  ingestState.failIsRetiredFor.clear();
  ingestState.failClearFor.clear();
  ingestState.tombstoneProbes.clear();
});

afterEach(() => vi.unstubAllGlobals());

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    HYPERDRIVE: { connectionString },
    STS: testSts({
      NEXTAUTH_SECRET: legacySecret,
      INTERNAL_API_SECRET: internalSecret,
      SESSION_SHARE_JWT_SECRET: shareSecret,
    }),
    SESSION_SHARE_TOKEN_MIN_IAT: '0',
    DIRECT_INGEST_MAX_BYTES: '4194304',
    WORKER_ENV: 'development',
    UTS_FEED: fixture.feed,
    CONNECTION_TICKET_DO: {
      idFromString: (id: string) => id,
      get: () => ({ consume: consumeTicket }),
    },
    USER_CONNECTION_DO: {
      getByName: () => ({
        fetch: () => new Response(null, { status: 204 }),
        clearSession,
        notifySessionEvent,
      }),
    },
    ...overrides,
  } as Env;
}

async function seedSession(
  publicId: string | null = null,
  fields: Partial<typeof cli_sessions_v2.$inferInsert> = {}
): Promise<string> {
  const id = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  await client.db
    .insert(cli_sessions_v2)
    .values({ session_id: id, kilo_user_id: userId, public_id: publicId, ...fields });
  return id;
}

async function request(
  path: string,
  bearer: string | null,
  init: RequestInit & { service?: string } = {},
  env = makeEnv()
) {
  const headers = new Headers(init.headers);
  if (bearer !== null) headers.set('Authorization', `Bearer ${bearer}`);
  if (init.service !== undefined) headers.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, init.service);
  return await app.request(`http://localhost:8821${path}`, { ...init, headers }, env);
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

function upload(id: string, bearer: string, items: unknown[] = [diffItem]) {
  const body = JSON.stringify({ data: items });
  return request(
    `/api/session/${id}/ingest`,
    bearer,
    { method: 'POST', body, headers: { 'Content-Length': String(body.length) } },
    makeEnv()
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

const rename = (title: string, organizationId: string | null = null) => ({
  method: 'POST',
  body: JSON.stringify({ title, organization_id: organizationId }),
});
const renameEnv = () =>
  makeEnv({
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

async function waitsForApplicationBlockedBy(
  applicationName: string,
  blockerPid: number,
  timeoutMs = 2_000
): Promise<boolean> {
  const observer = await client.pool.connect();
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { rows } = await observer.query<{ pid: number }>(
        `select pid from pg_stat_activity
          where wait_event_type = 'Lock'
            and application_name = $1
            and $2 = any(pg_blocking_pids(pid))`,
        [applicationName, blockerPid]
      );
      if (rows.length > 0) return true;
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

/**
 * The KV surface `UserConnectionDO` uses. Storage `get` accepts one key or a
 * batch of up to 128 keys and returns a Map for the batch form, so this fake
 * answers both shapes; a batch of missing keys yields an empty Map.
 */
function renameStorage(stored: Map<string, unknown>) {
  return {
    put: async (key: string, value: unknown) => void stored.set(key, value),
    get: async (key: string | string[]) => {
      if (Array.isArray(key)) {
        const found = new Map<string, unknown>();
        for (const item of key) {
          if (stored.has(item)) found.set(item, stored.get(item));
        }
        return found;
      }
      return stored.get(key);
    },
    delete: async (key: string) => void stored.delete(key),
    kv: { get: () => undefined },
  };
}

describe('Session Ingest personal rename relay', () => {
  it('advertises and admits the rename scope whenever STS can verify it', async () => {
    const scopesSupported = z.object({ scopes_supported: z.array(z.string()) });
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
        // Development with a non-local issuer: production pins every selector but `disabled` to
        // STS, so only this deployment can exercise a mixed receiver whose STS cannot be verified.
        STS_ENVIRONMENT: 'development',
        STS_ISSUER: 'https://sts.example.test',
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
        STS_ENVIRONMENT: 'production',
      })
    );
    // Strict is an STS receiver too: the scope is advertised exactly when the workload proof
    // can be verified.
    expect(scopesSupported.parse(await stsOnly.json()).scopes_supported).toContain(
      'session-ingest:sessions.rename-notify'
    );
    // A mixed mode without a valid STS environment/origin is not ready either.
    const missingEnvironment = await request(
      '/.well-known/oauth-protected-resource',
      null,
      {},
      makeEnv({})
    );
    expect(scopesSupported.parse(await missingEnvironment.json()).scopes_supported).not.toContain(
      'session-ingest:sessions.rename-notify'
    );

    const id = await seedSession();
    const renameBearer = await mutationBearer('session-ingest:sessions.rename-notify');
    const service = await renameServiceBearer();
    const path = `/api/session/${id}/rename-notify`;
    // Strict admits the scoped arm through the same STS workload proof.
    expect(
      (
        await request(
          path,
          renameBearer,
          { ...rename('T'), service },
          makeEnv({
            STS_ENVIRONMENT: 'production',
          })
        )
      ).status
    ).toBe(200);
    // The STS workload proof is still required; the auth-family switch is gone.
    expect((await request(path, renameBearer, rename('T'))).status).toBe(401);
    expect((await request(path, renameBearer, rename('T'), renameEnv())).status).toBe(401);
    expect(
      (await request(path, renameBearer, { ...rename('T'), service }, renameEnv())).status
    ).toBe(200);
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
    const foreign = await seedSession(null, { kilo_user_id: otherUserId });
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, foreign));
    const org = await seedSession(null, { organization_id: orgId });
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
        setWebSocketAutoResponse: () => undefined,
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

    // The title committed above; only the tenant moved. The scoped personal rename no longer
    // resolves the row, nothing is redelivered, and the committed title is left committed.
    await reclassify(id);
    expect((await notify(id)).status).toBe(404);
    expect(send).toHaveBeenCalledTimes(1);
    const [committed] = await client.db
      .select({ title: cli_sessions_v2.title })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, id));
    expect(committed?.title).toBe(title);
  });

  it('refuses an explicit-organization notification for a personal row without reverting the title', async () => {
    const title = 'Committed tenant-bound title';
    const id = await seedSession();
    await client.db
      .update(cli_sessions_v2)
      .set({ title })
      .where(eq(cli_sessions_v2.session_id, id));
    const env = renameEnv();
    const service = await renameServiceBearer();
    const put = vi.fn(async (): Promise<void> => undefined);
    const send = vi.fn();
    const connection = new UserConnection(
      {
        getWebSockets: () => [],
        setWebSocketAutoResponse: () => undefined,
        storage: { put, kv: { get: () => undefined } },
      } as never,
      env
    );
    notifyPersonalSessionRenamed.mockImplementation(
      connection.notifyPersonalSessionRenamed.bind(connection)
    );

    const response = await request(
      `/api/session/${id}/rename-notify`,
      purposeBearer,
      { ...rename(title, orgId), service },
      env
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, error: 'tenant_changed' });
    expect(notifyPersonalSessionRenamed).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const [committed] = await client.db
      .select({ title: cli_sessions_v2.title })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, id));
    expect(committed?.title).toBe(title);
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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
    const id = await seedSession(null, { organization_id: orgId });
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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
    const id = await seedSession(null, { organization_id: orgId });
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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

  it('defers an unqualified entry that matches another tenant instead of replaying it', async () => {
    const id = await seedSession(null, { kilo_user_id: otherUserId });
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
        setWebSocketAutoResponse: () => undefined,
        storage: renameStorage(stored),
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
    const get = vi.fn(async (_key: string | string[]) => {
      // The first read is the batch of advertised keys; cleanup then re-reads the
      // single key it would delete.
      if (reads++ === 0) return new Map([[`rename:${id}`, stale]]);
      return replacement;
    });
    const remove = vi.fn(async () => undefined);
    const connection = new UserConnection(
      {
        getWebSockets: () => [socket],
        setWebSocketAutoResponse: () => undefined,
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
    // Cleanup re-read the key and found the replacement, so it deleted nothing.
    expect(get).toHaveBeenCalledTimes(2);
    expect(Array.isArray(get.mock.calls[0][0])).toBe(true);
    expect(get.mock.calls[1][0]).toBe(`rename:${id}`);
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
      {
        getWebSockets: () => [socket],
        setWebSocketAutoResponse: () => undefined,
        storage: { put, kv: { get: () => undefined } },
      } as never,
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

const deletion = { method: 'DELETE' };

function taggedConnection(name: string) {
  const url = new URL(connectionString);
  url.searchParams.set('application_name', name);
  return url.toString();
}

function envWithLockTimeout(ms: number) {
  const env = makeEnv();
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c lock_timeout=${ms}ms`);
  return { ...env, HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: url.toString() } };
}

function deletionEnvFor(name: string) {
  const env = makeEnv();
  return {
    ...env,
    HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: taggedConnection(name) },
  };
}

async function waitsForDelete(candidate: string, deleter: string, operation: Promise<unknown>) {
  let finished = false;
  function markFinished() {
    finished = true;
  }
  void operation.then(markFinished, markFinished);
  for (let attempt = 0; attempt < 2000 && !finished; attempt += 1) {
    const waiting = await client.db.execute(sql`
      SELECT 1 FROM pg_stat_activity AS waiter
      JOIN pg_stat_activity AS holder ON holder.pid = ANY(pg_blocking_pids(waiter.pid))
      WHERE waiter.application_name = ${candidate} AND holder.application_name = ${deleter}
    `);
    if (waiting.rows.length > 0) return true;
  }
  return false;
}

describe('Session Ingest personal browser deletion', () => {
  it('orders a live send after a ledger miss before the concurrent scoped delete can commit', async () => {
    const id = await seedSession();
    const relayTag = `relay-${id}`;
    const deleteTag = `delete-${id}`;
    const relayDb = getWorkerDb(taggedConnection(relayTag));
    const read = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const gated = {
      transaction<T>(run: (tx: SessionDeleteTransaction) => Promise<T>) {
        return relayDb.transaction(tx =>
          run(
            new Proxy(tx, {
              get(target, key, receiver) {
                if (key !== 'execute') return Reflect.get(target, key, receiver);
                return async (query: SQL) => {
                  const result = await target.execute(query);
                  if (query.queryChunks.includes(cli_session_retirements)) {
                    expect(result.rows).toEqual([]);
                    read.resolve();
                    await release.promise;
                  }
                  return result;
                };
              },
            })
          )
        );
      },
    };
    const relay = sendWithSessionRetirementFence(gated, userId, [id], retired => {
      expect(retired.has(id)).toBe(false);
      order.push('send');
    });
    await Promise.race([
      read.promise,
      relay.then(() => {
        throw new Error('Expected a paused ledger miss');
      }),
    ]);
    const deletionResult = request(
      `/api/session/${id}`,
      deleteBearer,
      deletion,
      deletionEnvFor(deleteTag)
    ).then(response => {
      order.push('deleted');
      return response;
    });
    try {
      expect(await waitsForDelete(deleteTag, relayTag, deletionResult)).toBe(true);
      expect(order).toEqual([]);
    } finally {
      release.resolve();
      await Promise.all([relay, deletionResult]);
    }
    expect((await deletionResult).status).toBe(200);
    expect(order).toEqual(['send', 'deleted']);
    await sendWithSessionRetirementFence(relayDb, userId, [id], retired =>
      expect(retired.has(id)).toBe(true)
    );
  });

  it('advertises and admits the scoped deletion beside the legacy credential', async () => {
    const env = makeEnv();
    const metadata = await request('/.well-known/oauth-protected-resource', null, {}, env);
    expect(await metadata.json()).toMatchObject({
      scopes_supported: expect.arrayContaining([SESSION_INGEST_DELETE_SCOPE]),
    });
    const legacyId = await seedSession();
    expect((await request(`/api/session/${legacyId}`, legacyBearer, deletion, env)).status).toBe(
      200
    );
    expect(await publicIdOf(legacyId)).toBeUndefined();
    const id = await seedSession();
    const path = `/api/session/${id}`;
    expect((await request(path, deleteBearer, deletion, env)).status).toBe(200);
    expect(await publicIdOf(id)).toBeUndefined();

    const accountLeaf = await seedSession();
    const { token } = await signKiloToken({
      userId,
      secret: legacySecret,
      expiresInSeconds: 600,
      audience: SESSION_INGEST_USER_DELETION_AUDIENCE,
    });
    expect((await request(`/api/session/${accountLeaf}`, token, deletion, env)).status).toBe(200);
    expect(await publicIdOf(accountLeaf)).toBeUndefined();
  });

  it('managed-personal cleanup refuses mixed tenant or mismatched Cloud identity and retires an exact personal tree', async () => {
    const cloudId = `workspace_${crypto.randomUUID()}` as const;
    const mixed = await seedSession(null, { cloud_agent_session_id: cloudId });
    const orgChild = await seedSession(null, { parent_session_id: mixed, organization_id: orgId });
    const nextCloudId = `workspace_${crypto.randomUUID()}` as const;
    const root = await seedSession(null, { cloud_agent_session_id: nextCloudId });
    const child = await seedSession(null, { parent_session_id: root });
    const managedDelete = (id: string, cloud: string, bearer = managedBearer) =>
      request(`/api/session/${id}/managed-personal?cloudAgentSessionId=${cloud}`, bearer, deletion);
    expect((await managedDelete(mixed, cloudId)).status).toBe(409);
    await expect(
      prepareManagedPersonalSessionDelete(client.db, {
        kiloUserId: userId,
        sessionId: mixed,
        cloudAgentSessionId: cloudId,
        generation: null,
      })
    ).rejects.toThrow('workspace_identity_conflict');
    expect((await managedDelete(root, cloudId)).status).toBe(409);
    expect((await managedDelete(root, nextCloudId, deleteBearer)).status).toBe(401);
    expect((await managedDelete(root, nextCloudId, legacyBearer)).status).toBe(403);
    for (const id of [mixed, orgChild, root, child]) expect(await publicIdOf(id)).toBeNull();
    expect(clear).not.toHaveBeenCalled();
    expect((await managedDelete(root, nextCloudId)).status).toBe(409);
    const identity = {
      kiloUserId: userId,
      sessionId: root,
      cloudAgentSessionId: nextCloudId,
      generation: crypto.randomUUID(),
    };
    await prepareManagedPersonalSessionDelete(client.db, identity);
    await prepareManagedPersonalSessionDelete(client.db, identity);
    expect(
      await client.db
        .select({ result: operation_ledgers.canonical_result })
        .from(operation_ledgers)
        .where(
          and(eq(operation_ledgers.kilo_user_id, userId), eq(operation_ledgers.operation_key, root))
        )
    ).toEqual([{ result: { generation: identity.generation, kiloSessionId: root } }]);
    expect((await managedDelete(root, nextCloudId)).status).toBe(409);
    await expect(
      confirmManagedPersonalSessionTeardown(client.db, {
        ...identity,
        generation: crypto.randomUUID(),
      })
    ).rejects.toThrow('workspace_identity_conflict');
    await applyMetadataChanges(
      makeEnv(),
      userId,
      child,
      new Map([
        ['orgId', orgId],
        ['parentId', null],
      ])
    );
    await applyMetadataChanges(makeEnv(), userId, orgChild, new Map([['parentId', root]]));
    const lineage = await client.db
      .select({
        id: cli_sessions_v2.session_id,
        org: cli_sessions_v2.organization_id,
        parent: cli_sessions_v2.parent_session_id,
      })
      .from(cli_sessions_v2)
      .where(inArray(cli_sessions_v2.session_id, [child, orgChild]));
    expect(lineage).toEqual(
      expect.arrayContaining([
        { id: child, org: null, parent: root },
        { id: orgChild, org: orgId, parent: mixed },
      ])
    );
    expect(clear).not.toHaveBeenCalled();
    await confirmManagedPersonalSessionTeardown(client.db, identity);

    expect((await managedDelete(root, nextCloudId)).status).toBe(200);
    expect((await managedDelete(root, nextCloudId)).status).toBe(200);
    expect(await publicIdOf(root)).toBeUndefined();
    expect(await publicIdOf(child)).toBeUndefined();
    expect(await publicIdOf(orgChild)).toBeNull();
    const retired = await client.db
      .select({ id: cli_session_retirements.session_id })
      .from(cli_session_retirements)
      .where(
        and(
          eq(cli_session_retirements.kilo_user_id, userId),
          eq(cli_session_retirements.erase_root_session_id, root)
        )
      );
    expect(new Set(retired.map(row => row.id))).toEqual(new Set([root, child]));
    expect(
      await client.db
        .select({ status: operation_ledgers.status })
        .from(operation_ledgers)
        .where(
          and(eq(operation_ledgers.kilo_user_id, userId), eq(operation_ledgers.operation_key, root))
        )
    ).toEqual([{ status: 'completed' }]);
  });

  it('finishes managed-personal erasure after acknowledged teardown even when legacy cleanup already removed the catalog row', async () => {
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}` as const;
    const sessionId = await seedSession(null, { cloud_agent_session_id: cloudAgentSessionId });
    const identity = { kiloUserId: userId, sessionId, cloudAgentSessionId, generation: null };
    await expect(prepareManagedPersonalSessionDelete(client.db, identity)).resolves.toEqual({
      generation: null,
    });
    const concreteReceipt = { ...identity, generation: crypto.randomUUID() };
    await expect(prepareManagedPersonalSessionDelete(client.db, concreteReceipt)).resolves.toEqual({
      generation: null,
    });
    await expect(confirmManagedPersonalSessionTeardown(client.db, concreteReceipt)).rejects.toThrow(
      'workspace_identity_conflict'
    );
    await client.db
      .delete(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.kilo_user_id, userId), eq(cli_sessions_v2.session_id, sessionId))
      );
    const path = `/api/session/${sessionId}/managed-personal?cloudAgentSessionId=${cloudAgentSessionId}`;
    expect((await request(path, managedBearer, deletion)).status).toBe(409);
    expect(clear).not.toHaveBeenCalled();
    await confirmManagedPersonalSessionTeardown(client.db, identity);
    expect((await request(path, managedBearer, deletion)).status).toBe(200);
    expect(clear).toHaveBeenCalledExactlyOnceWith(userId, sessionId);
    expect(
      await client.db
        .select({ status: operation_ledgers.status })
        .from(operation_ledgers)
        .where(
          and(
            eq(operation_ledgers.kilo_user_id, userId),
            eq(operation_ledgers.operation_key, sessionId)
          )
        )
    ).toEqual([{ status: 'completed' }]);
  });

  it('retries a hosted delete after a child arrives between discovery and retirement locks', async () => {
    const workspaceId = `worktree_${crypto.randomUUID()}` as const;
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}` as const;
    await client.db
      .insert(cloud_agent_worktrees)
      .values({ worktree_id: workspaceId, kilo_user_id: userId });
    const root = await seedSession(null, {
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_worktree_id: workspaceId,
    });
    const survivor = await seedSession(null, {
      cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      cloud_agent_worktree_id: workspaceId,
    });
    const holderName = `hold-${root}`;
    const deleterName = `delete-${root}`;
    const reached = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const holder = client.db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('application_name', ${holderName}, true)`);
      await lockSessionRetirement(tx, userId, [root]);
      reached.resolve();
      const child = await finish.promise;
      await tx
        .insert(cli_sessions_v2)
        .values({ kilo_user_id: userId, session_id: child, parent_session_id: root });
    });
    void holder.catch(reached.reject);
    await reached.promise;
    const child = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const deleting = createDrizzleClient({
      connectionString,
      poolConfig: { application_name: deleterName },
      ssl: false,
    });
    const params = {
      kiloUserId: userId,
      workspaceId,
      cloudAgentSessionId,
      sessionId: root,
      requirePersonalSubtree: true,
    } as const;
    const pending = deleteHostedWorkspaceSessionRows(deleting.db, params).then(
      () => null,
      (error: unknown) => error
    );
    try {
      try {
        expect(await waitsForDelete(deleterName, holderName, pending)).toBe(true);
      } finally {
        finish.resolve(child);
        await holder;
      }
      expect(await pending).toBeInstanceOf(SessionDeleteRaceError);
      expect(await publicIdOf(root)).toBeNull();
      expect(await publicIdOf(child)).toBeNull();
      const result = await deleteHostedWorkspaceSessionRows(deleting.db, params);
      expect(result.deletedSessionIds).toEqual([child, root]);
      expect(await publicIdOf(survivor)).toBeNull();
    } finally {
      await deleting.pool.end();
    }
  });

  it('deletes an owned personal subtree with its events and cleanup, never another owner or tenant', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    const foreign = await seedSession(null, { kilo_user_id: otherUserId });
    const mixed = await seedSession();
    const orgChild = await seedSession(null, { parent_session_id: mixed, organization_id: orgId });
    const managed = await seedSession(null, { cloud_agent_session_id: `agent-${root}` });
    const env = makeEnv();
    const remove = (id: string, bearer = deleteBearer) =>
      request(`/api/session/${id}`, bearer, deletion, env);
    const writer = await mutationBearer('session-ingest:sessions.write');
    const cli = await mutationBearer('session-ingest:sessions.delete-personal', {
      client_id: 'kilo-cli',
    });
    const mobile = await mutationBearer('session-ingest:sessions.delete-personal', {
      client_id: 'kilo-mobile',
    });
    const org = await mutationBearer('session-ingest:sessions.delete-personal', { org: orgId });
    for (const token of [writer, mobile, org]) expect((await remove(root, token)).status).toBe(403);
    for (const id of [foreign, mixed, orgChild]) expect((await remove(id)).status).toBe(404);
    expect((await remove(managed)).status).toBe(409);
    expect(clear).not.toHaveBeenCalled();
    expect(notifySessionEvent).not.toHaveBeenCalled();
    expect(clearSession).not.toHaveBeenCalled();
    for (const id of [root, child, foreign, mixed, orgChild, managed]) {
      expect(await publicIdOf(id)).toBeNull();
    }

    const deleted = await remove(root);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ success: true });
    expect(await publicIdOf(root)).toBeUndefined();
    expect(await publicIdOf(child)).toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(2);
    expect(clear).toHaveBeenCalledWith(userId, root);
    expect(clear).toHaveBeenCalledWith(userId, child);
    expect(new Set(clearSession.mock.calls.flat())).toEqual(new Set([root, child]));
    expect(notifySessionEvent.mock.calls).toEqual(
      [child, root].map(sessionId => [
        expect.objectContaining({
          type: 'session.deleted',
          data: expect.objectContaining({ sessionId }),
        }),
        true,
      ])
    );
    // The rows are gone and the tombstone remains, so a retry answers success
    // instead of 404 (the erase is already complete).
    expect((await remove(root)).status).toBe(200);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(
      (
        await request(
          '/api/session',
          deleteBearer,
          { method: 'POST', body: JSON.stringify({ sessionId: root }) },
          env
        )
      ).status
    ).toBe(403);
    expect(
      [401, 403].includes(
        (await request(`/api/session/${root}/ingest`, deleteBearer, { method: 'POST' }, env)).status
      )
    ).toBe(true);

    // The CLI holds the same personal authority as the web app.
    const cliRoot = await seedSession();
    expect((await remove(foreign, cli)).status).toBe(404);
    expect((await remove(mixed, cli)).status).toBe(404);
    expect((await remove(cliRoot, cli)).status).toBe(200);
    expect(await publicIdOf(cliRoot)).toBeUndefined();
    expect(await publicIdOf(foreign)).toBeNull();
  });

  it.each([
    { label: 'a request-bound claim', claims: { req: 'req_fixture' } },
    { label: 'a bot claim', claims: { bot_user: true as const } },
  ])('refuses $label on an otherwise valid delete bearer', async ({ claims }) => {
    const id = await seedSession();
    const env = makeEnv();
    const token = await fixture.mint({
      aud: 'session-ingest',
      scope: SESSION_INGEST_DELETE_SCOPE,
      client_id: 'kilo-web',
      sub: userId,
      ...claims,
    });
    expect((await request(`/api/session/${id}`, token, deletion, env)).status).toBe(401);
    expect(await publicIdOf(id)).toBeNull();
    expect(clear).not.toHaveBeenCalled();
  });

  it('refuses a cyclic parent chain without deleting or cleaning it', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    await client.db
      .update(cli_sessions_v2)
      .set({ parent_session_id: child })
      .where(and(eq(cli_sessions_v2.session_id, root), eq(cli_sessions_v2.kilo_user_id, userId)));
    const env = makeEnv();
    expect((await request(`/api/session/${root}`, deleteBearer, deletion, env)).status).toBe(404);
    expect(clear).not.toHaveBeenCalled();
    expect(clearSession).not.toHaveBeenCalled();
    expect(await publicIdOf(root)).toBeNull();
    expect(await publicIdOf(child)).toBeNull();
  });

  it('revokes a warm legacy export before the descendant enters the first erase batch', async () => {
    const root = await seedSession();
    const children = await Promise.all(
      Array.from({ length: 9 }, () => seedSession(null, { parent_session_id: root }))
    );
    const lastChild = children.sort().at(-1);
    if (!lastChild) throw new Error('Missing descendant');
    const env = makeEnv();
    const exportPath = `/api/session/${lastChild}/export`;
    expect((await request(exportPath, legacyBearer, {}, env)).status).toBe(200);
    expect(cache.has(lastChild)).toBe(true);
    await request(`/api/session/${root}`, deleteBearer, deletion, env);
    expect(await publicIdOf(lastChild)).toBeUndefined();
    expect(cache.has(lastChild)).toBe(true);
    expect((await request(exportPath, legacyBearer, {}, env)).status).toBe(404);
    await worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *', noRetry() {} }, env);
  });

  it('does not commit a scoped retirement after account erasure disables access', async () => {
    const id = await seedSession();
    const holderName = `account-erasure-${id}`;
    const deleteName = `delete-${id}`;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = client.db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('application_name', ${holderName}, true)`);
      await lockSessionRetirement(tx, userId, [id]);
      held.resolve();
      await release.promise;
    });
    void holder.catch(held.reject);
    await held.promise;
    const pending = request(
      `/api/session/${id}`,
      deleteBearer,
      deletion,
      deletionEnvFor(deleteName)
    );
    try {
      expect(await waitsForDelete(deleteName, holderName, pending)).toBe(true);
      await client.db
        .update(kilocode_users)
        .set({ blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, userId));
      release.resolve();
      expect((await pending).status).toBe(404);
      expect(await publicIdOf(id)).toBeNull();
    } finally {
      release.resolve();
      await holder;
      await pending;
      await client.db
        .update(kilocode_users)
        .set({ blocked_at: null })
        .where(eq(kilocode_users.id, userId));
    }
  });

  it('commits the entire subtree, erases it in bounded batches and resumes without the root DO', async () => {
    const ids: string[] = [];
    let parent: string | undefined;
    for (let depth = 0; depth < 12; depth += 1) {
      const id = await seedSession(null, parent === undefined ? {} : { parent_session_id: parent });
      ids.push(id);
      parent = id;
    }
    const env = makeEnv();
    const path = `/api/session/${ids[0]}`;
    const committed = await request(path, deleteBearer, deletion, env);
    expect(committed.status).toBe(202);
    expect(await committed.json()).toEqual({ success: true, cleanup: 'pending' });
    for (const id of ids) expect(await publicIdOf(id)).toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(8);
    await worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *', noRetry() {} }, env);
    expect(clear).toHaveBeenCalledTimes(12);
    expect(new Set(clear.mock.calls.map(([, id]) => id))).toEqual(new Set(ids));
    expect((await request(path, deleteBearer, deletion, env)).status).toBe(200);
    expect(clear).toHaveBeenCalledTimes(12);
  });

  it('refuses when a concurrent organization assignment holds the row before validation', async () => {
    const root = await seedSession();
    const env = makeEnv();
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const assignment = client.db.transaction(async tx => {
      await tx
        .update(cli_sessions_v2)
        .set({ organization_id: orgId })
        .where(and(eq(cli_sessions_v2.session_id, root), eq(cli_sessions_v2.kilo_user_id, userId)));
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid()::int as pid`);
      if (!rows[0]) throw new Error('Missing assignment backend PID');
      locked.resolve(rows[0].pid);
      await release.promise;
    });
    void assignment.catch(locked.reject);
    const holderPid = await locked.promise;
    const pending = request(`/api/session/${root}`, deleteBearer, deletion, env);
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
      await assignment;
    }
    const response = await pending;

    expect(queued).toBe(true);
    expect(response.status).toBe(404);
    expect(clear).not.toHaveBeenCalled();
    expect(clearSession).not.toHaveBeenCalled();
    const [row] = await client.db
      .select({ organizationId: cli_sessions_v2.organization_id })
      .from(cli_sessions_v2)
      .where(and(eq(cli_sessions_v2.session_id, root), eq(cli_sessions_v2.kilo_user_id, userId)));
    expect(row?.organizationId).toBe(orgId);
  });

  it('deletes only the caller’s row when another owner holds the same session ID', async () => {
    const id = await seedSession();
    await client.db.insert(cli_sessions_v2).values({ session_id: id, kilo_user_id: otherUserId });
    const env = makeEnv();
    expect((await request(`/api/session/${id}`, deleteBearer, deletion, env)).status).toBe(200);
    const remaining = await client.db
      .select({ owner: cli_sessions_v2.kilo_user_id })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, id));
    expect(remaining).toEqual([{ owner: otherUserId }]);
    expect(clearSession.mock.calls).toEqual([[id]]);
    const otherWriter = await mutationBearer('session-ingest:sessions.write', { sub: otherUserId });
    expect(
      (
        await request(
          '/api/session',
          otherWriter,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: id }),
          },
          env
        )
      ).status
    ).toBe(200);
  });

  it('takes the same retirement fence for overlapping scoped and legacy subtree deletes', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holderName = `hold-${root}`;
    const holder = client.db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('application_name', ${holderName}, true)`);
      await lockSessionRetirement(tx, userId, [child]);
      held.resolve();
      await release.promise;
    });
    void holder.catch(held.reject);
    await held.promise;
    const legacyName = `legacy-${root}`;
    const scopedName = `scoped-${root}`;
    const legacy = request(
      `/api/session/${root}`,
      legacyBearer,
      deletion,
      deletionEnvFor(legacyName)
    );
    const scoped = request(
      `/api/session/${child}`,
      deleteBearer,
      deletion,
      deletionEnvFor(scopedName)
    );
    try {
      expect(await waitsForDelete(legacyName, holderName, legacy)).toBe(true);
      expect(await waitsForDelete(scopedName, holderName, scoped)).toBe(true);
    } finally {
      release.resolve();
      await holder;
      await Promise.all([legacy, scoped]);
    }
    expect((await legacy).status).toBe(200);
    expect(await publicIdOf(root)).toBeUndefined();
    expect(await publicIdOf(child)).toBeUndefined();
  });

  it.each(['v1', 'v2'])(
    'refuses %s scoped creation queued behind the personal delete of the same ID',
    async version => {
      const id = await seedSession();
      const scopeId = `agent-${id}`;
      const worktreeId = `worktree_${crypto.randomUUID()}`;
      const memberRoot = await seedSession(null, {
        cloud_agent_session_id: scopeId,
        cloud_agent_session_scope_id: scopeId,
        ...(version === 'v2' ? { cloud_agent_worktree_id: worktreeId } : {}),
      });
      const deleter = `delete-${id}`;
      const creator = `create-${id}`;
      const held = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const lockName = `hold-${id}`;
      const holder = client.db.transaction(async tx => {
        await tx.execute(sql`SELECT set_config('application_name', ${lockName}, true)`);
        await tx
          .select({ id: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(and(eq(cli_sessions_v2.session_id, id), eq(cli_sessions_v2.kilo_user_id, userId)))
          .for('update');
        held.resolve();
        await finish.promise;
      });
      void holder.catch(held.reject);
      await held.promise;
      const deleting = request(
        `/api/session/${id}`,
        deleteBearer,
        deletion,
        deletionEnvFor(deleter)
      );
      const queued = await waitsForDelete(deleter, lockName, deleting);
      if (!queued) finish.resolve();
      expect(queued).toBe(true);
      const creation = request(
        '/internal/cloud-agent/v1/session',
        legacyBearer,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-secret': internalSecret,
            ...(version === 'v1'
              ? {
                  [cloudAgentSessionScopeHeaders.protocolVersion]: '1',
                  [cloudAgentSessionScopeHeaders.cloudAgentSessionId]: scopeId,
                  [cloudAgentSessionScopeHeaders.rootKiloSessionId]: memberRoot,
                }
              : {
                  [cloudAgentSessionScopeHeaders.protocolVersion]: '2',
                  [cloudAgentSessionScopeV2Headers.worktreeId]: worktreeId,
                  [cloudAgentSessionScopeV2Headers.expectedOrganization]: 'personal',
                  [cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds]: memberRoot,
                }),
          },
          body: JSON.stringify({ sessionId: id, parentSessionId: memberRoot }),
        },
        deletionEnvFor(creator)
      );
      try {
        expect(await waitsForDelete(creator, deleter, creation)).toBe(true);
      } finally {
        finish.resolve();
        await holder;
        await deleting;
      }
      expect((await deleting).status).toBe(200);
      const response = await creation;
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ success: false, error: 'session_deleted' });
      expect(await publicIdOf(id)).toBeUndefined();
    }
  );

  it('refuses recreation of a tombstoned personal session', async () => {
    const id = await seedSession();
    const env = makeEnv();
    expect((await request(`/api/session/${id}`, deleteBearer, deletion, env)).status).toBe(200);
    const writeBearer = await mutationBearer('session-ingest:sessions.write');
    const response = await request(
      '/api/session',
      writeBearer,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: id }),
      },
      env
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, error: 'session_retired' });
  });

  it('refuses an ID with a committed retirement while the Durable Object cannot answer', async () => {
    const id = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    await client.db.execute(sql`
      INSERT INTO cli_session_retirements (kilo_user_id, session_id, erase_root_session_id)
      VALUES (${userId}, ${id}, ${id})
    `);
    ingestState.failIsRetiredFor.add(id);
    const writeBearer = await mutationBearer('session-ingest:sessions.write');

    const response = await request(
      '/api/session',
      writeBearer,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: id }),
      },
      makeEnv()
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, error: 'session_retired' });
    await client.db
      .delete(cli_session_retirements)
      .where(
        and(
          eq(cli_session_retirements.kilo_user_id, userId),
          eq(cli_session_retirements.session_id, id)
        )
      );
  });

  it('does not publish a placeholder during the mandatory probe or delete a concurrent Cloud Agent create', async () => {
    const id = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const scopeId = `agent-${id}`;
    const memberRoot = await seedSession(null, {
      cloud_agent_session_id: scopeId,
      cloud_agent_session_scope_id: scopeId,
    });
    const publicName = `public-${id}`;
    const agentName = `agent-${id}`;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    ingestState.tombstoneProbes.set(
      id,
      vi
        .fn<() => Promise<boolean>>(async () => {
          entered.resolve();
          await release.promise;
          throw new Error('final tombstone probe unavailable');
        })
        .mockResolvedValueOnce(false)
    );

    const creating = request(
      '/api/session',
      legacyBearer,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: id }),
      },
      deletionEnvFor(publicName)
    );
    await Promise.race([
      entered.promise,
      creating.then(() => {
        throw new Error('request did not reach final probe');
      }),
    ]);
    const adopting = request(
      '/internal/cloud-agent/v1/session',
      legacyBearer,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': internalSecret,
          [cloudAgentSessionScopeHeaders.protocolVersion]: '1',
          [cloudAgentSessionScopeHeaders.cloudAgentSessionId]: scopeId,
          [cloudAgentSessionScopeHeaders.rootKiloSessionId]: memberRoot,
          [cloudAgentSessionScopeHeaders.trustedLineage]: '1',
        },
        body: JSON.stringify({ sessionId: id, parentSessionId: memberRoot }),
      },
      deletionEnvFor(agentName)
    );

    try {
      expect(await publicIdOf(id)).toBeUndefined();
      expect(await waitsForDelete(agentName, publicName, adopting)).toBe(true);
    } finally {
      release.resolve();
      await Promise.all([creating, adopting]);
    }
    expect((await creating).status).toBe(500);
    expect((await adopting).status).toBe(200);
    const [row] = await client.db
      .select()
      .from(cli_sessions_v2)
      .where(and(eq(cli_sessions_v2.session_id, id), eq(cli_sessions_v2.kilo_user_id, userId)));
    expect(row).toMatchObject({
      parent_session_id: memberRoot,
      cloud_agent_session_scope_id: scopeId,
    });
  });

  it('does not let a stalled retirement fence hold another session create for the same user', async () => {
    const blocked = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const other = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const writeBearer = await mutationBearer('session-ingest:sessions.write');
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = client.db.transaction(async tx => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended(jsonb_build_array('session-retirement', ${userId}::text, ${blocked}::text)::text, 0::bigint)
        )
      `);
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const create = (sessionId: string, env = makeEnv()) =>
      request(
        '/api/session',
        writeBearer,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        },
        env
      );
    try {
      const slow = create(blocked);
      expect((await create(other, envWithLockTimeout(300))).status).toBe(200);
      release.resolve();
      expect((await slow).status).toBe(200);
    } finally {
      release.resolve();
      await holder;
    }
    await client.db
      .delete(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, userId),
          inArray(cli_sessions_v2.session_id, [blocked, other])
        )
      );
  });

  it('does not serialize sibling retirement fences under one parent', async () => {
    const parent = await seedSession();
    const first = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const second = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const holderName = `hold-sibling-${parent}`;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = client.db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('application_name', ${holderName}, true)`);
      await sessionRetirementForCreation(tx, {
        kiloUserId: userId,
        sessionId: first,
        parentSessionId: parent,
      });
      held.resolve();
      await release.promise;
    });
    void holder.catch(held.reject);
    await held.promise;
    try {
      await expect(
        client.db.transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
          await sessionRetirementForCreation(tx, {
            kiloUserId: userId,
            sessionId: second,
            parentSessionId: parent,
          });
        })
      ).resolves.toBeUndefined();
    } finally {
      release.resolve();
      await holder;
    }
  });

  it('keeps the retirement fence exclusive against a sibling writer', async () => {
    const parent = await seedSession();
    const child = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const holderName = `hold-exclusive-${parent}`;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = client.db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('application_name', ${holderName}, true)`);
      await lockSessionRetirement(tx, userId, [parent]);
      held.resolve();
      await release.promise;
    });
    void holder.catch(held.reject);
    await held.promise;
    try {
      const error = await client.db
        .transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
          await sessionRetirementForCreation(tx, {
            kiloUserId: userId,
            sessionId: child,
            parentSessionId: parent,
          });
        })
        .then(
          () => null,
          (failure: unknown) => failure
        );
      expect(sqlStateOf(error)).toBe('55P03');
    } finally {
      release.resolve();
      await holder;
    }
  });

  it('keeps an adoption from deadlocking with a projection on the same child', async () => {
    const child = await seedSession(null, { parent_session_id: null });
    const scopeId = `agent-${child}`;
    const root = await seedSession(null, { cloud_agent_session_id: scopeId });
    const projectionName = `projection-${child}`;
    const adoptionName = `adoption-${child}`;
    const projectionPid = Promise.withResolvers<number>();
    // A failed test can stop at childLocked before it awaits this promise.
    void projectionPid.promise.catch(() => undefined);
    const childLocked = Promise.withResolvers<void>();
    const updateNow = Promise.withResolvers<void>();
    const projection = client.db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
      if (!rows[0]) throw new Error('Missing projection backend PID');
      projectionPid.resolve(rows[0].pid);
      await tx.execute(sql`SELECT set_config('application_name', ${projectionName}, true)`);
      await sessionRetirementForCreation(tx, {
        kiloUserId: userId,
        sessionId: child,
        parentSessionId: root,
      });
      await tx
        .select({ id: cli_sessions_v2.session_id })
        .from(cli_sessions_v2)
        .where(and(eq(cli_sessions_v2.session_id, child), eq(cli_sessions_v2.kilo_user_id, userId)))
        .for('update');
      childLocked.resolve();
      await updateNow.promise;
      await tx
        .update(cli_sessions_v2)
        .set({ parent_session_id: root })
        .where(
          and(eq(cli_sessions_v2.session_id, child), eq(cli_sessions_v2.kilo_user_id, userId))
        );
    });
    void projection.catch(error => {
      projectionPid.reject(error);
      childLocked.reject(error);
    });
    await childLocked.promise;

    const adoption = request(
      '/internal/cloud-agent/v1/session',
      legacyBearer,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': internalSecret,
          [cloudAgentSessionScopeHeaders.protocolVersion]: '1',
          [cloudAgentSessionScopeHeaders.cloudAgentSessionId]: scopeId,
          [cloudAgentSessionScopeHeaders.rootKiloSessionId]: root,
          [cloudAgentSessionScopeHeaders.trustedLineage]: '1',
        },
        body: JSON.stringify({ sessionId: child, parentSessionId: root }),
      },
      deletionEnvFor(adoptionName)
    );

    try {
      expect(await waitsForApplicationBlockedBy(adoptionName, await projectionPid.promise)).toBe(
        true
      );
      updateNow.resolve();
      expect((await adoption).status).toBe(200);
      await projection;

      const [adopted] = await client.db
        .select({
          parent: cli_sessions_v2.parent_session_id,
          scope: cli_sessions_v2.cloud_agent_session_scope_id,
        })
        .from(cli_sessions_v2)
        .where(
          and(eq(cli_sessions_v2.session_id, child), eq(cli_sessions_v2.kilo_user_id, userId))
        );
      expect(adopted).toEqual({ parent: root, scope: scopeId });
    } finally {
      updateNow.resolve();
      await Promise.allSettled([adoption, projection]);
      await client.db
        .delete(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, userId),
            inArray(cli_sessions_v2.session_id, [child, root])
          )
        );
    }
  }, 15_000);

  it('resumes a partially erased delete instead of answering 404', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    const env = makeEnv();
    ingestState.failClearFor.add(root);

    const first = await request(`/api/session/${root}`, deleteBearer, deletion, env);
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ success: true, cleanup: 'pending' });
    expect(await publicIdOf(root)).toBeUndefined();
    expect(await publicIdOf(child)).toBeUndefined();

    const retry = await request(`/api/session/${root}`, deleteBearer, deletion, env);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ success: true });
    expect(clear.mock.calls.filter(([, id]) => id === child)).toHaveLength(1);
    expect(clear.mock.calls.filter(([, id]) => id === root)).toHaveLength(2);
  });

  it('resumes the same scoped worklist for legacy retries, but keeps account erasure leaf-only', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    const env = makeEnv();
    ingestState.failClearFor.add(child);

    const first = await request(`/api/session/${root}`, deleteBearer, deletion, env);
    expect(first.status).toBe(202);
    expect(await publicIdOf(root)).toBeUndefined();
    expect(await publicIdOf(child)).toBeUndefined();

    const { token: erasureBearer } = await signKiloToken({
      userId,
      secret: legacySecret,
      expiresInSeconds: 600,
      audience: SESSION_INGEST_USER_DELETION_AUDIENCE,
    });
    const erase = await request(`/api/session/${root}`, erasureBearer, deletion, env);
    expect(erase.status).toBe(404);
    expect(await erase.json()).toMatchObject({ cleanup: 'done' });
    expect(await isRetired(userId, child)).toBe(false);

    ingestState.failClearFor.add(child);
    const stillPending = await request(`/api/session/${root}`, legacyBearer, deletion, env);
    expect(stillPending.status).toBe(202);
    expect(await stillPending.json()).toEqual({ success: true, cleanup: 'pending' });
    const retry = await request(`/api/session/${root}`, legacyBearer, deletion, env);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ success: true });
    expect(await isRetired(userId, child)).toBe(true);
  });

  it('fences recreation and reads while the post-commit erase is stalled', async () => {
    const id = await seedSession();
    const env = makeEnv();
    const started = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<void>();
    ingestState.beforeErase.set(id, async () => {
      started.resolve();
      await stalled.promise;
    });

    const pendingDelete = request(`/api/session/${id}`, deleteBearer, deletion, env);
    await started.promise;
    expect(await publicIdOf(id)).toBeUndefined();

    const writeBearer = await mutationBearer('session-ingest:sessions.write');
    const recreation = await request(
      '/api/session',
      writeBearer,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: id }),
      },
      env
    );
    expect(recreation.status).toBe(409);
    expect((await request(`/api/session/${id}/export`, readBearer, {}, env)).status).toBe(404);
    expect(await publicIdOf(id)).toBeUndefined();

    stalled.resolve();
    const response = await pendingDelete;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  });
});

it('serves the signed mobile bearer only on the authorized personal diff route', async () => {
  const id = await seedSession();
  const path = `/api/session/${id}`;
  const claims = {
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.diff',
    client_id: 'kilo-mobile',
    sub: userId,
  };
  const signed = await fixture.mint(claims);
  const diff = {
    kind: 'value',
    files: [{ file: 'change.ts', additions: 1, deletions: 0, patch: '@@' }],
  };
  readDiff.mockResolvedValue(diff);
  readPersonalDiff.mockResolvedValue(diff);

  const admitted = await request(`${path}/diff`, signed);
  expect(admitted.status).toBe(200);
  expect(await admitted.json()).toEqual({ success: true, kiloSessionId: id, diff });
  expect(readPersonalDiff).toHaveBeenCalledOnce();
  readPersonalDiff.mockClear();

  expect((await request(`${path}/export`, signed)).status).toBe(403);
  expect((await request(`${path}/messages`, signed)).status).toBe(403);
  expect((await request(`${path}/diff`, signed, { method: 'HEAD' })).status).toBe(401);
  const orgBound = await fixture.mint({ ...claims, org: orgId });
  const foreignClient = await fixture.mint({ ...claims, client_id: 'kilo-web' });
  expect((await request(`${path}/diff`, foreignClient)).status).toBe(403);
  expect((await request(`${path}/diff`, orgBound)).status).toBe(403);
  const wrongSubject = await fixture.mint({ ...claims, sub: 'fixture-other-user' });
  expect((await request(`${path}/diff`, wrongSubject)).status).toBe(401);
  const [header, , signature] = readBearer.split('.');
  const otherScope = base64url.encode(
    JSON.stringify({ ...decodeJwt(readBearer), scope: claims.scope })
  );
  expect((await request(`${path}/diff`, `${header}.${otherScope}.${signature}`)).status).toBe(401);
  expect(readPersonalDiff).not.toHaveBeenCalled();
  expect(readDiff).not.toHaveBeenCalled();

  const oldReader = await request(`${path}/diff`, readBearer);
  expect(oldReader.status).toBe(200);
  expect(await oldReader.json()).toEqual({ success: true, kiloSessionId: id, diff });
  expect(readDiff).toHaveBeenCalledOnce();
  readDiff.mockClear();
  expect((await request(`${path}/export`, legacyBearer)).status).toBe(200);
  expect(cache.get(id)?.organizationId).toBe(null);
  await reclassify(id);
  expect((await request(`${path}/diff`, signed)).status).toBe(404);
  expect(readPersonalDiff).not.toHaveBeenCalled();
  expect(readDiff).not.toHaveBeenCalled();
  expect((await request(`${path}/diff`, readBearer)).status).toBe(404);
  expect((await request(`${path}/diff`, legacyBearer)).status).toBe(200);
});

it('preserves the retryable diff result for an admitted personal reader', async () => {
  const id = await seedSession();
  const signed = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.diff',
    client_id: 'kilo-mobile',
    sub: userId,
  });
  const diff = { kind: 'retryable_failure' };
  readPersonalDiff.mockResolvedValue(diff);
  const result = await request(`/api/session/${id}/diff`, signed);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ success: true, kiloSessionId: id, diff });
});

it.each([
  { cloud_agent_session_scope_id: 'hosted-parent' },
  { cloud_agent_worktree_id: 'hosted-worktree' },
])('refuses a personal hosted child without a root Cloud Agent ID (%j)', async linkage => {
  const id = await seedSession();
  await client.db.update(cli_sessions_v2).set(linkage).where(eq(cli_sessions_v2.session_id, id));
  const bearer = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.diff',
    client_id: 'kilo-mobile',
    sub: userId,
  });
  readPersonalDiff.mockResolvedValue({ kind: 'value', files: [] });
  expect((await request(`/api/session/${id}/diff`, bearer)).status).toBe(404);
  expect(readPersonalDiff).not.toHaveBeenCalled();
});

it('refuses HEAD with a mobile diff bearer before reading the diff', async () => {
  const id = await seedSession();
  const signed = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.diff',
    client_id: 'kilo-mobile',
    sub: userId,
  });
  readDiff.mockResolvedValue({ kind: 'value', files: [] });
  expect((await request(`/api/session/${id}/diff`, signed, { method: 'HEAD' })).status).toBe(401);
  expect(readDiff).not.toHaveBeenCalled();
  expect(readPersonalDiff).not.toHaveBeenCalled();
});

it('discards a personal diff when authoritative ownership changes during the DO read', async () => {
  const id = await seedSession();
  const signed = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:sessions.diff',
    client_id: 'kilo-mobile',
    sub: userId,
  });
  readPersonalDiff.mockImplementationOnce(async () => {
    await reclassify(id);
    return { kind: 'value', files: [] };
  });
  expect((await request(`/api/session/${id}/diff`, signed)).status).toBe(404);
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

  it('relay-lineage validates ordered ancestry and refreshes stale witnesses after re-parenting', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    const grandchild = await seedSession(null, { parent_session_id: child });
    const newRoot = await seedSession();
    const initial = (
      await readPersonalRelayLineageWithWitnesses(client.db, userId, [grandchild])
    ).get(grandchild);
    expect(initial?.witness).toEqual([
      { id: grandchild, parent: child },
      { id: child, parent: root },
      { id: root, parent: null },
    ]);

    let delivered = 0;
    await sendWithSessionRetirementFence(
      client.db,
      userId,
      [grandchild, root],
      retired => {
        expect(retired.has(grandchild)).toBe(false);
        delivered += 1;
      },
      { personalLineageWitnesses: [{ sessionId: grandchild, witness: initial!.witness }] }
    );
    expect(delivered).toBe(1);

    await client.db
      .update(cli_sessions_v2)
      .set({ parent_session_id: newRoot })
      .where(eq(cli_sessions_v2.session_id, child));
    let stale: ReadonlySet<string> | undefined;
    let staleDelivered = 0;
    await sendWithSessionRetirementFence(
      client.db,
      userId,
      [grandchild, root],
      () => {
        staleDelivered += 1;
      },
      {
        personalLineageWitnesses: [{ sessionId: grandchild, witness: initial!.witness }],
        onStalePersonalLineage: ids => {
          stale = ids;
        },
      }
    );
    expect(staleDelivered).toBe(0);
    expect(stale).toEqual(new Set([grandchild]));

    const refreshed = (
      await readPersonalRelayLineageWithWitnesses(client.db, userId, [grandchild])
    ).get(grandchild);
    expect(refreshed?.root).toBe(newRoot);
    expect(refreshed?.witness).toEqual([
      { id: grandchild, parent: child },
      { id: child, parent: newRoot },
      { id: newRoot, parent: null },
    ]);
    await sendWithSessionRetirementFence(
      client.db,
      userId,
      [grandchild, newRoot],
      () => {
        delivered += 1;
      },
      { personalLineageWitnesses: [{ sessionId: grandchild, witness: refreshed!.witness }] }
    );
    expect(delivered).toBe(2);

    await reclassify(child);
    expect(await readPersonalRelayLineageWithWitnesses(client.db, userId, [grandchild])).toEqual(
      new Map()
    );

    await client.db.insert(cli_session_retirements).values({
      kilo_user_id: userId,
      session_id: root,
      erase_root_session_id: root,
    });
    let retiredSend = false;
    await sendWithSessionRetirementFence(client.db, userId, [grandchild, root], retired => {
      if (!retired.has(root)) retiredSend = true;
    });
    expect(retiredSend).toBe(false);
    await client.db
      .delete(cli_session_retirements)
      .where(eq(cli_session_retirements.session_id, root));
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, grandchild));
    expect(await readPersonalRelayLineageWithWitnesses(client.db, userId, [grandchild])).toEqual(
      new Map()
    );
  });

  it('relay-lineage holds validated ancestor rows locked through delivery', async () => {
    const root = await seedSession();
    const child = await seedSession(null, { parent_session_id: root });
    const grandchild = await seedSession(null, { parent_session_id: child });
    const lineage = (
      await readPersonalRelayLineageWithWitnesses(client.db, userId, [grandchild])
    ).get(grandchild)!;
    const relayTag = `relay-lineage-${grandchild}`;
    const mutationTag = `relay-mutation-${grandchild}`;
    const relayDb = getWorkerDb(taggedConnection(relayTag));
    const mutationDb = getWorkerDb(taggedConnection(mutationTag));
    const order: string[] = [];
    let mutation: Promise<unknown> | undefined;
    let witnessQueryPaused = true;
    const gated = {
      transaction<T>(run: (tx: SessionDeleteTransaction) => Promise<T>) {
        return relayDb.transaction(tx =>
          run(
            new Proxy(tx, {
              get(target, key, receiver) {
                if (key !== 'execute') return Reflect.get(target, key, receiver);
                return async (query: SQL) => {
                  const result = await target.execute(query);
                  if (
                    witnessQueryPaused &&
                    query.queryChunks.includes(cli_sessions_v2) &&
                    !query.queryChunks.includes(cli_session_retirements)
                  ) {
                    witnessQueryPaused = false;
                    mutation = mutationDb
                      .update(cli_sessions_v2)
                      .set({ parent_session_id: null })
                      .where(
                        and(
                          eq(cli_sessions_v2.session_id, child),
                          eq(cli_sessions_v2.kilo_user_id, userId)
                        )
                      )
                      .then(() => {
                        order.push('mutated');
                      });
                    expect(await waitsForDelete(mutationTag, relayTag, mutation)).toBe(true);
                    order.push('validated');
                  }
                  return result;
                };
              },
            })
          )
        );
      },
    };
    await sendWithSessionRetirementFence(
      gated as never,
      userId,
      [grandchild, root],
      () => {
        order.push('send');
      },
      { personalLineageWitnesses: [{ sessionId: grandchild, witness: lineage.witness }] }
    );
    await mutation;
    expect(order).toEqual(['validated', 'send', 'mutated']);
    const [row] = await client.db
      .select({ parent: cli_sessions_v2.parent_session_id })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, child));
    expect(row?.parent).toBeNull();
  });

  it('accepts an owned personal diff upload under the scoped write credential', async () => {
    const id = await seedSession();
    const response = await upload(id, writeBearer);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(ingestScoped).toHaveBeenCalledWith(
      [diffItem],
      userId,
      id,
      0,
      expect.any(Number),
      null,
      undefined,
      true
    );
  });

  it('refuses a read bearer, a revoked grant and a different owner before ingest', async () => {
    const own = await seedSession();
    const peer = await seedSession(null, { kilo_user_id: otherUserId });
    const revoked = await mintWriteBearer({ sid: FIXTURE_REVOKED_SESSION });

    expect((await upload(own, readBearer)).status).toBe(403);
    expect((await upload(own, revoked)).status).toBe(401);
    expect((await upload(peer, writeBearer)).status).toBe(404);
    expect(ingestScoped).not.toHaveBeenCalled();
  });

  it('requires the verified tenant to match even when the owner has access to both organizations', async () => {
    const personal = await seedSession();
    const sameOrg = await seedSession(null, { organization_id: orgId });
    const otherOrg = await seedSession(null, { organization_id: otherOrgId });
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
      orgId,
      undefined,
      undefined
    );
  });

  it('refuses a matching organization bearer after the owner loses membership', async () => {
    const id = await seedSession(null, { organization_id: otherOrgId });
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
    const otherTenantParent = await seedSession(null, { organization_id: orgId });
    const session = { type: 'session', data: { title: 'Fixture', parentID: otherTenantParent } };
    const items = [metadata, session, diffItem];

    const scoped = await upload(id, writeBearer, items);
    const legacyOff = await upload(id, legacyBearer, items);
    const legacyDual = await upload(id, legacyBearer, items);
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
      null,
      undefined,
      true
    );
    expect(ingest.mock.calls).toEqual([
      [items, userId, id, 0, expect.any(Number)],
      [items, userId, id, 0, expect.any(Number)],
    ]);
  });

  it('keeps the legacy oversized bearer refusal when scoped uploads are enabled', async () => {
    const id = await seedSession();
    const oversizedLegacyBearer = `not-a-jwt.${'a'.repeat(MAX_AUTHORIZATION_LENGTH)}.invalid`;
    const response = await upload(id, oversizedLegacyBearer);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ success: false, error: 'Invalid or expired token' });
    expect(ingest).not.toHaveBeenCalled();
    expect(ingestScoped).not.toHaveBeenCalled();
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
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: testSts({ INTERNAL_API_SECRET: internalRead }),
    });
    const calls = { ...fixture.calls };
    const webUpgrade = { headers: { Upgrade: 'websocket' } };
    const ticketPrefix = await signConnectionTicket(
      legacySecret,
      'a'.repeat(64),
      Date.now() + 60_000
    );
    const ticketPath = `/api/user/web?ticket=${ticketPrefix}.${crypto.randomUUID()}`;
    consumeTicket.mockResolvedValue({ userId });
    expect((await request(ticketPath, readBearer, webUpgrade, env)).status).toBe(401);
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
    expect((await request(ticketPath, readBearer, webUpgrade, makeEnv())).status).toBe(401);
    expect(consumeTicket).not.toHaveBeenCalled();
  });

  it('refuses the web ticket when a legacy header hides a UTS query token', async () => {
    const prefix = await signConnectionTicket(legacySecret, 'a'.repeat(64), Date.now() + 60_000);
    const path = `/api/user/web?ticket=${prefix}.${crypto.randomUUID()}`;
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

  it('admits a legacy device bearer only while its device session row is live', async () => {
    const id = await seedSession();
    const path = `/api/session/${id}/export`;
    const [deviceSession] = await client.db
      .insert(device_sessions)
      .values({ kilo_user_id: userId })
      .returning({ id: device_sessions.id });
    if (!deviceSession) throw new Error('Missing fixture device session');
    const { token: deviceBearer } = await signKiloToken({
      userId,
      pepper: 'r9a-pepper',
      secret: legacySecret,
      expiresInSeconds: 600,
      env: 'development',
      extra: { deviceSessionId: deviceSession.id },
    });

    expect((await request(path, deviceBearer)).status).toBe(200);

    await client.db
      .update(device_sessions)
      .set({ revoked_at: sql`NOW()` })
      .where(eq(device_sessions.id, deviceSession.id));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await request(path, deviceBearer)).status).toBe(401);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_revoked',
          receiver: 'session-ingest',
          stage: 'legacy_auth',
        })
      );
    } finally {
      warn.mockRestore();
    }
    // The account bearer without a device claim is unaffected by the revocation.
    expect((await request(path, legacyBearer)).status).toBe(200);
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
    const report = (id: string, bearer: string | null, method = 'POST') =>
      request(
        `/api/session/${id}/title`,
        bearer,
        { method, body: JSON.stringify({ title: 'Renamed', generated: false }) },
        makeEnv()
      );

    it('titles only the caller personal row with the write scope', async () => {
      const own = await seedSession();
      const peer = await seedSession(null, { kilo_user_id: otherUserId });
      const orgRow = await seedSession(null, { kilo_user_id: userId, organization_id: orgId });
      const orgBearer = await mintWriteBearer({ org: orgId });
      const revoked = await mintWriteBearer({ sid: FIXTURE_REVOKED_SESSION });

      expect((await report(own, readBearer)).status).toBe(403);
      expect((await report(own, shareBearer)).status).toBe(403);
      expect((await report(own, revoked)).status).toBe(401);
      expect((await report(own, null)).status).toBe(401);
      expect((await report(own, orgBearer)).status).toBe(403);
      expect((await report(peer, writeBearer)).status).toBe(404);
      expect((await report(orgRow, writeBearer)).status).toBe(404);
      expect((await report(own, writeBearer, 'PUT')).status).toBe(401);
      expect(await titleOf(own)).toBeNull();
      expect(await titleOf(peer)).toBeNull();
      expect(await titleOf(orgRow)).toBeNull();

      const applied = await report(own, writeBearer);
      expect(applied.status).toBe(200);
      expect(await titleOf(own)).toBe('Renamed');
    });

    it('keeps the legacy title report for organization rows', async () => {
      const orgRow = await seedSession(null, { kilo_user_id: userId, organization_id: orgId });
      expect((await report(orgRow, legacyBearer)).status).toBe(200);
      expect(await titleOf(orgRow)).toBe('Renamed');
    });

    it('admits the CLI share bearer for the caller personal row only', async () => {
      const own = await seedSession();
      const orgRow = await seedSession(null, { kilo_user_id: userId, organization_id: orgId });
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
