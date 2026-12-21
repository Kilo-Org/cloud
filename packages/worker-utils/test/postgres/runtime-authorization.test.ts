import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  device_sessions,
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import { signModernKiloToken } from '../../src/kilo-token-policy';
import {
  createRuntimeAuthorization,
  renewRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
} from '../../src/runtime-authorization';

const secret = 'runtime-authorization-postgres-test-secret';

let client: DrizzleClient;
const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The runtime authorization tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
});

afterAll(async () => {
  if (!client) return;
  if (createdUserIds.length > 0) {
    await client.db
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.kilo_user_id, createdUserIds));
  }
  if (createdOrganizationIds.length > 0) {
    await client.db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, createdOrganizationIds));
    await client.db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
  }
  if (createdUserIds.length > 0) {
    await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  }
  await client.pool.end();
});

async function insertUser(pepper: string): Promise<string> {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const id = `oauth/runtime-authorization-${suffix}`;
  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id, api_token_pepper
    ) VALUES (
      ${id},
      ${`runtime-authorization-${suffix}@example.test`},
      'Runtime Authorization Test',
      'https://example.test/avatar.png',
      ${`cus_test_${suffix}`},
      ${pepper}
    )
  `);
  createdUserIds.push(id);
  return id;
}

async function insertDeviceSession(userId: string): Promise<string> {
  const id = crypto.randomUUID();
  await client.db.insert(device_sessions).values({ id, kilo_user_id: userId });
  return id;
}

async function admission(options: {
  userId: string;
  pepper: string;
  deviceSessionId?: string;
  organizationId?: string;
}): Promise<string> {
  const { token } = await signModernKiloToken({
    userId: options.userId,
    pepper: options.pepper,
    secret,
    expiresInSeconds: 300,
    audience: 'cloud-agent-next',
    tokenPurpose: options.deviceSessionId === undefined ? 'human-api' : 'device-access',
    credentialExchange: false,
    env: 'production',
    extra: {
      ...(options.deviceSessionId === undefined
        ? {}
        : { deviceSessionId: options.deviceSessionId }),
      ...(options.organizationId === undefined ? {} : { organizationId: options.organizationId }),
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: options.userId,
        authorizationPepper: options.pepper,
      },
    },
  });
  return token;
}

describe('runtime authorization bindings', () => {
  it('renews a device-bound delegation only while its session is live', async () => {
    const pepper = `pepper-${crypto.randomUUID()}`;
    const userId = await insertUser(pepper);
    const deviceSessionId = await insertDeviceSession(userId);
    const connectionString = process.env.POSTGRES_URL!;

    const created = await createRuntimeAuthorization({
      token: await admission({ userId, pepper, deviceSessionId }),
      secret,
      connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      environment: 'production',
    });
    expect(created.authorization.bindings.deviceSessionId).toBe(deviceSessionId);

    await expect(
      renewRuntimeAuthorization({
        authorization: created.authorization,
        secret,
        connectionString,
      })
    ).resolves.toMatchObject({ expiresAt: expect.any(String) });

    await client.db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString(), revoked_reason: 'test_revocation' })
      .where(eq(device_sessions.id, deviceSessionId));

    const reasons: string[] = [];
    await expect(
      renewRuntimeAuthorization({
        authorization: created.authorization,
        secret,
        connectionString,
        onBindingRejected: reason => reasons.push(reason),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(reasons).toEqual(['device_session_inactive']);
  });

  it('refuses to bind a delegation when the named session is already revoked', async () => {
    const pepper = `pepper-${crypto.randomUUID()}`;
    const userId = await insertUser(pepper);
    const deviceSessionId = await insertDeviceSession(userId);
    const connectionString = process.env.POSTGRES_URL!;

    await client.db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString(), revoked_reason: 'test_revocation' })
      .where(eq(device_sessions.id, deviceSessionId));

    await expect(
      createRuntimeAuthorization({
        token: await admission({ userId, pepper, deviceSessionId }),
        secret,
        connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        environment: 'production',
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
  });

  it('does not bind a session a different user owns', async () => {
    const pepper = `pepper-${crypto.randomUUID()}`;
    const userId = await insertUser(pepper);
    const ownerPepper = `pepper-${crypto.randomUUID()}`;
    const ownerId = await insertUser(ownerPepper);
    const deviceSessionId = await insertDeviceSession(ownerId);
    const connectionString = process.env.POSTGRES_URL!;

    await expect(
      createRuntimeAuthorization({
        token: await admission({ userId, pepper, deviceSessionId }),
        secret,
        connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        environment: 'production',
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    const [session] = await client.db
      .select({ revokedAt: device_sessions.revoked_at })
      .from(device_sessions)
      .where(and(eq(device_sessions.id, deviceSessionId)));
    expect(session?.revokedAt).toBeNull();
  });

  it('leaves a human-api delegation unbound and renewable', async () => {
    const pepper = `pepper-${crypto.randomUUID()}`;
    const userId = await insertUser(pepper);
    const connectionString = process.env.POSTGRES_URL!;

    const created = await createRuntimeAuthorization({
      token: await admission({ userId, pepper }),
      secret,
      connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      environment: 'production',
    });
    expect(created.authorization.bindings).not.toHaveProperty('deviceSessionId');

    await expect(
      renewRuntimeAuthorization({
        authorization: created.authorization,
        secret,
        connectionString,
      })
    ).resolves.toMatchObject({ expiresAt: expect.any(String) });
  });

  it('binds an organization delegation only while its service account is active', async () => {
    const pepper = `pepper-${crypto.randomUUID()}`;
    const userId = await insertUser(pepper);
    const organizationId = crypto.randomUUID();
    createdOrganizationIds.push(organizationId);
    await client.db.insert(organizations).values({
      id: organizationId,
      name: `Runtime authorization org ${organizationId}`,
    });
    await client.db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: userId,
      role: 'member',
    });
    await client.db.insert(organization_service_accounts).values({
      organization_id: organizationId,
      kilo_user_id: userId,
      name: 'Runtime authorization service account',
      status: 'active',
    });
    const connectionString = process.env.POSTGRES_URL!;
    const token = await admission({ userId, pepper, organizationId });

    const created = await createRuntimeAuthorization({
      token,
      secret,
      connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      organizationId,
      environment: 'production',
    });
    expect(created.authorization.bindings.userMembershipId).toEqual(expect.any(String));

    await client.db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.kilo_user_id, userId));

    const reasons: string[] = [];
    await expect(
      renewRuntimeAuthorization({
        authorization: created.authorization,
        secret,
        connectionString,
        onBindingRejected: reason => reasons.push(reason),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(reasons).toEqual(['membership_missing']);

    await expect(
      createRuntimeAuthorization({
        token,
        secret,
        connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        organizationId,
        environment: 'production',
      })
    ).rejects.toThrow('Invalid runtime admission');
  });
});
