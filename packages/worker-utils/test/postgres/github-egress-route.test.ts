import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organizations, platform_integrations } from '@kilocode/db/schema';
import {
  GITHUB_EGRESS_ROUTE_CACHE_TTL_MS,
  clearGitHubEgressRouteCacheForTest,
  createGitHubEgressRouteResolver,
  resolveGitHubEgressInstallationRoute,
  resolveGitHubEgressRouteForInstallation,
  resolveGitHubEgressRouteForOrganization,
  type GitHubEgressRoute,
} from '../../src/github-egress-route';

let client: DrizzleClient;

const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];
const createdInstallationIds: string[] = [];

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The GitHub egress route tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
});

afterAll(async () => {
  if (!client) return;
  if (createdInstallationIds.length > 0) {
    await client.db
      .delete(platform_integrations)
      .where(inArray(platform_integrations.platform_installation_id, createdInstallationIds));
  }
  if (createdOrganizationIds.length > 0) {
    await client.db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
  }
  if (createdUserIds.length > 0) {
    await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  }
  await client.pool.end();
});

async function insertOrganization(): Promise<string> {
  const id = crypto.randomUUID();
  await client.db.execute(sql`
    INSERT INTO organizations (id, name)
    VALUES (${id}, ${`Egress Route ${id}`})
  `);
  createdOrganizationIds.push(id);
  return id;
}

async function setGitHubEgressEnabled(organizationId: string, enabled: boolean): Promise<void> {
  await client.db.execute(sql`
    UPDATE organizations
    SET settings = COALESCE(settings, '{}'::jsonb) || ${JSON.stringify({
      github_egress_enabled: enabled,
    })}::jsonb
    WHERE id = ${organizationId}
  `);
}

async function insertEnabledOrganization(): Promise<string> {
  const id = await insertOrganization();
  await setGitHubEgressEnabled(id, true);
  return id;
}

async function insertUser(): Promise<string> {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const id = `oauth/github-egress-route-${suffix}`;
  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id
    ) VALUES (
      ${id},
      ${`github-egress-route-${suffix}@example.test`},
      'Egress Route Test',
      'https://example.test/avatar.png',
      ${`cus_test_${suffix}`}
    )
  `);
  createdUserIds.push(id);
  return id;
}

type IntegrationInput = {
  organizationId?: string;
  userId?: string;
  integrationStatus?: string;
  suspendedAt?: string | null;
  authInvalidAt?: string | null;
  disconnectedAt?: string | null;
  platform?: string;
  integrationType?: string;
};

async function insertIntegration(installationId: string, input: IntegrationInput): Promise<void> {
  await client.db.insert(platform_integrations).values({
    owned_by_organization_id: input.organizationId ?? null,
    owned_by_user_id: input.userId ?? null,
    platform: input.platform ?? 'github',
    integration_type: input.integrationType ?? 'app',
    platform_installation_id: installationId,
    integration_status: input.integrationStatus ?? 'active',
    suspended_at: input.suspendedAt ?? null,
    auth_invalid_at: input.authInvalidAt ?? null,
    github_disconnected_at: input.disconnectedAt ?? null,
  });
  if (!createdInstallationIds.includes(installationId)) {
    createdInstallationIds.push(installationId);
  }
}

function newInstallationId(): string {
  const id = `test-installation-${crypto.randomUUID()}`;
  createdInstallationIds.push(id);
  return id;
}

beforeEach(() => {
  clearGitHubEgressRouteCacheForTest();
});

async function resolveInstallation(installationId: string): Promise<GitHubEgressRoute> {
  return resolveGitHubEgressRouteForInstallation({ installationId, db: client.db });
}

describe('organization admin setting', () => {
  it('uses the shared route only for an enabled organization', async () => {
    const enabledOrganizationId = await insertEnabledOrganization();
    const disabledOrganizationId = await insertOrganization();

    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: enabledOrganizationId,
        db: client.db,
      })
    ).resolves.toBe('shared');
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: disabledOrganizationId,
        db: client.db,
      })
    ).resolves.toBe('direct');
    await expect(
      resolveGitHubEgressRouteForOrganization({ organizationId: undefined, db: client.db })
    ).resolves.toBe('direct');
  });

  it('ignores an enabled soft-deleted organization', async () => {
    const organizationId = await insertEnabledOrganization();
    await client.db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));

    await expect(
      resolveGitHubEgressRouteForOrganization({ organizationId, db: client.db })
    ).resolves.toBe('direct');
  });

  it('reads the current setting after the route cache expires', async () => {
    let time = 0;
    const resolver = createGitHubEgressRouteResolver({ now: () => time });
    const organizationId = await insertOrganization();
    const params = { organizationId, db: client.db };

    await expect(resolver.forOrganization(params)).resolves.toBe('direct');
    await setGitHubEgressEnabled(organizationId, true);
    await expect(resolver.forOrganization(params)).resolves.toBe('direct');

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS;
    await expect(resolver.forOrganization(params)).resolves.toBe('shared');
    await setGitHubEgressEnabled(organizationId, false);

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS * 2;
    await expect(resolver.forOrganization(params)).resolves.toBe('direct');
  });
});

describe('legacy allowlist fallback', () => {
  it('uses a listed organization without the admin setting', async () => {
    const organizationId = await insertOrganization();
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId,
        legacyOrganizationIds: ` ${organizationId} `,
        db: client.db,
      })
    ).resolves.toBe('shared');
  });

  it('uses a listed owner of an installation without the admin setting', async () => {
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });

    await expect(
      resolveGitHubEgressRouteForInstallation({
        installationId,
        legacyOrganizationIds: ` ${organizationId} `,
        db: client.db,
      })
    ).resolves.toBe('shared');
  });
});

describe('installation to organization mapping', () => {
  it('sends an active association of an enabled organization to the shared route', async () => {
    const organizationId = await insertEnabledOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });

    await expect(resolveInstallation(installationId)).resolves.toBe('shared');
    await expect(
      resolveGitHubEgressInstallationRoute({ installationId, db: client.db })
    ).resolves.toEqual({ route: 'shared', organizationId });
  });

  it('keeps an association of a disabled organization direct', async () => {
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });

    await expect(resolveInstallation(installationId)).resolves.toBe('direct');
  });

  it('ignores an active association owned by a soft-deleted organization', async () => {
    const organizationId = await insertEnabledOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });
    await client.db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));

    await expect(resolveInstallation(installationId)).resolves.toBe('direct');
  });

  it('keeps an unknown installation direct', async () => {
    await expect(resolveInstallation(newInstallationId())).resolves.toBe('direct');
  });

  it('keeps a user-owned installation direct', async () => {
    const userId = await insertUser();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { userId });

    await expect(resolveInstallation(installationId)).resolves.toBe('direct');
  });

  it('ignores suspended, disconnected, inactive and non-App associations', async () => {
    const organizationId = await insertEnabledOrganization();

    const cases: IntegrationInput[] = [
      { suspendedAt: new Date().toISOString() },
      { disconnectedAt: new Date().toISOString() },
      { authInvalidAt: new Date().toISOString() },
      { integrationStatus: 'pending' },
      { integrationType: 'oauth' },
      { platform: 'gitlab' },
    ];
    for (const input of cases) {
      const installationId = newInstallationId();
      await insertIntegration(installationId, { organizationId, ...input });
      await expect(resolveInstallation(installationId)).resolves.toBe('direct');
    }
  });

  it('includes an auth-invalid association only for an authorized recovery mint', async () => {
    const organizationId = await insertEnabledOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, {
      organizationId,
      authInvalidAt: new Date().toISOString(),
    });

    await expect(resolveInstallation(installationId)).resolves.toBe('direct');
    await expect(
      resolveGitHubEgressRouteForInstallation({
        installationId,
        allowAuthenticationRecovery: true,
        db: client.db,
      })
    ).resolves.toBe('shared');
  });

  it('uses the shared route when any owner of a shared installation is enabled', async () => {
    const enabledOrganizationId = await insertEnabledOrganization();
    const disabledOrganizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId: disabledOrganizationId });
    await insertIntegration(installationId, { organizationId: enabledOrganizationId });

    await expect(resolveInstallation(installationId)).resolves.toBe('shared');
    await expect(
      resolveGitHubEgressInstallationRoute({ installationId, db: client.db })
    ).resolves.toEqual({ route: 'shared', organizationId: enabledOrganizationId });
  });

  it('reads the current setting after the installation route cache expires', async () => {
    let time = 0;
    const resolver = createGitHubEgressRouteResolver({ now: () => time });
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });
    const params = { installationId, db: client.db };

    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
    await setGitHubEgressEnabled(organizationId, true);
    await expect(resolver.forInstallation(params)).resolves.toBe('direct');

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS;
    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    await setGitHubEgressEnabled(organizationId, false);

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS * 2;
    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
  });

  it('selects the lowest enabled owner id for a shared installation', async () => {
    const firstOrganizationId = await insertEnabledOrganization();
    const secondOrganizationId = await insertEnabledOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId: secondOrganizationId });
    await insertIntegration(installationId, { organizationId: firstOrganizationId });

    const expectedOrganizationId =
      firstOrganizationId < secondOrganizationId ? firstOrganizationId : secondOrganizationId;
    await expect(
      resolveGitHubEgressInstallationRoute({ installationId, db: client.db })
    ).resolves.toEqual({ route: 'shared', organizationId: expectedOrganizationId });
  });
});
