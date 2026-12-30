jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => {
  const actual = jest.requireActual<typeof OrganizationAuditLogsModule>(
    '@kilocode/web-shared/lib/organizations/organization-audit-logs'
  );
  return {
    ...actual,
    createAuditLog: jest.fn(actual.createAuditLog),
    createAuditLogs: jest.fn(actual.createAuditLogs),
  };
});

jest.mock('@workos-inc/node', () => {
  const mockWorkOSInstance = {
    organizations: {
      getOrganization: jest.fn(),
      getOrganizationByExternalId: jest.fn(),
      createOrganization: jest.fn(),
      deleteOrganization: jest.fn(),
    },
    sso: {
      listConnections: jest.fn(),
    },
    adminPortal: { generateLink: jest.fn() },
  };

  return {
    WorkOS: jest.fn(() => mockWorkOSInstance),
    GenerateLinkIntent: {
      SSO: 'sso',
      DSync: 'dsync',
      DomainVerification: 'domain-verification',
    },
    OrganizationDomainState: { Verified: 'verified', Pending: 'pending', Unverified: 'unverified' },
    mockWorkOSInstance,
  };
});

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { and, eq, inArray } from 'drizzle-orm';

import {
  admin_action_audit_logs,
  kilocode_users,
  organization_audit_logs,
  organization_memberships,
  organization_sso_domains,
  organizations,
  support_access_grants,
  uts_web_authority_versions,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { normalizeSsoDomain } from '@kilocode/web-shared/lib/organizations/company-domain';
import {
  createAuditLog,
  createAuditLogs,
} from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type * as OrganizationAuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { UTS_SSO_MAX_VERIFIED_DOMAINS } from '@kilocode/uts-contracts';
import {
  WorkOsOrganizationLinkError,
  linkWorkOsOrganization,
} from '@/lib/organizations/workos-organization-link';
import {
  invalidateAllOrganizationSsoStatus,
  readOrganizationSsoStatus,
} from '@/lib/organizations/sso-status';
import { invalidateAllSsoDiscoveryWorkosFallback } from '@/lib/auth/sso-discovery-workos-fallback';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { organizationSsoRouter } from './organization-sso-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ sso: organizationSsoRouter }),
});

const { mockWorkOSInstance } = jest.requireMock('@workos-inc/node') as {
  mockWorkOSInstance: {
    organizations: {
      getOrganization: jest.Mock;
      getOrganizationByExternalId: jest.Mock;
      createOrganization: jest.Mock;
      deleteOrganization: jest.Mock;
    };
    sso: {
      listConnections: jest.Mock;
    };
    adminPortal: { generateLink: jest.Mock };
  };
};

const getOrganization = mockWorkOSInstance.organizations.getOrganization;
const getOrganizationByExternalId = mockWorkOSInstance.organizations.getOrganizationByExternalId;
const createWorkOSOrganization = mockWorkOSInstance.organizations.createOrganization;
const deleteOrganization = mockWorkOSInstance.organizations.deleteOrganization;
const listConnections = mockWorkOSInstance.sso.listConnections;
const generateAdminPortalLink = mockWorkOSInstance.adminPortal.generateLink;

describe('organization SSO router', () => {
  let admin: User;
  let sameDomainUser: User;
  let organization: Organization;

  beforeEach(() => {
    invalidateAllOrganizationSsoStatus();
    invalidateAllSsoDiscoveryWorkosFallback();
  });

  beforeAll(async () => {
    admin = await insertTestUser({
      google_user_email: 'sso-admin@admin.example.com',
      is_admin: true,
    });
    sameDomainUser = await insertTestUser({
      google_user_email: 'member@example.com',
      api_token_pepper: 'old-api-pepper',
      web_session_pepper: 'old-web-pepper',
    });
    organization = await createOrganization('SSO Router Organization', admin.id);
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  const createdOrganizationIds: string[] = [];
  const createdUserIds: string[] = [];

  async function createEligibleDomainAdmin(domain: string) {
    const user = await insertTestUser({
      google_user_email: `sso-domain-owner-${crypto.randomUUID()}@${domain}`,
      is_admin: true,
    });
    createdUserIds.push(user.id);
    return user;
  }

  type SsoSessionCallerOptions = SessionCallerForRouterOptions & {
    browserSso?: { ssoOrganizationId?: string };
  };

  async function createSsoSessionCaller(userId: string, ssoOrganizationId: string) {
    const options: SsoSessionCallerOptions = {
      browserSso: { ssoOrganizationId },
    };
    return createSessionCallerForRouter(testRouter, userId, options);
  }

  async function createSsoOrganization(name: string, ssoDomain: string | null, addCreator = true) {
    const created = await createOrganization(name, admin.id, addCreator);
    createdOrganizationIds.push(created.id);
    if (ssoDomain) {
      await db.insert(organization_sso_domains).values({
        organization_id: created.id,
        domain: ssoDomain,
      });
    }
    return created;
  }

  async function readOrganizationAuthorityVersion(organizationId: string) {
    const [row] = await db
      .select({ source_version: uts_web_authority_versions.source_version })
      .from(uts_web_authority_versions)
      .where(
        and(
          eq(uts_web_authority_versions.stream, 'organization'),
          eq(uts_web_authority_versions.subject, organizationId)
        )
      );
    return row?.source_version ?? null;
  }

  async function readSsoDomains(organizationId: string) {
    const rows = await db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organizationId))
      .orderBy(organization_sso_domains.domain);
    return rows.map(row => row.domain);
  }

  async function readDomainAudits(organizationId: string) {
    return db
      .select({
        action: organization_audit_logs.action,
        actor_id: organization_audit_logs.actor_id,
        message: organization_audit_logs.message,
      })
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organizationId));
  }

  afterAll(async () => {
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(inArray(organizations.id, createdOrganizationIds));
    for (const organizationId of createdOrganizationIds) {
      await db
        .delete(uts_web_authority_versions)
        .where(
          and(
            eq(uts_web_authority_versions.stream, 'organization'),
            eq(uts_web_authority_versions.subject, organizationId)
          )
        );
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.target_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
    if (createdUserIds.length > 0) {
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.kilo_user_id, createdUserIds));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    }
  });

  test('does not eagerly rotate same-domain credentials when SSO is enabled', async () => {
    const owner = await createEligibleDomainAdmin('example.com');
    const target = await createSsoOrganization('Rotation Check Organization', null, false);
    await db.insert(organization_memberships).values({
      organization_id: target.id,
      kilo_user_id: owner.id,
      role: 'owner',
    });
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await caller.organizations.sso.addSsoDomain({
      organizationId: target.id,
      domain: 'example.com',
    });

    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, sameDomainUser.id),
    });

    expect(updatedUser?.api_token_pepper).toBe('old-api-pepper');
    expect(updatedUser?.web_session_pepper).toBe('old-web-pepper');
  });

  describe('getConfig', () => {
    const callers: User[] = [];

    async function createCallerWithRole(role: 'member' | 'admin' | 'owner') {
      const user = await insertTestUser({
        google_user_email: `sso-read-${role}-${crypto.randomUUID()}@example.com`,
      });
      callers.push(user);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        role,
      });
      return createCallerForRouter(testRouter, user.id);
    }

    afterAll(async () => {
      for (const user of callers) {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, user.id));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    });

    beforeEach(() => {
      getOrganizationByExternalId.mockReset();
      listConnections.mockReset();
      listConnections.mockResolvedValue({ data: [{ id: 'connection_read' }] });
      getOrganizationByExternalId.mockResolvedValue({
        object: 'organization',
        id: 'workos_org_read',
        name: 'Read SSO Organization',
        allowProfilesOutsideOrganization: false,
        domains: [
          {
            object: 'organization_domain',
            id: 'workos_org_domain_read',
            domain: 'read-sso.test',
            organizationId: 'workos_org_read',
            state: 'verified',
            verificationToken: 'domain-verification-token',
            verificationStrategy: 'dns',
            verificationPrefix: 'workos-verify',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        stripeCustomerId: 'cus_read_sso',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        externalId: organization.id,
        metadata: {
          createdById: 'sso-config-creator',
          createdByEmail: 'sso-config-creator@example.com',
        },
      });
    });

    test('returns the status summary to an organization member', async () => {
      const caller = await createCallerWithRole('member');

      const result = await caller.organizations.sso.getConfig({
        organizationId: organization.id,
      });

      expect(result).toEqual({
        kind: 'status',
        isDomainVerified: true,
        hasConnection: true,
        domain: 'read-sso.test',
      });
      expect(JSON.stringify(result)).not.toContain('workos_org_read');
      expect(JSON.stringify(result)).not.toContain('cus_read_sso');
      expect(JSON.stringify(result)).not.toContain('domain-verification-token');
      expect(JSON.stringify(result)).not.toContain('sso-config-creator');
    });

    test('returns the provider configuration to an organization owner', async () => {
      const caller = await createCallerWithRole('owner');

      const result = await caller.organizations.sso.getConfig({
        organizationId: organization.id,
      });

      expect(result).toEqual({
        kind: 'configuration',
        isDomainVerified: true,
        hasConnection: true,
        domain: 'read-sso.test',
        workosOrganization: {
          id: 'workos_org_read',
          name: 'Read SSO Organization',
          domains: [{ domain: 'read-sso.test', state: 'verified' }],
        },
      });
    });

    test('returns the provider configuration to an organization admin', async () => {
      const caller = await createCallerWithRole('admin');

      const result = await caller.organizations.sso.getConfig({
        organizationId: organization.id,
      });

      expect(result).toEqual({
        kind: 'configuration',
        isDomainVerified: true,
        hasConnection: true,
        domain: 'read-sso.test',
        workosOrganization: {
          id: 'workos_org_read',
          name: 'Read SSO Organization',
          domains: [{ domain: 'read-sso.test', state: 'verified' }],
        },
      });
    });

    test('requests one connection and serves repeated reads from cache', async () => {
      const caller = await createCallerWithRole('member');

      await caller.organizations.sso.getConfig({ organizationId: organization.id });
      await caller.organizations.sso.getConfig({ organizationId: organization.id });

      expect(getOrganizationByExternalId).toHaveBeenCalledTimes(1);
      expect(listConnections).toHaveBeenCalledTimes(1);
      expect(listConnections).toHaveBeenCalledWith({
        organizationId: 'workos_org_read',
        limit: 1,
      });
    });

    test('denies a Kilo admin outside the organization without a support grant', async () => {
      const kiloAdmin = await insertTestUser({
        google_user_email: `sso-read-kilo-admin-${crypto.randomUUID()}@example.com`,
        is_admin: true,
      });
      callers.push(kiloAdmin);
      const caller = await createSessionCallerForRouter(testRouter, kiloAdmin.id);

      await expect(
        caller.organizations.sso.getConfig({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
      });
    });

    test('returns false when the organization has no WorkOS configuration', async () => {
      const caller = await createCallerWithRole('member');
      getOrganizationByExternalId.mockResolvedValue(null);

      await expect(
        caller.organizations.sso.getConfig({ organizationId: organization.id })
      ).resolves.toBe(false);
      expect(listConnections).not.toHaveBeenCalled();
    });

    test('returns the provider configuration to an active support read', async () => {
      const staff = await insertTestUser({
        google_user_email: `sso-read-support-${crypto.randomUUID()}@example.com`,
        is_admin: true,
      });
      callers.push(staff);
      const now = new Date();
      const grant = await db
        .insert(support_access_grants)
        .values({
          actor_kilo_user_id: staff.id,
          organization_id: organization.id,
          action_class: 'support_read',
          status: 'active',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        })
        .returning({ id: support_access_grants.id });
      try {
        const caller = await createSessionCallerForRouter(testRouter, staff.id);

        const result = await caller.organizations.sso.getConfig({
          organizationId: organization.id,
        });

        expect(result).toEqual({
          kind: 'configuration',
          isDomainVerified: true,
          hasConnection: true,
          domain: 'read-sso.test',
          workosOrganization: {
            id: 'workos_org_read',
            name: 'Read SSO Organization',
            domains: [{ domain: 'read-sso.test', state: 'verified' }],
          },
        });
      } finally {
        await db.delete(support_access_grants).where(eq(support_access_grants.id, grant[0].id));
      }
    });

    test('names the verified domain in the summary when several are configured', async () => {
      const caller = await createCallerWithRole('member');
      const verifiedDomain = {
        object: 'organization_domain',
        id: 'workos_org_domain_read',
        domain: 'read-sso.test',
        organizationId: 'workos_org_read',
        state: 'verified',
        verificationStrategy: 'dns',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      getOrganizationByExternalId.mockResolvedValue({
        object: 'organization',
        id: 'workos_org_read',
        name: 'Read SSO Organization',
        allowProfilesOutsideOrganization: false,
        domains: [
          {
            ...verifiedDomain,
            id: 'workos_org_domain_pending',
            domain: 'pending-sso.test',
            state: 'pending',
          },
          verifiedDomain,
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        externalId: organization.id,
        metadata: {},
      });

      await expect(
        caller.organizations.sso.getConfig({ organizationId: organization.id })
      ).resolves.toEqual({
        kind: 'status',
        isDomainVerified: true,
        hasConnection: true,
        domain: 'read-sso.test',
      });
    });
  });

  describe('createConfig', () => {
    beforeEach(() => {
      getOrganizationByExternalId.mockReset();
      createWorkOSOrganization.mockReset();
      listConnections.mockReset();
      getOrganizationByExternalId.mockResolvedValue(null);
    });

    test('returns only the identifier of the created WorkOS organization', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Created SSO Organization', null);
      // The provider object carries `Date` timestamps, which plain tRPC JSON
      // cannot carry as `Date`. Returning the object would hand the client a
      // type the wire does not match, so the procedure returns the id alone.
      createWorkOSOrganization.mockResolvedValue({
        object: 'organization',
        id: 'workos-created-organization',
        name: 'Created SSO Organization',
        allowProfilesOutsideOrganization: false,
        domains: [],
        externalId: target.id,
        metadata: {},
        createdAt: new Date('2026-11-05T17:34:30.901Z'),
        updatedAt: new Date('2026-11-05T17:34:30.901Z'),
      });

      await expect(
        caller.organizations.sso.createConfig({ organizationId: target.id })
      ).resolves.toEqual({ id: 'workos-created-organization' });

      const [linked] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(linked.external_org_id).toBe('workos-created-organization');
    });

    test('refuses when the organization is already linked to another WorkOS organization', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Already Linked Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: 'workos-org-existing' })
        .where(eq(organizations.id, target.id));

      await expect(
        caller.organizations.sso.createConfig({ organizationId: target.id })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Organization is already linked to WorkOS organization workos-org-existing',
      });
      expect(createWorkOSOrganization).not.toHaveBeenCalled();
    });

    test('invalidates cached SSO status when creating the provider rejects locally', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Created Provider Failure Organization', null);
      getOrganizationByExternalId.mockResolvedValueOnce(null);
      await expect(caller.organizations.sso.getConfig({ organizationId: target.id })).resolves.toBe(
        false
      );

      deleteOrganization.mockReset();
      createWorkOSOrganization.mockRejectedValue(new Error('provider request timed out'));

      await expect(
        caller.organizations.sso.createConfig({ organizationId: target.id })
      ).rejects.toThrow('provider request timed out');
      expect(deleteOrganization).not.toHaveBeenCalled();

      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_after_local_failure',
        externalId: target.id,
        name: 'WorkOS Organization After Local Failure',
        domains: [],
      });
      listConnections.mockResolvedValue({ data: [] });
      await expect(
        caller.organizations.sso.getConfig({ organizationId: target.id })
      ).resolves.toMatchObject({ hasConnection: false });
    });

    test('invalidates cached SSO status when link cleanup fails after creating the provider', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Created Cleanup Failure Organization', null);
      getOrganizationByExternalId.mockResolvedValueOnce(null);
      await expect(caller.organizations.sso.getConfig({ organizationId: target.id })).resolves.toBe(
        false
      );

      createWorkOSOrganization.mockResolvedValue({
        id: 'workos-created-cleanup-failure',
        name: 'Created Cleanup Failure Organization',
        domains: [],
        externalId: target.id,
      });
      deleteOrganization.mockReset();
      deleteOrganization.mockRejectedValue(new Error('cleanup delete failed'));
      listConnections.mockResolvedValue({ data: [{ id: 'connection_after_failure' }] });
      const transaction = jest
        .spyOn(db, 'transaction')
        .mockRejectedValueOnce(new Error('database unavailable'));
      try {
        await expect(
          caller.organizations.sso.createConfig({ organizationId: target.id })
        ).rejects.toThrow('database unavailable');
      } finally {
        transaction.mockRestore();
      }

      expect(deleteOrganization).toHaveBeenCalledWith('workos-created-cleanup-failure');

      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_after_failure',
        externalId: target.id,
        name: 'WorkOS Organization After Failure',
        domains: [],
      });
      await expect(
        caller.organizations.sso.getConfig({ organizationId: target.id })
      ).resolves.toMatchObject({ hasConnection: true });
      expect(listConnections).toHaveBeenCalledWith({
        organizationId: 'workos_org_after_failure',
        limit: 1,
      });
    });
  });

  describe('linkWorkOsOrganization', () => {
    beforeEach(() => {
      getOrganizationByExternalId.mockReset();
      listConnections.mockReset();
    });

    test('invalidates cached SSO status when it links the organization', async () => {
      const target = await createSsoOrganization('Linked Cache Organization', null);
      const workosOrgId = `workos_org_${crypto.randomUUID()}`;
      getOrganizationByExternalId.mockResolvedValue({
        id: workosOrgId,
        externalId: target.id,
        name: 'Linked Cache WorkOS Organization',
        domains: [],
      });
      listConnections.mockResolvedValue({ data: [] });

      await readOrganizationSsoStatus(target.id);
      await linkWorkOsOrganization(target.id, workosOrgId);
      await readOrganizationSsoStatus(target.id);

      expect(getOrganizationByExternalId).toHaveBeenCalledTimes(2);
    });

    test('refuses to replace a different WorkOS organization link', async () => {
      const target = await createSsoOrganization('Linked Elsewhere Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: 'workos-org-first' })
        .where(eq(organizations.id, target.id));

      await expect(linkWorkOsOrganization(target.id, 'workos-org-second')).rejects.toBeInstanceOf(
        WorkOsOrganizationLinkError
      );

      const [row] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(row.external_org_id).toBe('workos-org-first');
    });
  });

  describe('generateAdminPortalLink', () => {
    beforeEach(() => {
      getOrganizationByExternalId.mockReset();
      generateAdminPortalLink.mockReset();
    });

    test('generates a directory-sync admin portal link', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_dsync',
        externalId: organization.id,
        domains: [],
      });
      generateAdminPortalLink.mockResolvedValue({ link: 'https://admin.workos.test/dsync' });

      await expect(
        caller.organizations.sso.generateAdminPortalLink({
          organizationId: organization.id,
          linkType: 'dsync',
        })
      ).resolves.toEqual({ link: 'https://admin.workos.test/dsync' });

      expect(generateAdminPortalLink).toHaveBeenCalledWith({
        organization: 'workos_org_dsync',
        intent: 'dsync',
      });
    });
  });

  describe('deleteConfig', () => {
    async function readAdminActions(organizationId: string) {
      return db
        .select({
          action: admin_action_audit_logs.action,
          metadata: admin_action_audit_logs.metadata,
        })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.action, 'organization.sso.config.delete'),
            eq(admin_action_audit_logs.target_id, organizationId),
            eq(admin_action_audit_logs.outcome, 'success')
          )
        );
    }

    beforeEach(() => {
      getOrganizationByExternalId.mockReset();
      getOrganization.mockReset();
      deleteOrganization.mockReset();
      listConnections.mockReset();
      getOrganizationByExternalId.mockResolvedValue(null);
      getOrganization.mockRejectedValue(
        Object.assign(new Error('WorkOS organization not found'), { status: 404 })
      );
      deleteOrganization.mockResolvedValue({});
    });

    test('releases the SSO domain together with the WorkOS configuration', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Deleted SSO Organization', 'deleted-sso.test');
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_deleted',
        externalId: target.id,
        domains: [],
      });
      await db
        .update(organizations)
        .set({ external_org_id: 'workos_org_deleted' })
        .where(eq(organizations.id, target.id));

      await caller.organizations.sso.deleteConfig({ organizationId: target.id });

      expect(deleteOrganization).toHaveBeenCalledWith('workos_org_deleted');
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      const [unlinked] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(unlinked.external_org_id).toBeNull();
      await expect(readDomainAudits(target.id)).resolves.toEqual([
        {
          action: 'organization.sso.remove_domain',
          actor_id: admin.id,
          message: 'Removed SSO domain deleted-sso.test',
        },
      ]);
      await expect(readAdminActions(target.id)).resolves.toEqual([
        {
          action: 'organization.sso.config.delete',
          metadata: {
            workosOrganizationId: 'workos_org_deleted',
          },
        },
      ]);
      await expect(resolveSsoAuthorityForDomain('deleted-sso.test')).resolves.toEqual({
        status: 'not_required',
        domain: 'deleted-sso.test',
      });
    });

    test('removes a WorkOS configuration that has no recorded domain', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('WorkOS Only Organization', null);
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_only',
        externalId: target.id,
        domains: [],
      });

      await caller.organizations.sso.deleteConfig({ organizationId: target.id });

      expect(deleteOrganization).toHaveBeenCalledWith('workos_org_only');
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      await expect(readDomainAudits(target.id)).resolves.toEqual([]);
      await expect(readAdminActions(target.id)).resolves.toEqual([
        {
          action: 'organization.sso.config.delete',
          metadata: { workosOrganizationId: 'workos_org_only' },
        },
      ]);
    });

    test('lets another organization claim the released domain', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const released = await createSsoOrganization('Released Domain Organization', 'released.test');
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_released',
        externalId: released.id,
        domains: [],
      });
      const claimantOwner = await createEligibleDomainAdmin('released.test');
      const claimant = await createSsoOrganization('Claiming Organization', null, false);
      await db.insert(organization_memberships).values({
        organization_id: claimant.id,
        kilo_user_id: claimantOwner.id,
        role: 'owner',
      });
      const claimantCaller = await createSessionCallerForRouter(testRouter, claimantOwner.id);

      await caller.organizations.sso.deleteConfig({ organizationId: released.id });
      await claimantCaller.organizations.sso.addSsoDomain({
        organizationId: claimant.id,
        domain: 'released.test',
      });

      await expect(readSsoDomains(claimant.id)).resolves.toEqual(['released.test']);
      await expect(resolveSsoAuthorityForDomain('released.test')).resolves.toEqual({
        status: 'required',
        domain: 'released.test',
        sourceOrganizationId: claimant.id,
        workosOrganizationId: null,
      });
    });

    test('leaves the SSO state unchanged when the WorkOS deletion fails', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization(
        'WorkOS Failure Organization',
        'workos-failure.test'
      );
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_failure',
        externalId: target.id,
        domains: [],
      });
      deleteOrganization.mockRejectedValue(new Error('WorkOS is unavailable'));

      await expect(
        caller.organizations.sso.deleteConfig({ organizationId: target.id })
      ).rejects.toThrow('WorkOS is unavailable');

      await expect(readSsoDomains(target.id)).resolves.toEqual(['workos-failure.test']);
      await expect(readDomainAudits(target.id)).resolves.toEqual([]);
      await expect(readAdminActions(target.id)).resolves.toEqual([]);
    });

    test('invalidates cached SSO status when local cleanup fails after the remote delete', async () => {
      const target = await createSsoOrganization('Delete Cache Invalidation Organization', null);
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_cache_delete',
        externalId: target.id,
        domains: [],
      });
      listConnections.mockResolvedValue({ data: [] });
      await caller.organizations.sso.getConfig({ organizationId: target.id });

      const transaction = jest
        .spyOn(db, 'transaction')
        .mockRejectedValueOnce(new Error('database unavailable'));
      try {
        await expect(
          caller.organizations.sso.deleteConfig({ organizationId: target.id })
        ).rejects.toThrow('database unavailable');
      } finally {
        transaction.mockRestore();
      }

      getOrganizationByExternalId.mockResolvedValue(null);
      await expect(caller.organizations.sso.getConfig({ organizationId: target.id })).resolves.toBe(
        false
      );
    });

    test('records the WorkOS deletion when a later step fails, and names it in the failure row', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Partial Delete Organization', 'partial.test');
      getOrganizationByExternalId.mockResolvedValue({
        id: 'workos_org_partial',
        externalId: target.id,
        domains: [],
      });
      const transaction = jest
        .spyOn(db, 'transaction')
        .mockRejectedValueOnce(new Error('database unavailable'));

      try {
        await expect(
          caller.organizations.sso.deleteConfig({ organizationId: target.id })
        ).rejects.toThrow('database unavailable');
      } finally {
        transaction.mockRestore();
      }

      expect(deleteOrganization).toHaveBeenCalledWith('workos_org_partial');
      await expect(readSsoDomains(target.id)).resolves.toEqual(['partial.test']);
      const rows = await db
        .select({
          outcome: admin_action_audit_logs.outcome,
          metadata: admin_action_audit_logs.metadata,
        })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.action, 'organization.sso.config.delete'),
            eq(admin_action_audit_logs.target_id, target.id)
          )
        );
      expect(rows).toEqual(
        expect.arrayContaining([
          { outcome: 'success', metadata: { workosOrganizationId: 'workos_org_partial' } },
          {
            outcome: 'failure',
            metadata: {
              workosOrganizationId: 'workos_org_partial',
              externalDeleted: true,
              errorCode: 'INTERNAL_SERVER_ERROR',
            },
          },
        ])
      );
      expect(rows).toHaveLength(2);
    });

    test('clears a stale local binding whose WorkOS organization no longer exists', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const workosOrgId = `workos_org_${crypto.randomUUID()}`;
      const target = await createSsoOrganization('Stale Binding Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: workosOrgId })
        .where(eq(organizations.id, target.id));

      await caller.organizations.sso.deleteConfig({ organizationId: target.id });

      expect(deleteOrganization).not.toHaveBeenCalled();
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      const [cleared] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(cleared?.external_org_id).toBeNull();
      await expect(readAdminActions(target.id)).resolves.toEqual([
        { action: 'organization.sso.config.delete', metadata: null },
      ]);
    });

    test('keeps the binding when the provider still maps it to this organization', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const workosOrgId = `workos_org_${crypto.randomUUID()}`;
      const target = await createSsoOrganization('Racy Binding Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: workosOrgId })
        .where(eq(organizations.id, target.id));
      // The unlocked read above missed a provider record a concurrent move created meanwhile.
      getOrganization.mockResolvedValue({ id: workosOrgId, externalId: target.id });

      await expect(
        caller.organizations.sso.deleteConfig({ organizationId: target.id })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

      expect(getOrganization).toHaveBeenCalledWith(workosOrgId);
      const [kept] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(kept?.external_org_id).toBe(workosOrgId);
    });

    test('clears the binding when the provider names another organization', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const workosOrgId = `workos_org_${crypto.randomUUID()}`;
      const target = await createSsoOrganization('Rebound Binding Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: workosOrgId })
        .where(eq(organizations.id, target.id));
      getOrganization.mockResolvedValue({ id: workosOrgId, externalId: crypto.randomUUID() });

      await caller.organizations.sso.deleteConfig({ organizationId: target.id });

      const [cleared] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(cleared?.external_org_id).toBeNull();
    });

    test('keeps a stale binding that a directory still uses', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const workosOrgId = `workos_org_${crypto.randomUUID()}`;
      const target = await createSsoOrganization('Directory Binding Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: workosOrgId, directory_id: `directory_${crypto.randomUUID()}` })
        .where(eq(organizations.id, target.id));

      await expect(
        caller.organizations.sso.deleteConfig({ organizationId: target.id })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const [kept] = await db
        .select({ external_org_id: organizations.external_org_id })
        .from(organizations)
        .where(eq(organizations.id, target.id));
      expect(kept?.external_org_id).toBe(workosOrgId);
    });

    test('refuses to delete when the organization has no SSO configuration', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Unconfigured Organization', null);

      await expect(
        caller.organizations.sso.deleteConfig({ organizationId: target.id })
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'SSO configuration not found',
      });

      expect(deleteOrganization).not.toHaveBeenCalled();
      await expect(readDomainAudits(target.id)).resolves.toEqual([]);
    });

    test('batches removal audit logs for multiple released domains in one insert', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Batched Domain Organization', null);
      await db.insert(organization_sso_domains).values([
        { organization_id: target.id, domain: 'c-batch.test' },
        { organization_id: target.id, domain: 'a-batch.test' },
        { organization_id: target.id, domain: 'b-batch.test' },
      ]);
      const createAuditLogMock = jest.mocked(createAuditLog);
      const createAuditLogsMock = jest.mocked(createAuditLogs);
      createAuditLogMock.mockClear();
      createAuditLogsMock.mockClear();

      await caller.organizations.sso.deleteConfig({ organizationId: target.id });

      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      const rows = await db
        .select({
          action: organization_audit_logs.action,
          actor_email: organization_audit_logs.actor_email,
          actor_id: organization_audit_logs.actor_id,
          actor_name: organization_audit_logs.actor_name,
          details: organization_audit_logs.details,
          message: organization_audit_logs.message,
          organization_id: organization_audit_logs.organization_id,
        })
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, target.id));
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            action: 'organization.sso.remove_domain',
            actor_email: admin.google_user_email,
            actor_id: admin.id,
            actor_name: admin.google_user_name,
            details: { id: 'sso.domainRemoved', domain: 'a-batch.test' },
            message: 'Removed SSO domain a-batch.test',
            organization_id: target.id,
          },
          {
            action: 'organization.sso.remove_domain',
            actor_email: admin.google_user_email,
            actor_id: admin.id,
            actor_name: admin.google_user_name,
            details: { id: 'sso.domainRemoved', domain: 'b-batch.test' },
            message: 'Removed SSO domain b-batch.test',
            organization_id: target.id,
          },
          {
            action: 'organization.sso.remove_domain',
            actor_email: admin.google_user_email,
            actor_id: admin.id,
            actor_name: admin.google_user_name,
            details: { id: 'sso.domainRemoved', domain: 'c-batch.test' },
            message: 'Removed SSO domain c-batch.test',
            organization_id: target.id,
          },
        ])
      );
      expect(createAuditLogMock).not.toHaveBeenCalled();
      expect(createAuditLogsMock).toHaveBeenCalledTimes(1);
      const [entries, auditTx] = createAuditLogsMock.mock.calls[0];
      expect(entries).toEqual([
        {
          action: 'organization.sso.remove_domain',
          actor_email: admin.google_user_email,
          actor_id: admin.id,
          actor_name: admin.google_user_name,
          details: { id: 'sso.domainRemoved', domain: 'a-batch.test' },
          message: 'Removed SSO domain a-batch.test',
          organization_id: target.id,
        },
        {
          action: 'organization.sso.remove_domain',
          actor_email: admin.google_user_email,
          actor_id: admin.id,
          actor_name: admin.google_user_name,
          details: { id: 'sso.domainRemoved', domain: 'b-batch.test' },
          message: 'Removed SSO domain b-batch.test',
          organization_id: target.id,
        },
        {
          action: 'organization.sso.remove_domain',
          actor_email: admin.google_user_email,
          actor_id: admin.id,
          actor_name: admin.google_user_name,
          details: { id: 'sso.domainRemoved', domain: 'c-batch.test' },
          message: 'Removed SSO domain c-batch.test',
          organization_id: target.id,
        },
      ]);
      expect(auditTx).toBeDefined();
    });

    test('releases a leftover SSO domain when the WorkOS configuration is already gone', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Leftover Domain Organization', 'leftover.test');

      await caller.organizations.sso.deleteConfig({ organizationId: target.id });

      expect(deleteOrganization).not.toHaveBeenCalled();
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      await expect(readDomainAudits(target.id)).resolves.toEqual([
        {
          action: 'organization.sso.remove_domain',
          actor_id: admin.id,
          message: 'Removed SSO domain leftover.test',
        },
      ]);
      await expect(readAdminActions(target.id)).resolves.toEqual([
        { action: 'organization.sso.config.delete', metadata: null },
      ]);
      await expect(resolveSsoAuthorityForDomain('leftover.test')).resolves.toEqual({
        status: 'not_required',
        domain: 'leftover.test',
      });
    });
  });

  describe('addSsoDomain', () => {
    test('denies a Kilo admin outside the organization without a support grant on add and remove', async () => {
      const staff = await createEligibleDomainAdmin('admin.example.com');
      const existingDomain = `existing-${crypto.randomUUID()}.example.com`;
      const addedDomain = `staff-${crypto.randomUUID()}.example.com`;
      const target = await createSsoOrganization(
        'Staff Denied Domain Organization',
        existingDomain,
        false
      );
      const caller = await createSessionCallerForRouter(testRouter, staff.id);

      await expect(
        caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain: addedDomain })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
      });
      await expect(
        caller.organizations.sso.removeSsoDomain({
          organizationId: target.id,
          domain: existingDomain,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual([existingDomain]);
    });

    test('denies a Kilo admin outside the organization even with an active support_write grant', async () => {
      const staff = await createEligibleDomainAdmin('admin.example.com');
      const existingDomain = `never-existing-${crypto.randomUUID()}.example.com`;
      const addedDomain = `never-add-${crypto.randomUUID()}.example.com`;
      const target = await createSsoOrganization(
        'Support Never Domain Organization',
        existingDomain,
        false
      );
      const now = new Date();
      const [grant] = await db
        .insert(support_access_grants)
        .values({
          actor_kilo_user_id: staff.id,
          organization_id: target.id,
          action_class: 'support_write',
          status: 'active',
          reason: 'attempting support write on never-list SSO domain mutation',
          requested_duration_seconds: 900,
          approved_by_kilo_user_id: admin.id,
          decided_at: now.toISOString(),
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
        })
        .returning({ id: support_access_grants.id });
      try {
        const caller = await createSessionCallerForRouter(testRouter, staff.id);

        await expect(
          caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain: addedDomain })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
        });
        await expect(
          caller.organizations.sso.removeSsoDomain({
            organizationId: target.id,
            domain: existingDomain,
          })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
        });
        await expect(readSsoDomains(target.id)).resolves.toEqual([existingDomain]);
      } finally {
        await db.delete(support_access_grants).where(eq(support_access_grants.id, grant.id));
      }
    });

    test.each(['member', 'billing_manager'] as const)(
      'denies a Kilo admin holding only the %s role in the organization',
      async role => {
        const roleSlug = role.replaceAll('_', '-');
        const existingDomain = `nm-${roleSlug}-${crypto.randomUUID().slice(0, 8)}.example.com`;
        const addedDomain = `nm-add-${roleSlug}-${crypto.randomUUID().slice(0, 8)}.example.com`;
        const staffMember = await createEligibleDomainAdmin(existingDomain);
        const target = await createSsoOrganization(
          `Non-Manage ${role} Domain Organization`,
          existingDomain,
          false
        );
        await db.insert(organization_memberships).values({
          organization_id: target.id,
          kilo_user_id: staffMember.id,
          role,
        });
        const caller = await createSessionCallerForRouter(testRouter, staffMember.id);

        await expect(
          caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain: addedDomain })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        await expect(
          caller.organizations.sso.removeSsoDomain({
            organizationId: target.id,
            domain: existingDomain,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        await expect(readSsoDomains(target.id)).resolves.toEqual([existingDomain]);
      }
    );

    test.each(['owner', 'admin'] as const)(
      'allows an organization %s with Kilo admin authority to add and remove a domain',
      async role => {
        const domain = `manage-${role}-${crypto.randomUUID()}.example.com`;
        const manager = await createEligibleDomainAdmin(domain);
        const target = await createSsoOrganization(
          `Manage ${role} Domain Organization`,
          null,
          false
        );
        await db.insert(organization_memberships).values({
          organization_id: target.id,
          kilo_user_id: manager.id,
          role,
        });
        const caller = await createSessionCallerForRouter(testRouter, manager.id);

        await caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain });
        await expect(readSsoDomains(target.id)).resolves.toEqual([domain]);

        await caller.organizations.sso.removeSsoDomain({ organizationId: target.id, domain });
        await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      }
    );

    test('refuses a domain on a child organization', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const parent = await createSsoOrganization('Domain Parent Organization', null);
      const child = await createSsoOrganization('Domain Child Organization', null);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      await expect(
        caller.organizations.sso.addSsoDomain({
          organizationId: child.id,
          domain: `child-${crypto.randomUUID()}.example.com`,
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Child organizations inherit SSO from their parent',
      });

      await expect(readSsoDomains(child.id)).resolves.toEqual([]);
    });

    test('canonicalizes an IDN claim on add and removes it by its Unicode spelling', async () => {
      const rawDomain = `idn-${crypto.randomUUID()}-münchen.example`;
      const canonicalDomain = normalizeSsoDomain(rawDomain);
      if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
      const owner = await createEligibleDomainAdmin(rawDomain);
      const target = await createSsoOrganization('IDN Domain Organization', null, false);
      await db.insert(organization_memberships).values({
        organization_id: target.id,
        kilo_user_id: owner.id,
        role: 'owner',
      });
      const caller = await createSsoSessionCaller(owner.id, target.id);

      await caller.organizations.sso.addSsoDomain({
        organizationId: target.id,
        domain: rawDomain,
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual([canonicalDomain]);

      await caller.organizations.sso.removeSsoDomain({
        organizationId: target.id,
        domain: rawDomain,
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
    });

    test('removes every stored spelling equivalent to the requested domain', async () => {
      const suffix = crypto.randomUUID();
      const rawDomain = `both-${suffix}-ｅｘａｍｐｌｅ.com`;
      const canonicalDomain = `both-${suffix}-example.com`;
      const owner = await createEligibleDomainAdmin(canonicalDomain);
      const target = await createSsoOrganization(
        'Equivalent Domain Organization',
        rawDomain,
        false
      );
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: target.id, domain: canonicalDomain });
      await db.insert(organization_memberships).values({
        organization_id: target.id,
        kilo_user_id: owner.id,
        role: 'owner',
      });
      const caller = await createSsoSessionCaller(owner.id, target.id);

      await caller.organizations.sso.removeSsoDomain({
        organizationId: target.id,
        domain: canonicalDomain,
      });

      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
    });
  });

  describe('addSsoDomain limits and ownership', () => {
    test('does not add a duplicate canonical row when a legacy spelling already claims the domain', async () => {
      const rawDomain = `legacy-${crypto.randomUUID()}-münchen.example`;
      const canonicalDomain = normalizeSsoDomain(rawDomain);
      if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
      const owner = await createEligibleDomainAdmin(canonicalDomain);
      const target = await createSsoOrganization('Legacy IDN Claim Organization', rawDomain, false);
      await db.insert(organization_memberships).values({
        organization_id: target.id,
        kilo_user_id: owner.id,
        role: 'owner',
      });
      const caller = await createSsoSessionCaller(owner.id, target.id);

      await caller.organizations.sso.addSsoDomain({
        organizationId: target.id,
        domain: canonicalDomain,
      });

      await expect(readSsoDomains(target.id)).resolves.toEqual([rawDomain]);
    });

    test('refuses a domain whose only row belongs to a soft-deleted organization', async () => {
      const domain = `retired-${crypto.randomUUID()}.example.com`;
      const retired = await createSsoOrganization('Retired Domain Organization', domain);
      // A row from the deploy window, before soft delete removed it.
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, retired.id));
      const claimantOwner = await createEligibleDomainAdmin(domain);
      const claimant = await createSsoOrganization('Retired Domain Claimant', null, false);
      await db.insert(organization_memberships).values({
        organization_id: claimant.id,
        kilo_user_id: claimantOwner.id,
        role: 'owner',
      });
      const caller = await createSessionCallerForRouter(testRouter, claimantOwner.id);

      await expect(
        caller.organizations.sso.addSsoDomain({ organizationId: claimant.id, domain })
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      await expect(readSsoDomains(claimant.id)).resolves.toEqual([]);
    });

    test('refuses a domain beyond the UTS cap of 100', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Capped Domain Organization', null);
      const suffix = crypto.randomUUID();
      await db.insert(organization_sso_domains).values(
        Array.from({ length: UTS_SSO_MAX_VERIFIED_DOMAINS }, (_, index) => ({
          organization_id: target.id,
          domain: `domain-${index}-${suffix}.example.com`,
        }))
      );

      await expect(
        caller.organizations.sso.addSsoDomain({
          organizationId: target.id,
          domain: `domain-${UTS_SSO_MAX_VERIFIED_DOMAINS}-${suffix}.example.com`,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: `An organization can claim at most ${UTS_SSO_MAX_VERIFIED_DOMAINS} SSO domains`,
      });
    });
  });

  describe('addSsoDomain on a bound WorkOS organization', () => {
    async function bindWorkosDomain(domain: string, state: string) {
      const owner = await createEligibleDomainAdmin(domain);
      const target = await createSsoOrganization('Bound Domain Organization', null, false);
      await db.insert(organization_memberships).values({
        organization_id: target.id,
        kilo_user_id: owner.id,
        role: 'owner',
      });
      const workosOrganizationId = `workos_org_${crypto.randomUUID()}`;
      await db
        .update(organizations)
        .set({ external_org_id: workosOrganizationId })
        .where(eq(organizations.id, target.id));
      getOrganizationByExternalId.mockResolvedValue({
        object: 'organization',
        id: workosOrganizationId,
        name: 'Bound SSO Organization',
        domains: [{ object: 'organization_domain', domain, state }],
        externalId: target.id,
      });
      listConnections.mockResolvedValue({ data: [], listMetadata: {} });
      return { target, owner };
    }

    beforeEach(() => {
      getOrganizationByExternalId.mockReset();
      listConnections.mockReset();
    });

    test('refuses a domain WorkOS has not verified', async () => {
      const domain = `unverified-${crypto.randomUUID()}.example.com`;
      const { target, owner } = await bindWorkosDomain(domain, 'pending');
      const caller = await createSessionCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Verify the SSO domain before changing sign-in.',
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
    });

    test('refuses domains when the provider names a different WorkOS organization', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const domain = `mismatched-${crypto.randomUUID()}.example.com`;
      const target = await createSsoOrganization('Mismatched Domain Organization', null);
      await db
        .update(organizations)
        .set({ external_org_id: 'workos_app_binding' })
        .where(eq(organizations.id, target.id));
      getOrganizationByExternalId.mockResolvedValue({
        object: 'organization',
        id: 'workos_other_organization',
        name: 'Other SSO Organization',
        domains: [{ object: 'organization_domain', domain, state: 'verified' }],
        externalId: target.id,
      });
      listConnections.mockResolvedValue({ data: [], listMetadata: {} });

      await expect(
        caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'This organization is bound to a different WorkOS SSO organization.',
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
    });

    test('adds a domain WorkOS verified for the bound organization', async () => {
      const domain = `verified-${crypto.randomUUID()}.example.com`;
      const { target, owner } = await bindWorkosDomain(domain, 'verified');
      const caller = await createSessionCallerForRouter(testRouter, owner.id);

      await caller.organizations.sso.addSsoDomain({ organizationId: target.id, domain });

      await expect(readSsoDomains(target.id)).resolves.toEqual([domain]);
    });

    test('accepts a WorkOS verified domain in Unicode form for its canonical A-label', async () => {
      const rawDomain = `idn-${crypto.randomUUID()}-münchen.example`;
      const canonicalDomain = normalizeSsoDomain(rawDomain);
      if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
      const { target, owner } = await bindWorkosDomain(rawDomain, 'verified');
      const caller = await createSessionCallerForRouter(testRouter, owner.id);

      await caller.organizations.sso.addSsoDomain({
        organizationId: target.id,
        domain: canonicalDomain,
      });

      await expect(readSsoDomains(target.id)).resolves.toEqual([canonicalDomain]);
    });
  });

  describe('removeSsoDomain', () => {
    test('advances the organization authority version on a domain add and again on remove', async () => {
      const owner = await createEligibleDomainAdmin('authority-bump.test');
      const target = await createSsoOrganization('Authority Version Organization', null, false);
      await db.insert(organization_memberships).values({
        organization_id: target.id,
        kilo_user_id: owner.id,
        role: 'owner',
      });
      const caller = await createSessionCallerForRouter(testRouter, owner.id);
      await expect(readOrganizationAuthorityVersion(target.id)).resolves.toBeNull();

      await caller.organizations.sso.addSsoDomain({
        organizationId: target.id,
        domain: 'authority-bump.test',
      });
      const afterAdd = await readOrganizationAuthorityVersion(target.id);
      if (afterAdd === null) throw new Error('expected an organization authority version');
      expect(afterAdd).toBeGreaterThan(0);

      await caller.organizations.sso.removeSsoDomain({
        organizationId: target.id,
        domain: 'authority-bump.test',
      });
      await expect(readOrganizationAuthorityVersion(target.id)).resolves.toBeGreaterThan(afterAdd);
    });

    test('releases the recorded domain and lets another organization claim it', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Cleared Domain Organization', 'cleared.test');

      await caller.organizations.sso.removeSsoDomain({
        organizationId: target.id,
        domain: 'cleared.test',
      });

      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      await expect(readDomainAudits(target.id)).resolves.toEqual([
        {
          action: 'organization.sso.remove_domain',
          actor_id: admin.id,
          message: 'Removed SSO domain cleared.test',
        },
      ]);
      await expect(resolveSsoAuthorityForDomain('cleared.test')).resolves.toEqual({
        status: 'not_required',
        domain: 'cleared.test',
      });
    });

    test('writes nothing when the organization records no domain', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Empty Domain Organization', null);

      await caller.organizations.sso.removeSsoDomain({
        organizationId: target.id,
        domain: 'empty.test',
      });

      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      await expect(readDomainAudits(target.id)).resolves.toEqual([]);
    });

    test('removes a backfilled value that fails domain validation', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Legacy Domain Organization', null);
      await db.insert(organization_sso_domains).values({
        organization_id: target.id,
        domain: 'not a domain',
      });

      await caller.organizations.sso.removeSsoDomain({
        organizationId: target.id,
        domain: 'Not A Domain',
      });

      await expect(readSsoDomains(target.id)).resolves.toEqual([]);
      await expect(readDomainAudits(target.id)).resolves.toEqual([
        {
          action: 'organization.sso.remove_domain',
          actor_id: admin.id,
          message: 'Removed SSO domain not a domain',
        },
      ]);
    });

    test('rejects enabling SSO when an existing non-bot member is outside the new domain, while allowing widening an already-enforced org', async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const target = await createSsoOrganization('Domain Closed SSO Org', null);
      const externalUser = await insertTestUser({
        google_user_email: 'contractor@external.test',
        is_bot: false,
      });
      const botUser = await insertTestUser({
        google_user_email: 'service@bot.internal',
        is_bot: true,
      });
      await db.insert(organization_memberships).values([
        { organization_id: target.id, kilo_user_id: externalUser.id, role: 'member' },
        { organization_id: target.id, kilo_user_id: botUser.id, role: 'member' },
      ]);

      await expect(
        caller.organizations.sso.addSsoDomain({
          organizationId: target.id,
          domain: 'admin.example.com',
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining('contractor@external.test'),
      });

      // Removing the external human (while keeping the bot) allows enabling SSO.
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, target.id),
            eq(organization_memberships.kilo_user_id, externalUser.id)
          )
        );
      await caller.organizations.sso.addSsoDomain({
        organizationId: target.id,
        domain: 'admin.example.com',
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual(['admin.example.com']);

      // Re-inserting an existing mismatched row (simulating pre-backfill legacy state):
      // adding a second SSO domain widens the allowed set and remains permitted.
      await db
        .insert(organization_memberships)
        .values({ organization_id: target.id, kilo_user_id: externalUser.id, role: 'member' });
      await caller.organizations.sso.addSsoDomain({
        organizationId: target.id,
        domain: 'external.test',
      });
      await expect(readSsoDomains(target.id)).resolves.toEqual([
        'admin.example.com',
        'external.test',
      ]);

      // Narrowing back to admin.example.com while contractor@external.test is still a member fails.
      await expect(
        caller.organizations.sso.removeSsoDomain({
          organizationId: target.id,
          domain: 'external.test',
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining('contractor@external.test'),
      });
    });
  });
});
