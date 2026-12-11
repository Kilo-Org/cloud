import { randomUUID } from 'node:crypto';

import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';

import { authorize, exchange, verifyGrant, type AuthEnv } from '../../src/auth';
import { readLocalSessionSyncPolicy } from '../../src/local-session-sync-policy';
import { exchangeResponseSchema } from '../../src/protocol';
import { stsBinding } from '../sts-fixture';

const NEXTAUTH_SECRET = 'policy-postgres-nextauth-secret-0123456789';
const GRANT_SECRET = 'policy-postgres-grant-secret-0123456789abcdef';
const READER = 'session_sync_policy_test_reader';
const READER_PASSWORD = 'synthetic-policy-reader';

let admin: DrizzleClient;
let env: AuthEnv;
let readerUrl: string;
const users: string[] = [];
const orgs: string[] = [];
const uts = createUtsFixture();

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a migrated local test database');
  const url = new URL(connectionString);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('The policy tests require a local PostgreSQL database');
  }
  admin = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  // The account, membership and SSO columns the Worker already reads, plus the one new grant on the
  // policy projection. The role never gets organizations.settings.
  await admin.db.execute(
    sql.raw(`DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${READER}') THEN
      CREATE ROLE ${READER} LOGIN PASSWORD '${READER_PASSWORD}';
    END IF;
  END $$`)
  );
  for (const statement of [
    `GRANT SELECT (id, api_token_pepper, blocked_at, blocked_reason) ON kilocode_users TO ${READER}`,
    `GRANT SELECT (id, kilo_user_id, organization_id) ON organization_memberships TO ${READER}`,
    `GRANT SELECT (id, deleted_at, parent_organization_id, external_org_id) ON organizations TO ${READER}`,
    `GRANT SELECT (organization_id, domain) ON organization_sso_domains TO ${READER}`,
    `GRANT SELECT ON organization_local_session_sync_policy TO ${READER}`,
  ]) {
    await admin.db.execute(sql.raw(statement));
  }
  url.username = READER;
  url.password = READER_PASSWORD;
  readerUrl = url.toString();
  env = {
    STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: GRANT_SECRET }),
    HYPERDRIVE: { connectionString: readerUrl } as Hyperdrive,
    ENVIRONMENT: 'development',
    UTS_FEED: (await uts).feed,
  };
});

afterAll(async () => {
  if (!admin) return;
  if (users.length) {
    await admin.db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.kilo_user_id, users));
    await admin.db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  }
  if (orgs.length) await admin.db.delete(organizations).where(inArray(organizations.id, orgs));
  await admin.pool.end();
});

async function account() {
  const id = `oauth/session-sync-policy-${randomUUID()}`;
  const pepper = randomUUID();
  users.push(id);
  await admin.db.insert(kilocode_users).values({
    id,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Session sync policy fixture',
    google_user_image_url: '',
    stripe_customer_id: `cus_${randomUUID()}`,
    api_token_pepper: pepper,
  });
  return { id, pepper };
}

async function organization(member: string, settings: Record<string, unknown> = {}) {
  const id = randomUUID();
  orgs.push(id);
  await admin.db
    .insert(organizations)
    .values({ id, name: 'Session sync policy fixture', settings });
  await admin.db
    .insert(organization_memberships)
    .values({ organization_id: id, kilo_user_id: member, role: 'member' });
  return id;
}

async function setPolicy(id: string, settings: Record<string, unknown>) {
  await admin.db.update(organizations).set({ settings }).where(eq(organizations.id, id));
}

async function legacyCredential(user: { id: string; pepper: string }) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: 3,
    kiloUserId: user.id,
    apiTokenPepper: user.pepper,
    env: 'development',
    deviceAuthRequestCode: 'SYNTH-0001',
    iat: now,
    exp: now + 157_680_000,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(NEXTAUTH_SECRET));
}

async function exchangedGrant(
  user: { id: string; pepper: string },
  organizationID?: string,
  authEnv: AuthEnv = env
) {
  const response = await exchange(
    new Request('https://session-sync.test/v1/auth/exchange', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await legacyCredential(user)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        organizationID === undefined ? { version: 1 } : { version: 1, organizationID }
      ),
    }),
    authEnv
  );
  if (response.status !== 200) {
    const body: { error?: { code?: string } } = await response.json();
    return { ok: false as const, status: response.status, code: body.error?.code };
  }
  return {
    ok: true as const,
    token: exchangeResponseSchema.parse(await response.json()).token,
  };
}

async function directToken(userID: string, org?: string) {
  const { mint } = await uts;
  return mint({ aud: 'session-sync', scope: 'session-sync:grants.exchange', sub: userID, org });
}

async function authorizeRoute(token: string, localWrite: boolean, authEnv: AuthEnv = env) {
  const result = await authorize(
    new Request('https://session-sync.test/v1/sessions/ses_synthetic/batches', {
      method: localWrite ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}` },
    }),
    authEnv,
    undefined,
    undefined,
    localWrite
  );
  if (!(result instanceof Response)) return { status: 200, code: undefined };
  const body: { error?: { code?: string } } = await result.json();
  return { status: result.status, code: body.error?.code };
}

describe('local session sync policy against the account database', () => {
  it('projects only the effective policy to the restricted reader', async () => {
    const user = await account();
    const absent = await organization(user.id, { data_collection: 'deny' });
    const deny = await organization(user.id, { localSessionSync: 'deny' });
    const invalid = await organization(user.id, { localSessionSync: 'off' });
    const deleted = await organization(user.id, { localSessionSync: 'allow' });
    await admin.db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted));

    await expect(readLocalSessionSyncPolicy(env, absent)).resolves.toBe('allow');
    await expect(readLocalSessionSyncPolicy(env, deny)).resolves.toBe('deny');
    await expect(readLocalSessionSyncPolicy(env, invalid)).resolves.toBeNull();
    await expect(readLocalSessionSyncPolicy(env, deleted)).resolves.toBeUndefined();

    const reader = createDrizzleClient({
      connectionString: readerUrl,
      poolConfig: { max: 1 },
      ssl: false,
    });
    try {
      await expect(
        reader.db.execute(sql`SELECT settings FROM organizations LIMIT 1`)
      ).rejects.toThrow();
    } finally {
      await reader.pool.end();
    }
  });

  it('stamps the policy into the exchanged grant and enforces writes without touching Postgres', async () => {
    const user = await account();
    const a = await organization(user.id);
    const b = await organization(user.id);
    const noDbEnv = {
      ...env,
      HYPERDRIVE: { connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none' } as Hyperdrive,
    };

    const allowedA = await exchangedGrant(user, a);
    const allowedB = await exchangedGrant(user, b);
    const personal = await exchangedGrant(user);
    if (!allowedA.ok || !allowedB.ok || !personal.ok) throw new Error('Expected exchange success');
    expect((await verifyGrant(allowedA.token, noDbEnv))?.localSessionSync).toBe('allow');
    expect((await verifyGrant(personal.token, noDbEnv))?.localSessionSync).toBeUndefined();

    // Writes succeed with an unreachable DB, proving grant verification makes zero SQL queries.
    expect(await authorizeRoute(allowedA.token, true, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });

    await setPolicy(a, { localSessionSync: 'deny' });
    const deniedA = await exchangedGrant(user, a);
    if (!deniedA.ok) throw new Error('Exchange must keep succeeding when sync is denied');
    expect((await verifyGrant(deniedA.token, noDbEnv))?.localSessionSync).toBe('deny');
    expect(await authorizeRoute(deniedA.token, true, noDbEnv)).toEqual({
      status: 403,
      code: 'organization_session_sync_disabled',
    });
    expect(await authorizeRoute(deniedA.token, false, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });
    expect(await authorizeRoute(allowedB.token, true, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });
    expect(await authorizeRoute(personal.token, true, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });

    await setPolicy(a, { localSessionSync: 'off' });
    const invalidA = await exchangedGrant(user, a);
    if (!invalidA.ok) throw new Error('Exchange must still issue a read-usable grant');
    expect((await verifyGrant(invalidA.token, noDbEnv))?.localSessionSync).toBe('unavailable');
    expect(await authorizeRoute(invalidA.token, true, noDbEnv)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });
    expect(await authorizeRoute(invalidA.token, false, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });

    await setPolicy(a, { localSessionSync: 'allow' });
    const reenabledA = await exchangedGrant(user, a);
    if (!reenabledA.ok) throw new Error('Expected exchange success after re-enabling');
    expect(await authorizeRoute(reenabledA.token, true, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });

    // Unreachable DB fails exchange with retryable 503.
    expect(await exchangedGrant(user, a, noDbEnv)).toEqual({
      ok: false,
      status: 503,
      code: 'auth_unavailable',
    });
  });

  it('enforces live policy changes on direct UTS writes in the existing account query', async () => {
    const user = await account();
    const a = await organization(user.id);
    const b = await organization(user.id);
    const tokenA = await directToken(user.id, a);
    const tokenB = await directToken(user.id, b);
    const personal = await directToken(user.id);
    expect(await authorizeRoute(tokenA, true)).toEqual({ status: 200, code: undefined });

    await setPolicy(a, { localSessionSync: 'deny' });
    expect(await authorizeRoute(tokenA, true)).toEqual({
      status: 403,
      code: 'organization_session_sync_disabled',
    });
    expect(await authorizeRoute(tokenA, false)).toEqual({ status: 200, code: undefined });
    expect(await authorizeRoute(tokenB, true)).toEqual({ status: 200, code: undefined });
    expect(await authorizeRoute(personal, true)).toEqual({ status: 200, code: undefined });

    await setPolicy(a, { localSessionSync: 'off' });
    expect(await authorizeRoute(tokenA, true)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });

    await setPolicy(a, { localSessionSync: 'allow' });
    expect(await authorizeRoute(tokenA, true)).toEqual({ status: 200, code: undefined });

    const unreachable = {
      ...env,
      HYPERDRIVE: { connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none' } as Hyperdrive,
    };
    expect(await authorizeRoute(tokenA, true, unreachable)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });
  });
});
