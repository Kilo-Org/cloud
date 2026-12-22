import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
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
let adminUrl: string;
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
  adminUrl = connectionString;
  admin = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  // The account, membership, service-account and SSO columns the Worker already reads, plus the
  // one new grant on the policy projection. The role never gets organizations.settings.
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
    `GRANT SELECT (kilo_user_id, organization_id, status, deleted_at) ON organization_service_accounts TO ${READER}`,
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
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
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
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.kilo_user_id, users));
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
    const arraySettings = await organization(user.id);
    const stringSettings = await organization(user.id);
    await admin.db.execute(
      sql`UPDATE organizations SET settings = '[]'::jsonb WHERE id = ${arraySettings}`
    );
    await admin.db.execute(
      sql`UPDATE organizations SET settings = '"deny"'::jsonb WHERE id = ${stringSettings}`
    );
    const deleted = await organization(user.id, { localSessionSync: 'allow' });
    await admin.db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted));

    await expect(readLocalSessionSyncPolicy(env, absent)).resolves.toBe('allow');
    await expect(readLocalSessionSyncPolicy(env, deny)).resolves.toBe('deny');
    await expect(readLocalSessionSyncPolicy(env, invalid)).resolves.toBeNull();
    await expect(readLocalSessionSyncPolicy(env, arraySettings)).resolves.toBeNull();
    await expect(readLocalSessionSyncPolicy(env, stringSettings)).resolves.toBeNull();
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

  it('grants SELECT on the policy view (and not organizations.settings) when migration 0474 runs with session_sync_reader present', async () => {
    const migrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../packages/db/src/migrations/0474_organization_local_session_sync_policy.sql'
    );
    const statements = readFileSync(migrationPath, 'utf8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements.length).toBeGreaterThanOrEqual(2);

    const scratchDb = `session_sync_0474_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const existingRole = await admin.db.execute(
      sql`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader'`
    );
    const createdRole = existingRole.rows.length === 0;
    if (createdRole) {
      await admin.db.execute(sql.raw('CREATE ROLE session_sync_reader NOLOGIN'));
    }

    await admin.db.execute(sql.raw(`CREATE DATABASE "${scratchDb}"`));
    const scratchUrl = new URL(adminUrl);
    scratchUrl.pathname = `/${scratchDb}`;
    const scratch = createDrizzleClient({
      connectionString: scratchUrl.toString(),
      poolConfig: { max: 1 },
      ssl: false,
    });
    try {
      const orgId = randomUUID();
      await scratch.db.execute(sql`
        CREATE TABLE public.organizations (
          id uuid PRIMARY KEY,
          settings jsonb NOT NULL DEFAULT '{}'::jsonb,
          deleted_at timestamptz
        )
      `);
      await scratch.db.execute(
        sql`INSERT INTO public.organizations (id, settings) VALUES (${orgId}, '{"localSessionSync":"deny"}'::jsonb)`
      );

      // Run the exact migration statements in a single transaction, as drizzle-kit migrate does.
      await scratch.db.transaction(async tx => {
        for (const statement of statements) {
          await tx.execute(sql.raw(statement));
        }
      });

      const privileges = await scratch.db.execute(sql`
        SELECT
          has_table_privilege('session_sync_reader', 'public.organization_local_session_sync_policy', 'SELECT') AS view_select,
          has_column_privilege('session_sync_reader', 'public.organizations', 'settings', 'SELECT') AS settings_select
      `);
      expect(privileges.rows[0]).toEqual({ view_select: true, settings_select: false });

      await scratch.db.transaction(async tx => {
        await tx.execute(sql.raw('SET LOCAL ROLE session_sync_reader'));
        const rows = await tx.execute(
          sql`SELECT organization_id, policy FROM public.organization_local_session_sync_policy WHERE organization_id = ${orgId}`
        );
        expect(rows.rows).toEqual([{ organization_id: orgId, policy: 'deny' }]);
      });

      await expect(
        scratch.db.transaction(async tx => {
          await tx.execute(sql.raw('SET LOCAL ROLE session_sync_reader'));
          await tx.execute(sql`SELECT settings FROM public.organizations LIMIT 1`);
        })
      ).rejects.toThrow();
    } finally {
      await scratch.pool.end();
      await admin.db.execute(sql.raw(`DROP DATABASE IF EXISTS "${scratchDb}"`));
      if (createdRole) {
        await admin.db.execute(sql.raw('DROP ROLE IF EXISTS session_sync_reader'));
      }
    }
  });

  it('grants SELECT on the service-account status columns (and not other columns) when migration 0551 runs with session_sync_reader present', async () => {
    const migrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../packages/db/src/migrations/0551_grant_session_sync_reader_service_accounts.sql'
    );
    const statements = readFileSync(migrationPath, 'utf8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements.length).toBeGreaterThanOrEqual(1);

    const scratchDb = `session_sync_0551_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const existingRole = await admin.db.execute(
      sql`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader'`
    );
    const createdRole = existingRole.rows.length === 0;
    if (createdRole) {
      await admin.db.execute(sql.raw('CREATE ROLE session_sync_reader NOLOGIN'));
    }

    await admin.db.execute(sql.raw(`CREATE DATABASE "${scratchDb}"`));
    const scratchUrl = new URL(adminUrl);
    scratchUrl.pathname = `/${scratchDb}`;
    const scratch = createDrizzleClient({
      connectionString: scratchUrl.toString(),
      poolConfig: { max: 1 },
      ssl: false,
    });
    try {
      const orgId = randomUUID();
      const kiloUserId = `oauth/session-sync-0551-${randomUUID()}`;
      await scratch.db.execute(sql`
        CREATE TABLE public.organization_service_accounts (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          organization_id uuid NOT NULL,
          kilo_user_id text NOT NULL,
          name text NOT NULL,
          description text,
          status text NOT NULL DEFAULT 'active',
          created_by_user_id text,
          deleted_at timestamptz
        )
      `);
      await scratch.db.execute(sql`
        INSERT INTO public.organization_service_accounts (organization_id, kilo_user_id, name, status)
        VALUES (${orgId}, ${kiloUserId}, 'Suspended bot', 'suspended')
      `);

      await scratch.db.transaction(async tx => {
        for (const statement of statements) {
          await tx.execute(sql.raw(statement));
        }
      });

      const privileges = await scratch.db.execute(sql`
        SELECT
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'kilo_user_id', 'SELECT') AS kilo_user_id_select,
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'organization_id', 'SELECT') AS organization_id_select,
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'status', 'SELECT') AS status_select,
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'deleted_at', 'SELECT') AS deleted_at_select,
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'name', 'SELECT') AS name_select,
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'description', 'SELECT') AS description_select,
          has_column_privilege('session_sync_reader', 'public.organization_service_accounts', 'created_by_user_id', 'SELECT') AS created_by_select
      `);
      expect(privileges.rows[0]).toEqual({
        kilo_user_id_select: true,
        organization_id_select: true,
        status_select: true,
        deleted_at_select: true,
        name_select: false,
        description_select: false,
        created_by_select: false,
      });

      await scratch.db.transaction(async tx => {
        await tx.execute(sql.raw('SET LOCAL ROLE session_sync_reader'));
        const rows = await tx.execute(sql`
          SELECT 1 AS matched
          FROM public.organization_service_accounts
          WHERE kilo_user_id = ${kiloUserId}
            AND organization_id = ${orgId}
            AND (status <> 'active' OR deleted_at IS NOT NULL)
        `);
        expect(rows.rows).toEqual([{ matched: 1 }]);
      });

      await expect(
        scratch.db.transaction(async tx => {
          await tx.execute(sql.raw('SET LOCAL ROLE session_sync_reader'));
          await tx.execute(sql`SELECT name FROM public.organization_service_accounts LIMIT 1`);
        })
      ).rejects.toThrow();
    } finally {
      await scratch.pool.end();
      await admin.db.execute(sql.raw(`DROP DATABASE IF EXISTS "${scratchDb}"`));
      if (createdRole) {
        await admin.db.execute(sql.raw('DROP ROLE IF EXISTS session_sync_reader'));
      }
    }
  });

  it('admits active service accounts and refuses suspended or soft-deleted service accounts through the restricted reader', async () => {
    const activeUser = await account();
    const suspendedUser = await account();
    const deletedUser = await account();
    const otherOrgUser = await account();
    const orgId = await organization(activeUser.id);
    const otherOrgId = await organization(otherOrgUser.id);

    await admin.db.insert(organization_memberships).values([
      { organization_id: orgId, kilo_user_id: suspendedUser.id, role: 'member' },
      { organization_id: orgId, kilo_user_id: deletedUser.id, role: 'member' },
      { organization_id: orgId, kilo_user_id: otherOrgUser.id, role: 'member' },
    ]);
    await admin.db.insert(organization_service_accounts).values([
      {
        organization_id: orgId,
        kilo_user_id: activeUser.id,
        name: 'Active bot',
        status: 'active',
      },
      {
        organization_id: orgId,
        kilo_user_id: suspendedUser.id,
        name: 'Suspended bot',
        status: 'suspended',
      },
      {
        organization_id: orgId,
        kilo_user_id: deletedUser.id,
        name: 'Deleted bot',
        status: 'active',
        deleted_at: new Date().toISOString(),
      },
      {
        organization_id: otherOrgId,
        kilo_user_id: otherOrgUser.id,
        name: 'Other org suspended bot',
        status: 'suspended',
      },
    ]);

    const activeGrant = await exchangedGrant(activeUser, orgId);
    expect(activeGrant.ok).toBe(true);
    expect(await exchangedGrant(suspendedUser, orgId)).toEqual({
      ok: false,
      status: 403,
      code: 'organization_access_denied',
    });
    expect(await exchangedGrant(deletedUser, orgId)).toEqual({
      ok: false,
      status: 403,
      code: 'organization_access_denied',
    });
    const otherOrgGrant = await exchangedGrant(otherOrgUser, orgId);
    expect(otherOrgGrant.ok).toBe(true);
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
    expect(await authorizeRoute(invalidA.token, true, env)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });
    expect(await authorizeRoute(invalidA.token, true, noDbEnv)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });
    expect(await authorizeRoute(invalidA.token, false, noDbEnv)).toEqual({
      status: 200,
      code: undefined,
    });

    // An unavailable grant re-checks live on write retry so repairing the policy recovers immediately.
    await setPolicy(a, { localSessionSync: 'deny' });
    expect(await authorizeRoute(invalidA.token, true, env)).toEqual({
      status: 403,
      code: 'organization_session_sync_disabled',
    });

    await setPolicy(a, { localSessionSync: 'allow' });
    expect(await authorizeRoute(invalidA.token, true, env)).toEqual({
      status: 200,
      code: undefined,
    });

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
