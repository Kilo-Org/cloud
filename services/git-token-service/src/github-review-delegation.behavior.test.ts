import { createAppAuth } from '@octokit/auth-app';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  github_app_installations,
  github_review_repository_assignments,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSts } from './sts-test-fixture';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      _ctx: unknown,
      readonly env: unknown
    ) {}
  },
}));
vi.mock('@octokit/auth-app', () => ({ createAppAuth: vi.fn() }));

import { GitTokenRPCEntrypoint } from './index.js';

// This explicit, local-only target keeps the normal unit suite database-free.
const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;

describe.skipIf(!databaseUrl)(
  'delegated Code Review capabilities through the actual installation lookup',
  () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const botUserId = `bot-code-review-${organizationId}`;
    const repositoryId = 5150;
    const otherRepositoryId = 5151;
    const outboundContainerId = `container-${randomUUID()}`;
    let database: ReturnType<typeof createDrizzleClient>;
    let installationId: string;
    let integrationId: string;
    let service: GitTokenRPCEntrypoint;
    const environment = () => ({
      HYPERDRIVE: { connectionString: databaseUrl },
      GITHUB_APP_ID: 'synthetic-app',
      GITHUB_APP_SLUG: 'synthetic-app',
      GITHUB_APP_BOT_USER_ID: '123',
      STS: testSts({
        GITHUB_APP_PRIVATE_KEY: 'synthetic-private-key',
        SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      }),
    });

    beforeAll(async () => {
      if (
        !databaseUrl ||
        !['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname)
      )
        throw new Error('A local test database is required');
      database = createDrizzleClient({ connectionString: databaseUrl });
      await database.db.insert(kilocode_users).values({
        id: botUserId,
        google_user_email: `${botUserId}@example.com`,
        google_user_name: 'Review bot',
        google_user_image_url: '',
        stripe_customer_id: `synthetic-${randomUUID()}`,
      });
      await database.db.insert(organizations).values([
        { id: organizationId, name: `review-delegation-${organizationId.slice(0, 8)}` },
        { id: otherOrganizationId, name: `review-delegation-other-${randomUUID().slice(0, 8)}` },
      ]);
      await database.db.insert(organization_memberships).values([
        { organization_id: organizationId, kilo_user_id: botUserId, role: 'member' },
        // The same bot user belongs to the other organization too, so the wrong-organization
        // case fails on the integration owner, not on a missing membership.
        { organization_id: otherOrganizationId, kilo_user_id: botUserId, role: 'member' },
      ]);
      const [installation] = await database.db
        .insert(github_app_installations)
        .values({
          github_app_type: 'standard',
          installation_id: `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`,
          account_login: 'acme',
          account_type: 'Organization',
          lifecycle_state: 'active',
          sharing_mode: 'web_cloud_agent',
        })
        .returning({ id: github_app_installations.id });
      installationId = installation.id;
      const [integration] = await database.db
        .insert(platform_integrations)
        .values({
          platform: 'github',
          integration_type: 'app',
          owned_by_organization_id: organizationId,
          github_installation_id: installationId,
          platform_installation_id: (
            await database.db
              .select({ id: github_app_installations.installation_id })
              .from(github_app_installations)
              .where(eq(github_app_installations.id, installationId))
          )[0].id,
          github_connection_role: 'agent_only',
          integration_status: 'active',
          platform_account_login: 'acme',
          repository_access: 'selected',
          repositories: [{ id: repositoryId, name: 'repo', full_name: 'acme/repo', private: true }],
          // Stored installation permissions keep the mint local; the GitHub App call is stubbed.
          permissions: { contents: 'write', metadata: 'read', pull_requests: 'read' },
        })
        .returning({ id: platform_integrations.id });
      integrationId = integration.id;
      await database.db.insert(github_review_repository_assignments).values({
        github_installation_id: installationId,
        repository_id: repositoryId,
        organization_id: organizationId,
        created_by: botUserId,
      });
    });

    afterAll(async () => {
      if (!database) return;
      await database.db
        .delete(github_review_repository_assignments)
        .where(eq(github_review_repository_assignments.organization_id, organizationId));
      await database.db
        .delete(platform_integrations)
        .where(eq(platform_integrations.id, integrationId));
      await database.db
        .delete(github_app_installations)
        .where(eq(github_app_installations.id, installationId));
      await database.db
        .delete(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, botUserId));
      await database.db.delete(kilocode_users).where(eq(kilocode_users.id, botUserId));
      await database.db.delete(organizations).where(eq(organizations.id, organizationId));
      await database.db.delete(organizations).where(eq(organizations.id, otherOrganizationId));
      await database.pool.end();
    });

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const auth = vi.fn().mockResolvedValue({
        token: 'synthetic-installation-token',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
      vi.mocked(createAppAuth).mockReturnValue(Object.assign(auth, { hook: vi.fn() }));
      service = new GitTokenRPCEntrypoint(
        {} as ExecutionContext,
        environment() as unknown as CloudflareEnv
      );
    });

    afterAll(() => {
      vi.restoreAllMocks();
    });

    function issue(overrides: Record<string, unknown> = {}) {
      return service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: botUserId,
        orgId: organizationId,
        expectedIntegrationId: integrationId,
        repositoryId,
        accessPurpose: 'agent',
        outboundContainerId,
        ...overrides,
      });
    }

    it('issues and redeems a shared-association capability for the assigned repository', async () => {
      const issued = await issue();
      if (!issued.success) throw new Error(`Expected issuance, got ${issued.reason}`);
      expect(issued).toMatchObject({ source: 'installation', installationId: expect.any(String) });

      const redeemed = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo',
      });
      expect(redeemed).toMatchObject({
        success: true,
        source: 'installation',
        authorization: 'Bearer synthetic-installation-token',
      });
    });

    it('refuses a capability for another organization', async () => {
      await expect(issue({ orgId: otherOrganizationId })).resolves.toEqual({
        success: false,
        reason: 'integration_mismatch',
      });
    });

    it('refuses a capability for another integration', async () => {
      await expect(issue({ expectedIntegrationId: randomUUID() })).resolves.toEqual({
        success: false,
        reason: 'integration_mismatch',
      });
    });

    it('refuses a capability for a repository outside the association', async () => {
      await expect(issue({ repositoryId: otherRepositoryId })).resolves.toEqual({
        success: false,
        reason: 'integration_mismatch',
      });
    });

    it('keeps the direct repository-ID token RPC on the generic rule', async () => {
      // The Security Agent path uses this RPC; a shared association must never serve it.
      await expect(
        service.getTokenForRepositoryId({
          repositoryId,
          userId: botUserId,
          orgId: organizationId,
          expectedIntegrationId: integrationId,
        })
      ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
    });
  }
);
