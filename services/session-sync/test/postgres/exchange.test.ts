import { randomUUID } from 'node:crypto';

import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  device_sessions,
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import type { SignKiloTokenExtra } from '@kilocode/worker-utils/kilo-token';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { eq, inArray } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';

import { authorize, exchange, verifyGrant, type AuthEnv } from '../../src/auth';
import { exchangeResponseSchema } from '../../src/protocol';
import { stsBinding } from '../sts-fixture';

const NEXTAUTH_SECRET = 'exchange-postgres-nextauth-secret-0123456789';
const GRANT_SECRET = 'exchange-postgres-grant-secret-0123456789abc';
const FIVE_YEARS = 157_680_000;
const THIRTY_DAYS = 30 * 24 * 60 * 60;

let client: DrizzleClient;
let env: AuthEnv;
const users: string[] = [];
const orgs: string[] = [];

beforeAll(() => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a migrated local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The exchange tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: GRANT_SECRET }),
    HYPERDRIVE: { connectionString } as Hyperdrive,
    ENVIRONMENT: 'development',
  };
});

afterAll(async () => {
  if (!client) return;
  if (users.length) {
    await client.db
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.kilo_user_id, users));
    await client.db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.kilo_user_id, users));
    await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
  }
  if (orgs.length) await client.db.delete(organizations).where(inArray(organizations.id, orgs));
  await client.pool.end();
});

async function account(overrides: Partial<typeof kilocode_users.$inferInsert> = {}) {
  const id = `oauth/session-sync-exchange-${randomUUID()}`;
  const pepper = randomUUID();
  users.push(id);
  await client.db.insert(kilocode_users).values({
    id,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Session sync exchange fixture',
    google_user_image_url: '',
    stripe_customer_id: `cus_${randomUUID()}`,
    api_token_pepper: pepper,
    ...overrides,
  });
  return { id, pepper };
}

async function organization(member?: string) {
  const id = randomUUID();
  orgs.push(id);
  await client.db.insert(organizations).values({ id, name: 'Session sync exchange fixture' });
  if (member) {
    await client.db
      .insert(organization_memberships)
      .values({ organization_id: id, kilo_user_id: member, role: 'member' });
  }
  return id;
}

async function legacy(
  user: { id: string; pepper: string },
  options: { lifetime?: number; extra?: SignKiloTokenExtra } = {}
) {
  // Signed directly: the default is the five-year lifetime that `signKiloToken`
  // no longer mints and the exchange must keep accepting.
  const issuedAt = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: 3,
    kiloUserId: user.id,
    apiTokenPepper: user.pepper,
    env: 'development',
    ...(options.extra ?? { deviceAuthRequestCode: 'SYNTH-0001' }),
    iat: issuedAt,
    exp: issuedAt + (options.lifetime ?? FIVE_YEARS),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(NEXTAUTH_SECRET));
}

function request(token: string, organizationID?: string) {
  return new Request('https://session-sync.test/v1/auth/exchange', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(
      organizationID === undefined ? { version: 1 } : { version: 1, organizationID }
    ),
  });
}

async function code(response: Response) {
  const body: { error?: { code?: unknown } } = await response.json();
  return { status: response.status, code: body.error?.code };
}

describe('credential exchange against the account database', () => {
  it('issues a personal grant that authorizes data routes', async () => {
    const user = await account();
    const response = await exchange(request(await legacy(user)), env);
    expect(response.status).toBe(200);
    const body = exchangeResponseSchema.parse(await response.json());
    expect(body).toMatchObject({ userID: user.id, tenant: { type: 'user', id: user.id } });
    const lifetime = Date.parse(body.expiresAt) - Date.now();
    expect(lifetime).toBeGreaterThan(0);
    expect(lifetime).toBeLessThanOrEqual(300_000);

    const data = new Request('https://session-sync.test/v1/sessions/ses_synthetic', {
      headers: { Authorization: `Bearer ${body.token}` },
    });
    await expect(authorize(data, env)).resolves.toEqual({
      userID: user.id,
      tenant: { type: 'user', id: user.id },
    });
  });

  it('issues a grant for a 30-day API credential', async () => {
    const user = await account();
    const response = await exchange(request(await legacy(user, { lifetime: THIRTY_DAYS })), env);
    expect(response.status).toBe(200);
    expect(exchangeResponseSchema.parse(await response.json())).toMatchObject({ userID: user.id });
  });

  it('issues a grant for a 30-day credential bound to a live device session', async () => {
    const user = await account();
    const [session] = await client.db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    if (!session) throw new Error('The device session fixture was not created');
    const token = await legacy(user, {
      lifetime: THIRTY_DAYS,
      extra: { deviceSessionId: session.id },
    });
    expect((await exchange(request(token), env)).status).toBe(200);
  });

  it('never extends a grant beyond the credential expiration', async () => {
    const user = await account();
    const { token, expiresAt } = await signModernKiloToken({
      userId: user.id,
      pepper: user.pepper,
      secret: NEXTAUTH_SECRET,
      env: 'development',
      expiresInSeconds: 20,
      audience: 'kilo-api',
      tokenPurpose: 'human-api',
      credentialExchange: true,
    });
    const response = await exchange(request(token), env);
    expect(response.status).toBe(200);
    const body = exchangeResponseSchema.parse(await response.json());
    expect(Date.parse(body.expiresAt)).toBeLessThanOrEqual(Date.parse(expiresAt));
  });

  it('binds a member to one lowercase organization tenant', async () => {
    const user = await account();
    const org = await organization(user.id);
    const response = await exchange(request(await legacy(user), org.toUpperCase()), env);
    expect(response.status).toBe(200);
    expect(exchangeResponseSchema.parse(await response.json()).tenant).toEqual({
      type: 'organization',
      id: org,
    });
  });

  it('admits an active service account and rejects a suspended one for an organization tenant', async () => {
    const active = await account({ is_bot: true });
    const activeOrg = await organization(active.id);
    await client.db.insert(organization_service_accounts).values({
      organization_id: activeOrg,
      kilo_user_id: active.id,
      name: 'Active service account',
      status: 'active',
    });
    const activeResponse = await exchange(request(await legacy(active), activeOrg), env);
    expect(activeResponse.status).toBe(200);
    expect(exchangeResponseSchema.parse(await activeResponse.json()).tenant).toEqual({
      type: 'organization',
      id: activeOrg,
    });

    const suspended = await account({ is_bot: true });
    const suspendedOrg = await organization(suspended.id);
    await client.db.insert(organization_service_accounts).values({
      organization_id: suspendedOrg,
      kilo_user_id: suspended.id,
      name: 'Suspended service account',
      status: 'suspended',
    });
    expect(await code(await exchange(request(await legacy(suspended), suspendedOrg), env))).toEqual(
      {
        status: 403,
        code: 'organization_access_denied',
      }
    );
  });

  it('accepts a live device session and rejects it after revocation', async () => {
    const user = await account();
    const [session] = await client.db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    if (!session) throw new Error('The device session fixture was not created');
    const token = await legacy(user, {
      lifetime: 60 * 60,
      extra: { deviceSessionId: session.id },
    });
    expect((await exchange(request(token), env)).status).toBe(200);

    await client.db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(device_sessions.id, session.id));
    expect(await code(await exchange(request(token), env))).toEqual({
      status: 401,
      code: 'invalid_credential',
    });
  });

  it('rejects a credential whose pepper was rotated', async () => {
    const user = await account();
    const token = await legacy(user);
    expect((await exchange(request(token), env)).status).toBe(200);
    await client.db
      .update(kilocode_users)
      .set({ api_token_pepper: randomUUID() })
      .where(eq(kilocode_users.id, user.id));
    expect(await code(await exchange(request(token), env))).toEqual({
      status: 401,
      code: 'invalid_credential',
    });
  });

  it('rejects an account blocked after a successful exchange', async () => {
    const user = await account();
    const token = await legacy(user);
    expect((await exchange(request(token), env)).status).toBe(200);
    await client.db
      .update(kilocode_users)
      .set({ blocked_reason: 'synthetic block' })
      .where(eq(kilocode_users.id, user.id));
    expect(await code(await exchange(request(token), env))).toEqual({
      status: 403,
      code: 'account_blocked',
    });
  });

  it('rejects organization membership removed after a successful exchange', async () => {
    const user = await account();
    const org = await organization(user.id);
    const token = await legacy(user);
    expect((await exchange(request(token, org), env)).status).toBe(200);
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, user.id));
    expect(await code(await exchange(request(token, org), env))).toEqual({
      status: 403,
      code: 'organization_access_denied',
    });
  });
});

describe('UTS token exchange against the account database', () => {
  const SCOPE = 'session-sync:grants.exchange';
  const fixture = createUtsFixture();

  /** `tokenOrg` is the token's `org` claim: the organization the body names unless null. */
  async function utsExchange(
    subject: string,
    organizationID?: string,
    lifetime = 600,
    tokenOrg: string | null = organizationID ?? null
  ) {
    const { feed, mint } = await fixture;
    const now = Math.floor(Date.now() / 1000);
    const token = await mint({
      aud: 'session-sync',
      scope: SCOPE,
      sub: subject,
      org: tokenOrg ?? undefined,
      iat: now,
      exp: now + lifetime,
    });
    return exchange(request(token, organizationID), {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: stsBinding({ SESSION_SYNC_SECRET: GRANT_SECRET }),
      UTS_FEED: feed,
    });
  }

  it('answers a Worker sync grant bounded by the UTS credential expiry', async () => {
    const user = await account();
    const { feed, mint } = await fixture;
    for (const lifetime of [600, 120]) {
      const now = Math.floor(Date.now() / 1000);
      const exp = now + lifetime;
      const token = await mint({
        aud: 'session-sync',
        scope: SCOPE,
        sub: user.id,
        iat: now,
        exp,
      });
      const exchangeEnv = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env,
        STS: stsBinding({ SESSION_SYNC_SECRET: GRANT_SECRET }),
        UTS_FEED: feed,
      };
      const response = await exchange(request(token), exchangeEnv);
      expect(response.status).toBe(200);
      const body = exchangeResponseSchema.parse(await response.json());
      // Pre-cutover NativeSyncClient expects a legacy sync grant, never the UTS token itself.
      expect(body.token).not.toBe(token);
      expect(Date.parse(body.expiresAt)).toBeLessThanOrEqual(exp * 1000);
      await expect(verifyGrant(body.token, exchangeEnv)).resolves.toMatchObject({
        principal: { userID: user.id, tenant: { type: 'user', id: user.id } },
      });
      expect(body).toMatchObject({ userID: user.id, tenant: { type: 'user', id: user.id } });
    }
  });

  it('keeps the exchanged UTS token usable as a direct credential', async () => {
    const user = await account();
    const response = await utsExchange(user.id, undefined, 600, null);
    expect(response.status).toBe(200);
    const { token } = exchangeResponseSchema.parse(await response.json());
    const data = new Request('https://session-sync.test/v1/sessions', {
      headers: { authorization: `Bearer ${token}` },
    });
    await expect(authorize(data, env)).resolves.toEqual({
      userID: user.id,
      tenant: { type: 'user', id: user.id },
    });
  });

  it('rechecks block status and organization membership for the same direct credential', async () => {
    const user = await account();
    const org = await organization(user.id);
    const { feed, mint } = await fixture;
    const directEnv = {
      ...env,
      UTS_FEED: feed,
    };
    const token = await mint({ aud: 'session-sync', scope: SCOPE, sub: user.id, org });
    const use = () =>
      authorize(
        new Request('https://session-sync.test/v1/sessions', {
          headers: { authorization: `Bearer ${token}` },
        }),
        directEnv
      );
    await expect(use()).resolves.toEqual({
      userID: user.id,
      tenant: { type: 'organization', id: org },
    });
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, org));
    const noMembership = await use();
    if (!(noMembership instanceof Response)) throw new Error('Membership still admitted');
    expect(await code(noMembership)).toEqual({ status: 403, code: 'organization_access_denied' });
    await client.db
      .insert(organization_memberships)
      .values({ organization_id: org, kilo_user_id: user.id, role: 'member' });
    await client.db
      .update(kilocode_users)
      .set({ blocked_reason: 'synthetic block' })
      .where(eq(kilocode_users.id, user.id));
    const blocked = await use();
    if (!(blocked instanceof Response)) throw new Error('Blocked account still admitted');
    expect(await code(blocked)).toEqual({ status: 403, code: 'account_blocked' });
  });

  it('needs no pepper or device session row: the feed covers both', async () => {
    const user = await account({ api_token_pepper: null });
    expect((await utsExchange(user.id)).status).toBe(200);
  });

  it('binds an organization tenant only for a member, with a token bound to it', async () => {
    const member = await account();
    const org = await organization(member.id);
    const response = await utsExchange(member.id, org);
    expect(response.status).toBe(200);
    expect(exchangeResponseSchema.parse(await response.json()).tenant).toEqual({
      type: 'organization',
      id: org,
    });
    const outsider = await account();
    expect(await code(await utsExchange(outsider.id, org))).toEqual({
      status: 403,
      code: 'organization_access_denied',
    });
    // A personal token never reaches an organization tenant, even the member's own.
    const personal = await utsExchange(member.id, org, 600, null);
    expect(personal.status).toBe(403);
    await expect(personal.json()).resolves.toEqual({ error: 'org_mismatch' });
    // An organization-bound token never reaches a personal tenant.
    const unnamed = await utsExchange(member.id, undefined, 600, org);
    expect(unnamed.status).toBe(403);
    await expect(unnamed.json()).resolves.toEqual({ error: 'org_mismatch' });
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, org));
    expect(await code(await utsExchange(member.id, org))).toEqual({
      status: 403,
      code: 'organization_access_denied',
    });
  });

  it('refuses a blocked or missing account', async () => {
    const blocked = await account({ blocked_reason: 'synthetic block' });
    expect(await code(await utsExchange(blocked.id))).toEqual({
      status: 403,
      code: 'account_blocked',
    });
    expect(await code(await utsExchange(`oauth/session-sync-missing-${randomUUID()}`))).toEqual({
      status: 401,
      code: 'invalid_credential',
    });
  });
});
