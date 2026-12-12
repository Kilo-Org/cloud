import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organizations, platform_integrations } from '@kilocode/db/schema';
import {
  GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS,
  createGitHubEgressInstallationResolver,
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

async function resolveInstallation(
  installationId: string,
  organizationIds: string,
  resolver = createGitHubEgressInstallationResolver()
): Promise<GitHubEgressRoute> {
  return resolver.forInstallation({
    installationId,
    organizationIds,
    db: client.db,
  });
}

describe('installation to organization mapping', () => {
  it('sends an active association of an enrolled organization to the shared route', async () => {
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });

    await expect(resolveInstallation(installationId, organizationId)).resolves.toBe('shared');
  });

  it('ignores an active association owned by a soft-deleted organization', async () => {
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });
    await client.db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));

    await expect(resolveInstallation(installationId, organizationId)).resolves.toBe('direct');
  });

  it('keeps an association of an unlisted organization direct', async () => {
    const enrolledOrganizationId = await insertOrganization();
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });

    await expect(resolveInstallation(installationId, enrolledOrganizationId)).resolves.toBe(
      'direct'
    );
  });

  it('keeps an unknown installation direct', async () => {
    const organizationId = await insertOrganization();
    await expect(resolveInstallation(newInstallationId(), organizationId)).resolves.toBe('direct');
  });

  it('keeps a user-owned installation direct', async () => {
    const organizationId = await insertOrganization();
    const userId = await insertUser();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { userId });

    await expect(resolveInstallation(installationId, organizationId)).resolves.toBe('direct');
  });

  it('ignores suspended, disconnected, inactive and non-App associations', async () => {
    const organizationId = await insertOrganization();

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
      await expect(resolveInstallation(installationId, organizationId)).resolves.toBe('direct');
    }
  });

  it('uses the shared route when any owner of a shared installation is enrolled', async () => {
    const enrolledOrganizationId = await insertOrganization();
    const otherOrganizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId: otherOrganizationId });
    await insertIntegration(installationId, { organizationId: enrolledOrganizationId });

    await expect(resolveInstallation(installationId, enrolledOrganizationId)).resolves.toBe(
      'shared'
    );
  });
});

describe('installation route cache', () => {
  it('keeps the first answer within the lifetime and rereads the mapping afterwards', async () => {
    const organizationId = await insertOrganization();
    const installationId = newInstallationId();
    await insertIntegration(installationId, { organizationId });

    let time = 0;
    const resolver = createGitHubEgressInstallationResolver({ now: () => time });
    await expect(resolveInstallation(installationId, organizationId, resolver)).resolves.toBe(
      'shared'
    );

    await client.db
      .delete(platform_integrations)
      .where(inArray(platform_integrations.platform_installation_id, [installationId]));

    time = GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS - 1;
    await expect(resolveInstallation(installationId, organizationId, resolver)).resolves.toBe(
      'shared'
    );

    time = GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS;
    await expect(resolveInstallation(installationId, organizationId, resolver)).resolves.toBe(
      'direct'
    );
  });
});
