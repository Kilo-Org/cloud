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
const createdUserIds: string[] = [];
const createdOrganizationIds: string[] = [];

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
  if (createdOrganizationIds.length > 0) {
    await client.db
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.organization_id, createdOrganizationIds));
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

async function insertOrganization(): Promise<string> {
  const id = crypto.randomUUID();
  await client.db.execute(sql`
    INSERT INTO organizations (id, name)
    VALUES (${id}, ${`Runtime Authorization Org ${id}`})
  `);
  createdOrganizationIds.push(id);
  return id;
}

async function insertMembership(
  organizationId: string,
  kiloUserId: string,
  role: string
): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
    VALUES (${organizationId}, ${kiloUserId}, ${role})
  `);
}

async function insertServiceAccount(
  organizationId: string,
  kiloUserId: string,
  status: 'active' | 'suspended' = 'active'
): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO organization_service_accounts (organization_id, kilo_user_id, name, status)
    VALUES (${organizationId}, ${kiloUserId}, 'Runtime Authorization Service Account', ${status})
  `);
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

  it('refuses to bind an organization delegation for a suspended or soft-deleted service account', async () => {
    const pepper = `pepper-${crypto.randomUUID()}`;
    const userId = await insertUser(pepper);
    const organizationId = await insertOrganization();
    await insertMembership(organizationId, userId, 'member');
    await insertServiceAccount(organizationId, userId, 'suspended');
    const connectionString = process.env.POSTGRES_URL!;
    const token = await admission({ userId, pepper, organizationId });

    await expect(
      createRuntimeAuthorization({
        token,
        secret,
        connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        environment: 'production',
        organizationId,
      })
    ).rejects.toThrow('Invalid runtime admission');

    await client.db.execute(sql`
      UPDATE organization_service_accounts
      SET status = 'active', deleted_at = now()
      WHERE organization_id = ${organizationId} AND kilo_user_id = ${userId}
    `);
    await expect(
      createRuntimeAuthorization({
        token,
        secret,
        connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        environment: 'production',
        organizationId,
      })
    ).rejects.toThrow('Invalid runtime admission');

    await client.db.execute(sql`
      UPDATE organization_service_accounts
      SET status = 'active', deleted_at = null
      WHERE organization_id = ${organizationId} AND kilo_user_id = ${userId}
    `);
    const created = await createRuntimeAuthorization({
      token,
      secret,
      connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      environment: 'production',
      organizationId,
    });
    expect(created.authorization.organizationId).toBe(organizationId);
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
});
