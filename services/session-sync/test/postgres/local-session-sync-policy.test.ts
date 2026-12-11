import { randomUUID } from 'node:crypto';

import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';

import { authorize, type AuthEnv } from '../../src/auth';
import { readLocalSessionSyncPolicy } from '../../src/local-session-sync-policy';
import type { Principal } from '../../src/protocol';
import { stsBinding } from '../sts-fixture';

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
    STS: stsBinding({ SESSION_SYNC_SECRET: GRANT_SECRET }),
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
  users.push(id);
  await admin.db.insert(kilocode_users).values({
    id,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Session sync policy fixture',
    google_user_image_url: '',
    stripe_customer_id: `cus_${randomUUID()}`,
    api_token_pepper: randomUUID(),
  });
  return id;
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

/** A grant minted before the policy changes, exactly as the exchange signs one. */
async function grant(principal: Principal) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ version: 1, tenant: principal.tenant, env: 'development' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer('session-sync')
    .setAudience('session-sync')
    .setSubject(principal.userID)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(new TextEncoder().encode(GRANT_SECRET));
}

async function directToken(userID: string, org?: string) {
  const { mint } = await uts;
  return mint({ aud: 'session-sync', scope: 'session-sync:grants.exchange', sub: userID, org });
}

async function write(token: string, authEnv: AuthEnv = env) {
  const result = await authorize(
    new Request('https://session-sync.test/v1/sessions/ses_synthetic/batches', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    }),
    authEnv,
    undefined,
    undefined,
    true
  );
  if (!(result instanceof Response)) return { status: 200, code: undefined };
  const body: { error?: { code?: string } } = await result.json();
  return { status: result.status, code: body.error?.code };
}

describe('local session sync policy against the account database', () => {
  it('projects only the effective policy to the restricted reader', async () => {
    const user = await account();
    const absent = await organization(user, { data_collection: 'deny' });
    const deny = await organization(user, { localSessionSync: 'deny' });
    const invalid = await organization(user, { localSessionSync: 'off' });
    const deleted = await organization(user, { localSessionSync: 'allow' });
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

  it.each(['prior grant', 'direct UTS'] as const)(
    'denies the next %s write after an admin disables sync, and admits it once re-enabled',
    async credential => {
      const user = await account();
      const a = await organization(user);
      const b = await organization(user);
      const token = async (tenant: Principal['tenant']) =>
        credential === 'prior grant'
          ? grant({ userID: user, tenant })
          : directToken(user, tenant.type === 'organization' ? tenant.id : undefined);
      const tokenA = await token({ type: 'organization', id: a });
      const tokenB = await token({ type: 'organization', id: b });
      const personal = await token({ type: 'user', id: user });
      expect(await write(tokenA)).toEqual({ status: 200, code: undefined });

      await setPolicy(a, { localSessionSync: 'deny' });
      expect(await write(tokenA)).toEqual({
        status: 403,
        code: 'organization_session_sync_disabled',
      });
      expect(await write(tokenB)).toEqual({ status: 200, code: undefined });
      expect(await write(personal)).toEqual({ status: 200, code: undefined });

      await setPolicy(a, { localSessionSync: 'off' });
      expect(await write(tokenA)).toEqual({
        status: 503,
        code: 'organization_session_sync_policy_unavailable',
      });

      await setPolicy(a, { localSessionSync: 'allow' });
      expect(await write(tokenA)).toEqual({ status: 200, code: undefined });
    }
  );

  it('fails closed with a retryable error when the policy cannot be read', async () => {
    const user = await account();
    const a = await organization(user);
    const tokens = [
      await grant({ userID: user, tenant: { type: 'organization', id: a } }),
      await directToken(user, a),
    ];
    const unreachable = {
      ...env,
      HYPERDRIVE: { connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none' } as Hyperdrive,
    };
    for (const token of tokens) {
      expect(await write(token, unreachable)).toEqual({
        status: 503,
        code: 'organization_session_sync_policy_unavailable',
      });
    }
  });
});
