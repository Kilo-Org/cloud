import { describe, test, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { platformIntegrationsRouter } from './platform-integrations-router';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  github_app_installations,
  platform_integrations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray, or } from 'drizzle-orm';

const testRouter = createTRPCRouter({ platformIntegrations: platformIntegrationsRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

describe('platformIntegrationsRouter', () => {
  let ownerUser: User;
  let memberUser: User;
  let nonMemberUser: User;
  let organization: Organization;
  let claimingOrganization: Organization;
  let canonicalInstallationIds: string[] = [];

  beforeAll(async () => {
    ownerUser = await insertTestUser({
      google_user_email: 'platform-integrations-owner@example.com',
      google_user_name: 'Platform Integrations Owner',
    });
    memberUser = await insertTestUser({
      google_user_email: 'platform-integrations-member@example.com',
      google_user_name: 'Platform Integrations Member',
    });
    nonMemberUser = await insertTestUser({
      google_user_email: 'platform-integrations-non-member@example.com',
      google_user_name: 'Platform Integrations Non-member',
    });

    organization = await createTestOrganization('Platform Integrations Test Org', ownerUser.id, 1);
    await addUserToOrganization(organization.id, memberUser.id, 'member');
    claimingOrganization = await createTestOrganization(
      'Platform Integrations Claiming Org',
      ownerUser.id,
      1
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db
      .delete(platform_integrations)
      .where(
        or(
          eq(platform_integrations.owned_by_user_id, ownerUser.id),
          eq(platform_integrations.owned_by_organization_id, organization.id),
          eq(platform_integrations.owned_by_organization_id, claimingOrganization.id)
        )
      );
    if (canonicalInstallationIds.length > 0) {
      await db
        .delete(github_app_installations)
        .where(inArray(github_app_installations.id, canonicalInstallationIds));
      canonicalInstallationIds = [];
    }
  });

  test('returns sanitized setup statuses for the current user', async () => {
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.SLACK,
      platformAccountLogin: 'Kilo Team',
      status: INTEGRATION_STATUS.ACTIVE,
    });
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.SUSPENDED,
    });
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.DOLTHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
    });
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.BITBUCKET,
      platformAccountLogin: 'personal-workspace',
      status: INTEGRATION_STATUS.ACTIVE,
    });

    const caller = await createCallerForUser(ownerUser.id);
    const result = await caller.platformIntegrations.listSetupStatus();

    expect(result).toEqual([
      {
        platform: PLATFORM.SLACK,
        installed: true,
        installation: { teamName: 'Kilo Team' },
      },
      {
        platform: PLATFORM.GITHUB,
        installed: false,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'GitHub integration is suspended',
      },
      {
        platform: PLATFORM.DOLTHUB,
        installed: true,
        installation: { accountLogin: 'kilocode' },
      },
    ]);
  });

  test('allows organization members to read organization setup status', async () => {
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.GITLAB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
    });
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.BITBUCKET,
      platformAccountLogin: 'acme',
      status: INTEGRATION_STATUS.ACTIVE,
      integrationType: 'workspace_access_token',
    });

    const caller = await createCallerForUser(memberUser.id);
    const result = await caller.platformIntegrations.listSetupStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual([
      {
        platform: PLATFORM.GITLAB,
        installed: true,
        installation: { accountLogin: 'kilocode' },
      },
      {
        platform: PLATFORM.BITBUCKET,
        installed: true,
        installation: { accountLogin: 'acme' },
      },
    ]);
  });

  test('includes organization Bitbucket OAuth setup status', async () => {
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.BITBUCKET,
      platformAccountLogin: 'oauth-workspace',
      status: INTEGRATION_STATUS.ACTIVE,
      integrationType: 'oauth',
    });

    const caller = await createCallerForUser(memberUser.id);
    const result = await caller.platformIntegrations.listSetupStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual([
      {
        platform: PLATFORM.BITBUCKET,
        installed: true,
        installation: { accountLogin: 'oauth-workspace' },
      },
    ]);
  });

  test('projects only setup-status scalar columns from platform_integrations', async () => {
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.SLACK,
      platformAccountLogin: 'Kilo Team',
      status: INTEGRATION_STATUS.ACTIVE,
    });
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
    });

    const caller = await createCallerForUser(ownerUser.id);
    const selectSpy = jest.spyOn(db, 'select');
    const result = await caller.platformIntegrations.listSetupStatus();

    const selection = selectSpy.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(selection).toBeDefined();
    expect(Object.keys(selection ?? {}).sort()).toEqual([
      'auth_invalid_at',
      'github_connection_role',
      'github_disconnected_at',
      'integration_status',
      'integration_type',
      'platform',
      'platform_account_login',
      'platform_installation_id',
      'suspended_at',
    ]);
    expect(result).toEqual([
      {
        platform: PLATFORM.SLACK,
        installed: true,
        installation: { teamName: 'Kilo Team' },
      },
      {
        platform: PLATFORM.GITHUB,
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'kilocode' },
      },
    ]);
  });

  test('keeps an existing reauthorization-required connection installed and reports the reason', async () => {
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
      authInvalidAt: '2026-06-25 18:00:00+00',
    });

    const caller = await createCallerForUser(ownerUser.id);
    const result = await caller.platformIntegrations.listSetupStatus();

    expect(result).toEqual([
      {
        platform: PLATFORM.GITHUB,
        installed: true,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'GitHub integration requires reauthorization',
      },
    ]);
  });

  test('keeps an existing locally disconnected connection installed and reports the reason', async () => {
    await insertPlatformIntegration({
      userId: ownerUser.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
      suspendedAt: '2026-09-04T00:00:00.000Z',
      githubDisconnectedAt: '2026-09-04T00:00:00.000Z',
    });

    const caller = await createCallerForUser(ownerUser.id);
    const result = await caller.platformIntegrations.listSetupStatus();

    expect(result).toEqual([
      {
        platform: PLATFORM.GITHUB,
        installed: true,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'GitHub integration is disconnected',
      },
    ]);
  });

  test('keeps roleless organization GitHub connections as installed workflow connections', async () => {
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
      githubConnectionRole: null,
      platformInstallationId: '12345',
    });

    const caller = await createCallerForUser(memberUser.id);
    const result = await caller.platformIntegrations.listSetupStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual([
      {
        platform: PLATFORM.GITHUB,
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'kilocode' },
      },
    ]);
  });

  test('keeps an agent-only organization connection installed while reporting workflows as missing', async () => {
    const canonicalInstallationId = crypto.randomUUID();
    canonicalInstallationIds.push(canonicalInstallationId);
    await db.insert(github_app_installations).values({
      id: canonicalInstallationId,
      github_app_type: 'standard',
      installation_id: '543210987',
      account_login: 'kilocode',
      account_type: 'Organization',
      lifecycle_state: 'active',
      repository_access: 'all',
    });
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
      githubConnectionRole: 'agent_only',
      platformInstallationId: '543210987',
      githubInstallationId: canonicalInstallationId,
    });

    const caller = await createCallerForUser(memberUser.id);
    const result = await caller.platformIntegrations.listSetupStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual([
      {
        platform: PLATFORM.GITHUB,
        installed: true,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'No GitHub integration found for this organization',
      },
    ]);
  });

  test('hides a roleless organization connection claimed by another organization workflow row', async () => {
    await insertPlatformIntegration({
      organizationId: claimingOrganization.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'claimant',
      status: INTEGRATION_STATUS.ACTIVE,
      githubConnectionRole: 'workflow',
      platformInstallationId: '67890',
    });
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'kilocode',
      status: INTEGRATION_STATUS.ACTIVE,
      githubConnectionRole: null,
      platformInstallationId: '67890',
    });

    const caller = await createCallerForUser(memberUser.id);
    const result = await caller.platformIntegrations.listSetupStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual([]);
  });

  test('prefers the stored workflow association over an older eligible roleless one', async () => {
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'legacy',
      status: INTEGRATION_STATUS.ACTIVE,
      githubConnectionRole: null,
      platformInstallationId: '11111',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await insertPlatformIntegration({
      organizationId: organization.id,
      platform: PLATFORM.GITHUB,
      platformAccountLogin: 'workflow',
      status: INTEGRATION_STATUS.ACTIVE,
      githubConnectionRole: 'workflow',
      platformInstallationId: '22222',
      createdAt: '2026-02-01T00:00:00.000Z',
    });

    const caller = await createCallerForUser(memberUser.id);
    const result = await caller.platformIntegrations.listSetupStatus({
      organizationId: organization.id,
    });

    expect(result).toEqual([
      {
        platform: PLATFORM.GITHUB,
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'workflow' },
      },
    ]);
  });

  test('rejects organization setup status reads for non-members', async () => {
    const caller = await createCallerForUser(nonMemberUser.id);

    await expect(
      caller.platformIntegrations.listSetupStatus({ organizationId: organization.id })
    ).rejects.toThrow('You do not have access to this organization');
  });
});

async function insertPlatformIntegration({
  userId,
  organizationId,
  platform,
  platformAccountLogin,
  status,
  integrationType = 'app',
  githubConnectionRole,
  platformInstallationId,
  githubInstallationId,
  suspendedAt = null,
  authInvalidAt = null,
  githubDisconnectedAt = null,
  createdAt,
}: {
  userId?: string;
  organizationId?: string;
  platform: string;
  platformAccountLogin: string;
  status: string;
  integrationType?: string;
  githubConnectionRole?: 'workflow' | 'agent_only' | null;
  platformInstallationId?: string | null;
  githubInstallationId?: string;
  suspendedAt?: string | null;
  authInvalidAt?: string | null;
  githubDisconnectedAt?: string | null;
  createdAt?: string;
}) {
  await db.insert(platform_integrations).values({
    ...(createdAt === undefined ? {} : { created_at: createdAt }),
    owned_by_user_id: userId ?? null,
    owned_by_organization_id: organizationId ?? null,
    platform,
    integration_type: integrationType,
    platform_installation_id:
      platformInstallationId === undefined
        ? `${platform}-${crypto.randomUUID()}`
        : platformInstallationId,
    platform_account_login: platformAccountLogin,
    repository_access: 'all',
    integration_status: status,
    suspended_at: suspendedAt,
    auth_invalid_at: authInvalidAt,
    ...(platform === PLATFORM.GITHUB
      ? {
          github_disconnected_at: githubDisconnectedAt,
          github_connection_role:
            githubConnectionRole === undefined ? 'workflow' : githubConnectionRole,
          ...(githubInstallationId === undefined
            ? {}
            : { github_installation_id: githubInstallationId }),
        }
      : {}),
    metadata: { access_token: 'secret-token' },
  });
}
