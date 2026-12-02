import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { cli_sessions_v2, kilocode_users, organizations } from '@kilocode/db/schema';
import { clearSecretCacheForTest, signKiloToken } from '@kilocode/worker-utils';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import { eq, sql } from 'drizzle-orm';
import { base64url, decodeJwt } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { app } from '../../src/app';
import { getSessionAccessCacheDO } from '../../src/dos/SessionAccessCacheDO';
import type { Env } from '../../src/env';
import { applyMetadataChanges } from '../../src/ingest/metadata';
import { lockScopedUploadAccess } from '../../src/ingest/scoped-upload';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

const {
  cache,
  getAccess,
  putValidated,
  consumeTicket,
  readDiff,
  readPersonalDiff,
  ingest,
  ingestScoped,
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
    readDiff: vi.fn(),
    readPersonalDiff: vi.fn(),
    ingest: vi.fn(() => ({ accepted: true, changes: [] })),
    ingestScoped: vi.fn(() => ({ accepted: true, changes: [] })),
  };
});

vi.mock('../../src/dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => ({ getAccess, putValidated })),
}));

vi.mock('../../src/dos/SessionIngestDO', () => ({
  getSessionIngestDO: () => {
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
    };
  },
}));

vi.mock('../../src/dos/UserConnectionDO', () => ({
  getUserConnectionDO: () => ({ fetch: () => new Response(null, { status: 204 }) }),
}));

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
let legacyBearer: string;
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
  ({ token: legacyBearer } = await signKiloToken({
    userId,
    pepper: 'r9a-pepper',
    secret: legacySecret,
    expiresInSeconds: 600,
    env: 'development',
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
});

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    HYPERDRIVE: { connectionString },
    NEXTAUTH_SECRET_PROD: { get: async () => legacySecret },
    INTERNAL_API_SECRET_PROD: { get: async () => internalSecret },
    SESSION_SHARE_JWT_SECRET_PROD: { get: async () => shareSecret },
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

function request(path: string, bearer: string | null, init: RequestInit = {}, env = makeEnv()) {
  const headers = new Headers(init.headers);
  if (bearer !== null) headers.set('Authorization', `Bearer ${bearer}`);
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

it('keeps the live publication revision on activity but not across a tenant round trip', async () => {
  const id = await seedSession();
  const lock = () => client.db.transaction(tx => lockScopedUploadAccess(tx, userId, id, null));
  const original = await lock();
  if (!original) throw new Error('fixture could not acquire the personal session');
  await client.db
    .update(cli_sessions_v2)
    .set({ last_activity_at: new Date().toISOString(), total_cost_microdollars: 42 })
    .where(eq(cli_sessions_v2.session_id, id));
  expect(await lock()).toEqual(original);

  await reclassify(id);
  expect(await lock()).toBe(false);
  await client.db
    .update(cli_sessions_v2)
    .set({ organization_id: null })
    .where(eq(cli_sessions_v2.session_id, id));
  const moved = await lock();
  if (!moved) throw new Error('fixture could not reacquire the personal session');
  expect(moved.personalDiffEligible).toBe(true);
  expect(moved.revision).not.toBe(original.revision);
});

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
  const legacyOnly = makeEnv({ USER_BEARER_ACCEPT: 'legacy-only' });
  expect((await request(`${path}/diff`, signed, {}, legacyOnly)).status).toBe(401);
  expect(readDiff).not.toHaveBeenCalled();
  expect(readPersonalDiff).not.toHaveBeenCalled();

  expect((await request(`${path}/export`, legacyBearer)).status).toBe(200);
  expect(cache.get(id)?.organizationId).toBe(null);
  await reclassify(id);
  expect((await request(`${path}/diff`, signed)).status).toBe(404);
  expect(readPersonalDiff).not.toHaveBeenCalled();
  expect(readDiff).not.toHaveBeenCalled();
  expect((await request(`${path}/diff`, readBearer)).status).toBe(404);
  expect((await request(`${path}/diff`, legacyBearer, {}, legacyOnly)).status).toBe(200);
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
        NEXTAUTH_SECRET_PROD: { get: legacyRead },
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
      orgId,
      undefined,
      undefined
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
      INTERNAL_API_SECRET_PROD: { get: internalRead },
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
});
