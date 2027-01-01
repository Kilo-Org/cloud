import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createSessionCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { appShellProceduresRouter } from '@/routers/app-shell-procedures-router';
import { organizationsRouter } from './organization-router';
import { KILO_API_MCP_CALL_SCOPE } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  organization_audit_logs,
  organization_invitations,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createOrganization,
  addUserToOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import type { User, Organization } from '@kilocode/db/schema';
import { renameAnthropicUserProfile } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/api';
import * as creditExpiration from '@kilocode/web-shared/lib/creditExpiration';

const testRouter = createTRPCRouter({ organizations: organizationsRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/api', () => ({
  renameAnthropicUserProfile: jest.fn().mockResolvedValue(undefined),
}));

const mockIsClaudeOperatorConfigured = jest.fn(() => true);
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  isClaudeOperatorConfigured: () => mockIsClaudeOperatorConfigured(),
}));

jest.mock('@kilocode/web-shared/lib/creditExpiration', () => ({
  __esModule: true,
  ...jest.requireActual('@kilocode/web-shared/lib/creditExpiration'),
}));

jest.mock('@/lib/organizations/organization-billing', () => ({
  getOrCreateStripeCustomerIdForOrganization: jest.fn().mockResolvedValue('cus_test_child_org'),
}));

const mockScheduleGitForgeAutoEnroll = jest.fn().mockResolvedValue(undefined);
jest.mock('@/lib/integrations/platforms/git-forge-auto-enroll', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/git-forge-auto-enroll'),
  scheduleGitForgeAutoEnroll: (...args: unknown[]) => mockScheduleGitForgeAutoEnroll(...args),
}));

// Test users and organization will be created dynamically
let regularUser: User;
let adminUser: User;
let memberUser: User;
let nonMemberUser: User;
let testOrganization: Organization;

describe('organizations trpc router', () => {
  beforeAll(async () => {
    // Create test users using the helper function
    regularUser = await insertTestUser({
      google_user_email: 'regular-org@example.com',
      google_user_name: 'Regular Org User',
      is_admin: false,
    });

    adminUser = await insertTestUser({
      google_user_email: 'admin-org@admin.example.com',
      google_user_name: 'Admin Org User',
      is_admin: true,
    });

    memberUser = await insertTestUser({
      google_user_email: 'member-org@example.com',
      google_user_name: 'Member Org User',
      is_admin: false,
    });

    nonMemberUser = await insertTestUser({
      google_user_email: 'non-member-org@example.com',
      google_user_name: 'Non Member Org User',
      is_admin: false,
    });

    // Create test organization using the CRUD method
    testOrganization = await createOrganization('Test Organization', regularUser.id);

    // Set organization balance using direct DB update (since there's no CRUD method for this)
    await db
      .update(organizations)
      .set({
        total_microdollars_acquired: 1000000, // $1.00 in microdollars
        stripe_customer_id: 'cus_test_org',
      })
      .where(eq(organizations.id, testOrganization.id));

    // Add member user to organization using CRUD method
    await addUserToOrganization(testOrganization.id, memberUser.id, 'member');
  });

  afterAll(async () => {
    // Clean up test data - organizations cleanup will cascade to memberships
    await db.delete(organizations).where(eq(organizations.id, testOrganization.id));
  });

  describe('get procedure', () => {
    it.each(['owner', 'member'] as const)(
      'returns consistent expired balance fields for an organization %s',
      async role => {
        const org = await createOrganization('Expiration response', regularUser.id);
        try {
          await addUserToOrganization(org.id, memberUser.id, 'member');
          await db
            .update(organizations)
            .set({
              microdollars_used: 3_000_000,
              total_microdollars_acquired: 10_000_000,
              microdollars_balance: 7_000_000,
              next_credit_expiration_at: '2024-01-10T00:00:00Z',
            })
            .where(eq(organizations.id, org.id));
          await db.insert(credit_transactions).values({
            kilo_user_id: regularUser.id,
            organization_id: org.id,
            amount_microdollars: 10_000_000,
            is_free: true,
            expiry_date: '2024-01-10T00:00:00Z',
            expiration_baseline_microdollars_used: 0,
            original_baseline_microdollars_used: 0,
          });
          const caller = await createCallerForUser(
            role === 'owner' ? regularUser.id : memberUser.id
          );
          const result = await caller.organizations.withMembers({ organizationId: org.id });
          const persisted = await db.query.organizations.findFirst({
            where: eq(organizations.id, org.id),
          });
          expect(result).toMatchObject({
            microdollars_used: 3_000_000,
            total_microdollars_acquired: 3_000_000,
            microdollars_balance: 0,
            next_credit_expiration_at: null,
          });
          expect(result).toHaveProperty('microdollars_balance', persisted?.microdollars_balance);
          expect(result.updated_at).toBe(persisted?.updated_at);
        } finally {
          await db
            .delete(credit_transactions)
            .where(eq(credit_transactions.organization_id, org.id));
          await db.delete(organizations).where(eq(organizations.id, org.id));
        }
      }
    );

    it('should return organization with members for organization owner', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.withMembers({
        organizationId: testOrganization.id,
      });

      expect(result).toMatchObject({
        id: testOrganization.id,
        name: 'Test Organization',
        callerRole: 'owner',
        total_microdollars_acquired: 1000000,
        microdollars_used: 0,
        stripe_customer_id: 'cus_test_org',
        auto_top_up_enabled: false,
        settings: {},
        members: expect.arrayContaining([
          expect.objectContaining({
            id: regularUser.id,
            name: 'Regular Org User',
            email: 'regular-org@example.com',
            role: 'owner',
            status: 'active',
          }),
          expect.objectContaining({
            id: memberUser.id,
            name: 'Member Org User',
            email: 'member-org@example.com',
            role: 'member',
            status: 'active',
          }),
        ]),
      });
      expect(result.members).toHaveLength(2);
    });

    it('should return organization with members for organization member', async () => {
      const caller = await createCallerForUser(memberUser.id);
      const result = await caller.organizations.withMembers({
        organizationId: testOrganization.id,
      });

      expect(result).toMatchObject({
        id: testOrganization.id,
        name: 'Test Organization',
        callerRole: 'member',
        members: expect.arrayContaining([
          expect.objectContaining({
            id: regularUser.id,
            role: 'owner',
            status: 'active',
          }),
          expect.objectContaining({
            id: memberUser.id,
            role: 'member',
            status: 'active',
          }),
        ]),
      });
    });

    it('refuses an admin user outside the organization without a support grant', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.withMembers({ organizationId: testOrganization.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
      });
    });

    it('should throw UNAUTHORIZED error for non-member users', async () => {
      const caller = await createCallerForUser(nonMemberUser.id);

      await expect(
        caller.organizations.withMembers({ organizationId: testOrganization.id })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should return child organization data for a parent organization owner', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: 'parent-owner-org@example.com',
        google_user_name: 'Parent Owner Org User',
        is_admin: false,
      });
      const childOwner = await insertTestUser({
        google_user_email: 'child-owner-org@example.com',
        google_user_name: 'Child Owner Org User',
        is_admin: false,
      });
      const parentOrganization = await createOrganization(
        'Parent Access Organization',
        parentOwner.id
      );
      const childOrganization = await createOrganization(
        'Child Access Organization',
        childOwner.id
      );
      await db
        .update(organizations)
        .set({ parent_organization_id: parentOrganization.id })
        .where(eq(organizations.id, childOrganization.id));
      await addUserToOrganization(childOrganization.id, parentOwner.id, 'member');

      try {
        const caller = await createCallerForUser(parentOwner.id);
        const result = await caller.organizations.withMembers({
          organizationId: childOrganization.id,
        });

        expect(result).toMatchObject({
          id: childOrganization.id,
          name: 'Child Access Organization',
          callerRole: 'owner',
        });
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, childOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });

    it.each(['owner', 'admin', 'billing_manager'] as const)(
      'returns the inherited %s role without a direct child membership',
      async role => {
        const parentUser = await insertTestUser({ is_admin: false });
        const childOwner = await insertTestUser({ is_admin: false });
        const parentOrganization = await createOrganization(
          'Parent Role Organization',
          parentUser.id
        );
        const childOrganization = await createOrganization(
          'Child Role Organization',
          childOwner.id
        );
        await db
          .update(organization_memberships)
          .set({ role })
          .where(
            and(
              eq(organization_memberships.organization_id, parentOrganization.id),
              eq(organization_memberships.kilo_user_id, parentUser.id)
            )
          );
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        try {
          const caller = await createCallerForUser(parentUser.id);
          const result = await caller.organizations.withMembers({
            organizationId: childOrganization.id,
          });

          expect(result.callerRole).toBe(role);
          expect(
            result.members.some(member => member.status === 'active' && member.id === parentUser.id)
          ).toBe(false);
        } finally {
          await db
            .update(organizations)
            .set({ parent_organization_id: null })
            .where(eq(organizations.id, childOrganization.id));
          await db.delete(organizations).where(eq(organizations.id, childOrganization.id));
          await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
        }
      }
    );

    it('should include child organization memberships for parent organization members', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: 'parent-label-owner-org@example.com',
        google_user_name: 'Parent Label Owner Org User',
        is_admin: false,
      });
      const parentMember = await insertTestUser({
        google_user_email: 'parent-label-member-org@example.com',
        google_user_name: 'Parent Label Member Org User',
        is_admin: false,
      });
      const childOwner = await insertTestUser({
        google_user_email: 'child-label-owner-org@example.com',
        google_user_name: 'Child Label Owner Org User',
        is_admin: false,
      });
      const parentOrganization = await createOrganization(
        'Parent Label Organization',
        parentOwner.id
      );
      await addUserToOrganization(parentOrganization.id, parentMember.id, 'member');
      const childOrganization = await createOrganization('Child Label Organization', childOwner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parentOrganization.id })
        .where(eq(organizations.id, childOrganization.id));
      await addUserToOrganization(childOrganization.id, parentMember.id, 'member');

      try {
        const caller = await createCallerForUser(parentOwner.id);
        const result = await caller.organizations.withMembers({
          organizationId: parentOrganization.id,
        });

        expect(result.childOrganizations).toEqual([
          { id: childOrganization.id, name: 'Child Label Organization' },
        ]);
        const member = result.members.find(m => m.status === 'active' && m.id === parentMember.id);
        expect(member).toMatchObject({
          status: 'active',
          childOrganizationMemberships: [
            { id: childOrganization.id, name: 'Child Label Organization', role: 'member' },
          ],
        });
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, childOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });

    it('should reject child organization data for a regular parent organization member', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: 'parent-member-owner-org@example.com',
        google_user_name: 'Parent Member Owner Org User',
        is_admin: false,
      });
      const parentMember = await insertTestUser({
        google_user_email: 'parent-member-org@example.com',
        google_user_name: 'Parent Member Org User',
        is_admin: false,
      });
      const childOwner = await insertTestUser({
        google_user_email: 'child-member-owner-org@example.com',
        google_user_name: 'Child Member Owner Org User',
        is_admin: false,
      });
      const parentOrganization = await createOrganization(
        'Parent Member Access Organization',
        parentOwner.id
      );
      await addUserToOrganization(parentOrganization.id, parentMember.id, 'member');
      const childOrganization = await createOrganization(
        'Child Member Access Organization',
        childOwner.id
      );
      await db
        .update(organizations)
        .set({ parent_organization_id: parentOrganization.id })
        .where(eq(organizations.id, childOrganization.id));

      try {
        const caller = await createCallerForUser(parentMember.id);
        await expect(
          caller.organizations.withMembers({
            organizationId: childOrganization.id,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, childOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });

    it('should throw UNAUTHORIZED error for non-existent organization', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const nonExistentOrgId = '550e8400-e29b-41d4-a716-446655440001'; // Valid UUID but non-existent

      await expect(
        caller.organizations.withMembers({ organizationId: nonExistentOrgId })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should validate organizationId input format', async () => {
      const caller = await createCallerForUser(regularUser.id);

      // Test with invalid UUID format
      await expect(
        caller.organizations.withMembers({ organizationId: 'invalid-uuid' })
      ).rejects.toThrow();
    });

    it('should include member details with correct structure', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.withMembers({
        organizationId: testOrganization.id,
      });

      // Check that each member has the expected structure
      result.members.forEach(member => {
        if (member.status === 'active') {
          expect(member).toHaveProperty('id');
          expect(member).toHaveProperty('name');
          expect(member).toHaveProperty('email');
          expect(member).toHaveProperty('role');
          expect(member).toHaveProperty('status', 'active');
          expect(member).toHaveProperty('inviteDate');
          expect(member).toHaveProperty('dailyUsageLimitUsd');
          expect(member).toHaveProperty('currentDailyUsageUsd');
        } else if (member.status === 'invited') {
          expect(member).toHaveProperty('email');
          expect(member).toHaveProperty('role');
          expect(member).toHaveProperty('status', 'invited');
          expect(member).toHaveProperty('inviteDate');
          expect(member).toHaveProperty('inviteToken');
          expect(member).toHaveProperty('inviteId');
          expect(member).toHaveProperty('inviteUrl');
          expect(member).toHaveProperty('dailyUsageLimitUsd');
          expect(member).toHaveProperty('currentDailyUsageUsd');
        }
      });
    });
  });

  describe('withMembers role-gated DTO', () => {
    it('shows each manager only the invitation links of roles they may invite', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const org = await createOrganization('Invite Link Org', owner.id);
      const invitedRoles = ['owner', 'admin', 'member'] as const;
      await db.insert(organization_invitations).values(
        invitedRoles.map(role => ({
          organization_id: org.id,
          email: `invited-${role}-${crypto.randomUUID()}@example.com`,
          role,
          invited_by: owner.id,
          token: `invite-${role}-${crypto.randomUUID()}`,
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        }))
      );

      try {
        for (const [callerRole, visibleRoles] of [
          ['admin', ['admin', 'member']],
          ['billing_manager', ['member']],
        ] as const) {
          const manager = await insertTestUser({ is_admin: false });
          await addUserToOrganization(org.id, manager.id, callerRole);
          const caller = await createCallerForUser(manager.id);
          const { members } = await caller.organizations.withMembers({ organizationId: org.id });

          const invited = members.filter(m => m.status === 'invited');
          expect(invited.map(m => m.role).sort()).toEqual([...invitedRoles].sort());
          for (const field of ['inviteToken', 'inviteUrl']) {
            expect(
              invited
                .filter(m => field in m)
                .map(m => m.role)
                .sort()
            ).toEqual(visibleRoles);
          }
        }
      } finally {
        await db
          .delete(organization_invitations)
          .where(eq(organization_invitations.organization_id, org.id));
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });

    it('returns the narrow member shape for members and the full shape for owners', async () => {
      const owner = await insertTestUser({
        google_user_email: `dto-owner-${crypto.randomUUID()}@example.com`,
        google_user_name: 'DTO Owner',
        is_admin: false,
      });
      const member = await insertTestUser({
        google_user_email: `dto-member-${crypto.randomUUID()}@example.com`,
        google_user_name: 'DTO Member',
        is_admin: false,
      });
      const org = await createOrganization('DTO Org', owner.id);
      await addUserToOrganization(org.id, member.id, 'member');
      await db
        .update(organizations)
        .set({ stripe_customer_id: 'cus_dto_org' })
        .where(eq(organizations.id, org.id));

      const invitedEmail = `dto-invite-${crypto.randomUUID()}@example.com`;
      await db.insert(organization_invitations).values({
        organization_id: org.id,
        email: invitedEmail,
        role: 'member',
        invited_by: owner.id,
        token: 'dto-invite-token',
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      });

      try {
        const memberCaller = await createCallerForUser(member.id);
        const memberResult = await memberCaller.organizations.withMembers({
          organizationId: org.id,
        });

        expect(Object.keys(memberResult).sort()).toEqual(
          [
            'id',
            'name',
            'created_at',
            'updated_at',
            'microdollars_used',
            'microdollars_balance',
            'total_microdollars_acquired',
            'next_credit_expiration_at',
            'auto_top_up_enabled',
            'settings',
            'seat_count',
            'require_seats',
            'created_by_kilo_user_id',
            'deleted_at',
            'sso_domains',
            'parent_organization_id',
            'plan',
            'free_trial_end_at',
            'company_domain',
            'directory_id',
            'directory_group_id',
            'directory_idp_id',
            'external_org_id',
            'callerRole',
            'members',
            'childOrganizations',
            'effectiveSsoPolicy',
          ].sort()
        );
        expect(memberResult).not.toHaveProperty('stripe_customer_id');

        const memberActive = memberResult.members.find(
          m => m.status === 'active' && m.id === member.id
        );
        expect(Object.keys(memberActive!).sort()).toEqual(
          [
            'id',
            'name',
            'email',
            'role',
            'status',
            'inviteDate',
            'dailyUsageLimitUsd',
            'imageUrl',
            'childOrganizationMemberships',
          ].sort()
        );

        const memberInvited = memberResult.members.find(m => m.status === 'invited');
        expect(Object.keys(memberInvited!).sort()).toEqual(
          [
            'email',
            'role',
            'status',
            'inviteDate',
            'inviteId',
            'emailStatus',
            'dailyUsageLimitUsd',
          ].sort()
        );
        expect(memberInvited).not.toHaveProperty('inviteToken');
        expect(memberInvited).not.toHaveProperty('inviteUrl');
        expect(memberInvited).not.toHaveProperty('currentDailyUsageUsd');

        const ownerCaller = await createCallerForUser(owner.id);
        const ownerResult = await ownerCaller.organizations.withMembers({
          organizationId: org.id,
        });

        expect(Object.keys(ownerResult).sort()).toEqual(
          [
            'id',
            'name',
            'created_at',
            'updated_at',
            'microdollars_used',
            'microdollars_balance',
            'total_microdollars_acquired',
            'next_credit_expiration_at',
            'stripe_customer_id',
            'auto_top_up_enabled',
            'settings',
            'seat_count',
            'require_seats',
            'created_by_kilo_user_id',
            'deleted_at',
            'sso_domains',
            'parent_organization_id',
            'plan',
            'free_trial_end_at',
            'company_domain',
            'directory_id',
            'directory_group_id',
            'directory_idp_id',
            'external_org_id',
            'callerRole',
            'members',
            'childOrganizations',
            'effectiveSsoPolicy',
          ].sort()
        );
        expect(ownerResult).toHaveProperty('stripe_customer_id', 'cus_dto_org');
        expect(ownerResult).not.toHaveProperty('anthropic_user_profile_id');
        expect(ownerResult).not.toHaveProperty('organization_numeric_id');

        const ownerActive = ownerResult.members.find(
          m => m.status === 'active' && m.id === member.id
        );
        expect(Object.keys(ownerActive!).sort()).toEqual(
          [
            'id',
            'name',
            'email',
            'role',
            'status',
            'inviteDate',
            'dailyUsageLimitUsd',
            'currentDailyUsageUsd',
            'imageUrl',
            'childOrganizationMemberships',
          ].sort()
        );

        const ownerInvited = ownerResult.members.find(m => m.status === 'invited');
        expect(Object.keys(ownerInvited!).sort()).toEqual(
          [
            'email',
            'role',
            'status',
            'inviteDate',
            'inviteToken',
            'inviteId',
            'inviteUrl',
            'emailStatus',
            'dailyUsageLimitUsd',
            'currentDailyUsageUsd',
          ].sort()
        );
        expect(ownerInvited).toHaveProperty('inviteToken', 'dto-invite-token');

        const delegated = organizationsRouter.createCaller({
          user: owner,
          userBearerFamily: 'uts',
          utsVerifiedScope: KILO_API_MCP_CALL_SCOPE,
          signedOrganizationId: org.id,
        });
        const delegatedResult = await delegated.withMembers({ organizationId: org.id });
        expect(delegatedResult).toEqual(memberResult);
      } finally {
        await db
          .delete(organization_invitations)
          .where(eq(organization_invitations.organization_id, org.id));
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });
  });

  describe('listSidebar procedure', () => {
    it('withholds the sidebar procedure from MCP and UTS transports', () => {
      const procedure = organizationsRouter._def.procedures.listSidebar as unknown as {
        _def: { meta?: Record<string, unknown> };
      };
      expect(procedure._def.meta).toEqual({ mcpExcluded: true });
    });

    it('refuses delegated callers and returns only the lean sidebar fields in canonical order', async () => {
      const delegated = organizationsRouter.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        utsVerifiedScope: KILO_API_MCP_CALL_SCOPE,
        utsPersonalScopeOnly: true,
      });
      await expect(delegated.listSidebar()).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const caller = await createCallerForUser(regularUser.id);
      const full = await caller.organizations.list();
      const sidebar = await caller.organizations.listSidebar();

      expect(sidebar.map(org => org.organizationId)).toEqual(full.map(org => org.organizationId));
      expect(sidebar).toEqual(
        full.map(({ organizationId, organizationName, role, inheritedChildren }) => ({
          organizationId,
          organizationName,
          role,
          inheritedChildren,
        }))
      );
      for (const org of sidebar) {
        expect(Object.keys(org).sort()).toEqual([
          'inheritedChildren',
          'organizationId',
          'organizationName',
          'role',
        ]);
      }
    });

    it('orders sales demos first and nests inherited children ordered by name', async () => {
      const user = await insertTestUser({
        google_user_email: `sidebar-order-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Sidebar Order User',
        is_admin: false,
      });
      const childOwner = await insertTestUser({
        google_user_email: `sidebar-child-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Sidebar Child Owner',
        is_admin: false,
      });
      const older = await createOrganization('Older Sidebar Org', user.id);
      const demo = await createOrganization('Sales Demo Sidebar Org', user.id);
      const childB = await createOrganization('Zeta Sidebar Child', childOwner.id);
      const childA = await createOrganization('Alpha Sidebar Child', childOwner.id);

      await db
        .update(organizations)
        .set({ settings: { is_sales_demo: true }, created_at: '2025-01-02T00:00:00.000Z' })
        .where(eq(organizations.id, demo.id));
      await db
        .update(organizations)
        .set({ created_at: '2024-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, older.id));
      await db
        .update(organizations)
        .set({ parent_organization_id: older.id })
        .where(inArray(organizations.id, [childA.id, childB.id]));

      try {
        const caller = await createCallerForUser(user.id);
        const list = await caller.organizations.list();
        const sidebar = await caller.organizations.listSidebar();

        expect(list.map(org => org.organizationId)).toEqual([demo.id, older.id]);
        expect(sidebar.map(org => org.organizationId)).toEqual([demo.id, older.id]);
        expect(sidebar[0].inheritedChildren).toEqual([]);
        expect(sidebar[1].inheritedChildren.map(child => child.organizationName)).toEqual([
          'Alpha Sidebar Child',
          'Zeta Sidebar Child',
        ]);
        expect(sidebar[1].inheritedChildren.every(child => child.role === 'owner')).toBe(true);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(inArray(organizations.id, [childA.id, childB.id]));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [childA.id, childB.id, demo.id, older.id]));
      }
    });

    it('inherits children for parent admins and resolves the higher direct child role', async () => {
      const parentAdmin = await insertTestUser({
        google_user_email: `sidebar-parent-admin-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Sidebar Parent Admin',
        is_admin: false,
      });
      const parentBilling = await insertTestUser({
        google_user_email: `sidebar-parent-billing-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Sidebar Parent Billing Manager',
        is_admin: false,
      });
      const childOwner = await insertTestUser({
        google_user_email: `sidebar-effective-child-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Sidebar Effective Child Owner',
        is_admin: false,
      });
      const parent = await createOrganization('Sidebar Effective Parent', childOwner.id);
      await addUserToOrganization(parent.id, parentAdmin.id, 'admin');
      await addUserToOrganization(parent.id, parentBilling.id, 'billing_manager');
      const inheritedChild = await createOrganization('Sidebar Inherited Child', childOwner.id);
      const directChild = await createOrganization('Sidebar Direct Child', childOwner.id);
      await addUserToOrganization(directChild.id, parentBilling.id, 'owner');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(inArray(organizations.id, [inheritedChild.id, directChild.id]));

      try {
        const adminCaller = await createCallerForUser(parentAdmin.id);
        const adminSidebar = await adminCaller.organizations.listSidebar();
        const adminParent = adminSidebar.find(org => org.organizationId === parent.id);
        expect(adminParent?.inheritedChildren).toEqual([
          {
            organizationId: directChild.id,
            organizationName: 'Sidebar Direct Child',
            role: 'admin',
          },
          {
            organizationId: inheritedChild.id,
            organizationName: 'Sidebar Inherited Child',
            role: 'admin',
          },
        ]);

        const billingCaller = await createCallerForUser(parentBilling.id);
        const billingSidebar = await billingCaller.organizations.listSidebar();
        const billingParent = billingSidebar.find(org => org.organizationId === parent.id);
        expect(billingParent?.role).toBe('billing_manager');
        expect(billingParent?.inheritedChildren).toEqual([
          {
            organizationId: directChild.id,
            organizationName: 'Sidebar Direct Child',
            role: 'owner',
          },
          {
            organizationId: inheritedChild.id,
            organizationName: 'Sidebar Inherited Child',
            role: 'billing_manager',
          },
        ]);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(inArray(organizations.id, [inheritedChild.id, directChild.id]));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [inheritedChild.id, directChild.id, parent.id]));
      }
    });
  });

  describe('list procedure', () => {
    it('refuses the organization picker on a personal delegated MCP call', async () => {
      const delegated = organizationsRouter.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        utsVerifiedScope: KILO_API_MCP_CALL_SCOPE,
        utsPersonalScopeOnly: true,
      });
      await expect(delegated.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const interactive = await createSessionCallerForUser(regularUser.id);
      expect(await interactive.organizations.list()).toEqual(
        expect.arrayContaining([expect.objectContaining({ organizationId: testOrganization.id })])
      );
    });

    it('nests only inherited direct children under eligible direct memberships', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: 'list-parent-owner@example.com',
        google_user_name: 'List Parent Owner',
        is_admin: false,
      });
      const billingManager = await insertTestUser({
        google_user_email: 'list-parent-billing@example.com',
        google_user_name: 'List Parent Billing Manager',
        is_admin: false,
      });
      const parentMember = await insertTestUser({
        google_user_email: 'list-parent-member@example.com',
        google_user_name: 'List Parent Member',
        is_admin: false,
      });
      const childOwner = await insertTestUser({
        google_user_email: 'list-child-owner@example.com',
        google_user_name: 'List Child Owner',
        is_admin: false,
      });
      const deletedChildOwner = await insertTestUser({
        google_user_email: 'list-deleted-child-owner@example.com',
        google_user_name: 'List Deleted Child Owner',
        is_admin: false,
      });
      const grandchildOwner = await insertTestUser({
        google_user_email: 'list-grandchild-owner@example.com',
        google_user_name: 'List Grandchild Owner',
        is_admin: false,
      });
      const parentOrganization = await createOrganization('List Parent', parentOwner.id);
      await addUserToOrganization(parentOrganization.id, billingManager.id, 'billing_manager');
      await addUserToOrganization(parentOrganization.id, parentMember.id, 'member');

      const inheritedChild = await createOrganization('Alpha Inherited Child', childOwner.id);
      const directChild = await createOrganization('Beta Direct Child', parentOwner.id);
      const deletedChild = await createOrganization('Deleted Child', deletedChildOwner.id);
      const grandchild = await createOrganization('Nested Grandchild', grandchildOwner.id);
      const childOrganizationIds = [
        inheritedChild.id,
        directChild.id,
        deletedChild.id,
        grandchild.id,
      ];

      await db
        .update(organizations)
        .set({ parent_organization_id: parentOrganization.id })
        .where(inArray(organizations.id, [inheritedChild.id, directChild.id, deletedChild.id]));
      await db
        .update(organizations)
        .set({ parent_organization_id: inheritedChild.id })
        .where(eq(organizations.id, grandchild.id));
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, deletedChild.id));

      try {
        const ownerCaller = await createCallerForUser(parentOwner.id);
        const ownerOrganizations = await ownerCaller.organizations.list();
        const ownerParent = ownerOrganizations.find(
          organization => organization.organizationId === parentOrganization.id
        );

        expect(ownerOrganizations.map(organization => organization.organizationId)).toEqual(
          expect.arrayContaining([parentOrganization.id, directChild.id])
        );
        expect(ownerParent?.inheritedChildren).toEqual([
          {
            organizationId: inheritedChild.id,
            organizationName: 'Alpha Inherited Child',
            role: 'owner',
          },
          {
            organizationId: directChild.id,
            organizationName: 'Beta Direct Child',
            role: 'owner',
          },
        ]);

        const billingCaller = await createCallerForUser(billingManager.id);
        const billingOrganizations = await billingCaller.organizations.list();
        expect(billingOrganizations).toHaveLength(1);
        expect(billingOrganizations[0].inheritedChildren).toEqual([
          {
            organizationId: inheritedChild.id,
            organizationName: 'Alpha Inherited Child',
            role: 'billing_manager',
          },
          {
            organizationId: directChild.id,
            organizationName: 'Beta Direct Child',
            role: 'billing_manager',
          },
        ]);

        const memberCaller = await createCallerForUser(parentMember.id);
        const memberOrganizations = await memberCaller.organizations.list();
        expect(memberOrganizations).toHaveLength(1);
        expect(memberOrganizations[0].inheritedChildren).toEqual([]);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(inArray(organizations.id, childOrganizationIds));
        await db.delete(organizations).where(inArray(organizations.id, childOrganizationIds));
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });
  });

  it('schedules silent forge enrollment only for a UTS browser session', async () => {
    mockScheduleGitForgeAutoEnroll.mockClear();

    const webSessionId = crypto.randomUUID();
    const cookie = 'kilo-web-authority-stale=old; kilo-web-authority-current=new';
    const sessionCaller = await createSessionCallerForUser(regularUser.id, {
      browserSessionFamily: 'uts',
      webSessionId,
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
    });
    await sessionCaller.organizations.list();
    expect(mockScheduleGitForgeAutoEnroll).toHaveBeenCalledTimes(1);
    expect(mockScheduleGitForgeAutoEnroll).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: regularUser.id }),
      headersList: expect.any(Headers),
      webSessionId,
    });
    expect(mockScheduleGitForgeAutoEnroll.mock.calls[0][0].headersList.get('cookie')).toBe(cookie);

    mockScheduleGitForgeAutoEnroll.mockClear();
    await sessionCaller.organizations.listSidebar();
    expect(mockScheduleGitForgeAutoEnroll).toHaveBeenCalledTimes(1);
    expect(mockScheduleGitForgeAutoEnroll).toHaveBeenCalledWith({
      user: expect.objectContaining({ id: regularUser.id }),
      headersList: expect.any(Headers),
      webSessionId,
    });

    mockScheduleGitForgeAutoEnroll.mockClear();
    const bearerCaller = await createCallerForUser(regularUser.id);
    await bearerCaller.organizations.list();
    expect(mockScheduleGitForgeAutoEnroll).not.toHaveBeenCalled();
    await bearerCaller.organizations.listSidebar();
    expect(mockScheduleGitForgeAutoEnroll).not.toHaveBeenCalled();

    mockScheduleGitForgeAutoEnroll.mockClear();
    const crossSiteCaller = await createSessionCallerForUser(regularUser.id, {
      browserSessionFamily: 'uts',
      webSessionId,
      headers: { cookie, 'sec-fetch-site': 'cross-site' },
    });
    await expect(crossSiteCaller.organizations.list()).resolves.toBeDefined();
    await expect(crossSiteCaller.organizations.listSidebar()).resolves.toBeDefined();
    expect(mockScheduleGitForgeAutoEnroll).not.toHaveBeenCalled();
  });

  it('uses the parent trial deadline and only offers parent checkout to parent billing members', async () => {
    const trialEndsAt = '2020-03-10T12:00:00.000Z';
    const [parent] = await db
      .insert(organizations)
      .values({
        name: 'Billing Parent',
        plan: 'enterprise',
        free_trial_end_at: trialEndsAt,
        require_seats: true,
      })
      .returning();
    const [child] = await db
      .insert(organizations)
      .values({
        name: 'Child Trial',
        parent_organization_id: parent.id,
        require_seats: false,
        free_trial_end_at: '2099-01-01T00:00:00.000Z',
      })
      .returning();

    try {
      await addUserToOrganization(parent.id, regularUser.id, 'billing_manager');
      await addUserToOrganization(child.id, memberUser.id, 'owner');
      const parentBillingCaller = await createCallerForUser(regularUser.id);
      const childOwnerCaller = await createCallerForUser(memberUser.id);
      const input = { organizationId: child.id };

      const parentTrial = await parentBillingCaller.organizations.trialStatus({
        organizationId: parent.id,
      });
      expect(parentTrial).toMatchObject({ status: 'trial_expired_hard', trialEndsAt });
      await expect(parentBillingCaller.organizations.trialStatus(input)).resolves.toMatchObject({
        status: parentTrial.status,
        daysRemaining: parentTrial.daysRemaining,
        trialEndsAt,
        isParentManaged: true,
        checkoutOrganization: { id: parent.id, name: parent.name, plan: 'enterprise' },
      });
      const shellCaller = appShellProceduresRouter.createCaller({
        user: regularUser,
        headersList: new Headers(),
      });
      await expect(shellCaller.organizations.trialStatus(input)).resolves.toMatchObject({
        status: parentTrial.status,
        daysRemaining: parentTrial.daysRemaining,
        trialEndsAt,
        checkoutOrganization: null,
      });
      await expect(childOwnerCaller.organizations.trialStatus(input)).resolves.toMatchObject({
        status: parentTrial.status,
        daysRemaining: parentTrial.daysRemaining,
        trialEndsAt,
        checkoutOrganization: null,
      });
      await expect(
        childOwnerCaller.organizations.subscription.getSubscriptionStripeUrl({
          ...input,
          seats: 1,
          cancelUrl: 'https://example.com/organizations',
          billingCycle: 'annual',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Manage the seat subscription through the parent organization.',
      });
    } finally {
      await db.delete(organizations).where(eq(organizations.id, child.id));
      await db.delete(organizations).where(eq(organizations.id, parent.id));
    }
  });

  describe('createChild procedure', () => {
    it('allows an organization admin to create an empty child organization', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: `child-create-owner-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Child Create Owner',
        is_admin: false,
      });
      const parentAdmin = await insertTestUser({
        google_user_email: `child-create-admin-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Child Create Admin',
        is_admin: false,
      });
      const parentOrganization = await createOrganization(
        `Child Create Parent ${crypto.randomUUID()}`,
        parentOwner.id
      );
      await addUserToOrganization(parentOrganization.id, parentAdmin.id, 'admin');
      let childOrganizationId: string | null = null;

      try {
        const caller = await createCallerForUser(parentAdmin.id);
        const result = await caller.organizations.createChild({
          organizationId: parentOrganization.id,
          name: 'Admin Created Child',
        });
        childOrganizationId = result.organization.id;

        expect(result.organization).toMatchObject({
          name: 'Admin Created Child',
          parent_organization_id: parentOrganization.id,
          require_seats: false,
          free_trial_end_at: null,
        });
        expect(result.organization.settings).not.toHaveProperty('suppress_trial_messaging');
        expect(result.organization).not.toHaveProperty('organization_numeric_id');
        expect(result.organization).not.toHaveProperty('anthropic_user_profile_id');

        const memberships = await db
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .where(eq(organization_memberships.organization_id, childOrganizationId));
        expect(memberships).toEqual([]);

        await expect(
          caller.organizations.childOrganizations({ organizationId: parentOrganization.id })
        ).resolves.toContainEqual({
          id: childOrganizationId,
          name: 'Admin Created Child',
        });
      } finally {
        if (childOrganizationId) {
          await db.delete(organizations).where(eq(organizations.id, childOrganizationId));
        }
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });

    it('rejects child creation by an ordinary organization member', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.organizations.createChild({
          organizationId: testOrganization.id,
          name: 'Unauthorized Child',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('rejects child creation by a billing manager', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: `child-create-billing-owner-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Child Create Billing Owner',
        is_admin: false,
      });
      const billingManager = await insertTestUser({
        google_user_email: `child-create-billing-manager-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Child Create Billing Manager',
        is_admin: false,
      });
      const parentOrganization = await createOrganization(
        `Child Create Billing Parent ${crypto.randomUUID()}`,
        parentOwner.id
      );
      await addUserToOrganization(parentOrganization.id, billingManager.id, 'billing_manager');

      try {
        const caller = await createCallerForUser(billingManager.id);
        await expect(
          caller.organizations.createChild({
            organizationId: parentOrganization.id,
            name: 'Billing Manager Child',
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      } finally {
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });

    it('rejects creating a child under an organization that is already a child', async () => {
      const parentOwner = await insertTestUser({
        google_user_email: `nested-child-owner-${crypto.randomUUID()}@example.com`,
        google_user_name: 'Nested Child Owner',
        is_admin: false,
      });
      const parentOrganization = await createOrganization(
        `Nested Child Parent ${crypto.randomUUID()}`,
        parentOwner.id
      );
      const caller = await createCallerForUser(parentOwner.id);
      const child = await caller.organizations.createChild({
        organizationId: parentOrganization.id,
        name: 'Existing Child',
      });

      try {
        await expect(
          caller.organizations.createChild({
            organizationId: child.organization.id,
            name: 'Nested Child',
          })
        ).rejects.toThrow(
          'Cannot add child organizations to an organization that is already a child'
        );
      } finally {
        await db.delete(organizations).where(eq(organizations.id, child.organization.id));
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });
  });

  describe('update procedure', () => {
    it('should update organization name for organization owner', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const newName = 'Updated Test Organization';

      const result = await caller.organizations.update({
        organizationId: testOrganization.id,
        name: newName,
      });

      expect(result).toEqual({
        organization: {
          id: testOrganization.id,
          name: newName,
        },
      });

      // Verify the organization was actually updated in the database
      const updatedOrg = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(updatedOrg[0].name).toBe(newName);

      // Reset the name for other tests
      await db
        .update(organizations)
        .set({ name: 'Test Organization' })
        .where(eq(organizations.id, testOrganization.id));
    });

    it('refuses a non-member admin updating the organization name', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: 'Admin Updated Organization',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const updatedOrg = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(updatedOrg[0].name).toBe('Test Organization');
    });

    it('should write an organization settings audit row when the name changes', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const oldName = 'Test Organization';
      const newName = 'Audited Rename Organization';

      const [{ value: rowsBefore }] = await db
        .select({ value: count() })
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        );

      await caller.organizations.update({
        organizationId: testOrganization.id,
        name: newName,
      });

      const rows = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        )
        .orderBy(desc(organization_audit_logs.created_at));

      const expectedMessage = `Renamed organization from "${oldName}" to "${newName}"`;
      const renameRow = rows.find(row => row.message === expectedMessage);
      expect(rows).toHaveLength(rowsBefore + 1);
      expect(renameRow).toBeDefined();
      expect(renameRow?.actor_id).toBe(regularUser.id);
      expect(renameRow?.actor_email).toBe(regularUser.google_user_email);
      expect(renameRow?.actor_name).toBe(regularUser.google_user_name);

      // Reset the name for other tests
      await db
        .update(organizations)
        .set({ name: oldName })
        .where(eq(organizations.id, testOrganization.id));
    });

    describe('Anthropic user profile name sync', () => {
      let profileOrganization: Organization;
      let subOrganization: Organization;

      beforeEach(async () => {
        jest.mocked(renameAnthropicUserProfile).mockClear();
        mockIsClaudeOperatorConfigured.mockReturnValue(true);
        profileOrganization = await createOrganization('Profile Rename Org', regularUser.id);
        subOrganization = await createOrganization('Profile Rename Sub Org', regularUser.id);
        await db
          .update(organizations)
          .set({ anthropic_user_profile_id: 'uprof_rename' })
          .where(eq(organizations.id, profileOrganization.id));
        await db
          .update(organizations)
          .set({
            parent_organization_id: profileOrganization.id,
            anthropic_user_profile_id: 'uprof_rename',
          })
          .where(eq(organizations.id, subOrganization.id));
      });

      afterEach(async () => {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, subOrganization.id));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [subOrganization.id, profileOrganization.id]));
      });

      it('renames the profile of a root organization', async () => {
        const caller = await createCallerForUser(regularUser.id);
        await caller.organizations.update({
          organizationId: profileOrganization.id,
          name: 'Renamed Profile Org',
        });
        expect(renameAnthropicUserProfile).toHaveBeenCalledWith(
          'uprof_rename',
          'Renamed Profile Org'
        );
      });

      it('does not rename the shared profile when a sub-organization is renamed', async () => {
        const caller = await createCallerForUser(regularUser.id);
        await caller.organizations.update({
          organizationId: subOrganization.id,
          name: 'Renamed Sub Org',
        });
        expect(renameAnthropicUserProfile).not.toHaveBeenCalled();
      });

      it('does not rename when the Claude operator is not configured', async () => {
        mockIsClaudeOperatorConfigured.mockReturnValue(false);
        const caller = await createCallerForUser(regularUser.id);
        await caller.organizations.update({
          organizationId: profileOrganization.id,
          name: 'Renamed Unconfigured Org',
        });
        expect(renameAnthropicUserProfile).not.toHaveBeenCalled();
      });
    });

    it('should write no audit row when the name does not change', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const currentName = 'Test Organization';

      const [{ value: rowsBefore }] = await db
        .select({ value: count() })
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        );

      await caller.organizations.update({
        organizationId: testOrganization.id,
        name: currentName,
      });

      const [{ value: rowsAfter }] = await db
        .select({ value: count() })
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        );

      expect(rowsAfter).toBe(rowsBefore);
    });

    it('should throw UNAUTHORIZED error for organization member (non-owner)', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: 'Should Not Update',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should throw UNAUTHORIZED error for non-member users', async () => {
      const caller = await createCallerForUser(nonMemberUser.id);

      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: 'Should Not Update',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should throw UNAUTHORIZED error for non-existent organization', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const nonExistentOrgId = '550e8400-e29b-41d4-a716-446655440002'; // Valid UUID but non-existent

      await expect(
        caller.organizations.update({
          organizationId: nonExistentOrgId,
          name: 'Should Not Update',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should validate organizationId input format', async () => {
      const caller = await createCallerForUser(regularUser.id);

      // Test with invalid UUID format
      await expect(
        caller.organizations.update({
          organizationId: 'invalid-uuid',
          name: 'Valid Name',
        })
      ).rejects.toThrow();
    });

    it('should validate organization name input', async () => {
      const caller = await createCallerForUser(regularUser.id);

      // Test with empty name
      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: '',
        })
      ).rejects.toThrow('Organization name is required');

      // Test with whitespace-only name
      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: '   ',
        })
      ).rejects.toThrow('Organization name is required');

      // Test with a name made only of zero-width spaces: `trim()` keeps them,
      // so the row it would write renders blank.
      const beforeZeroWidth = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      const previousName = beforeZeroWidth[0].name;

      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: '\u200B\u200B\u200B',
        })
      ).rejects.toThrow('Organization name is required');

      const afterZeroWidth = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(afterZeroWidth[0].name).toBe(previousName);

      // Test with name that's too long (over 100 characters)
      const longName = 'a'.repeat(101);
      await expect(
        caller.organizations.update({
          organizationId: testOrganization.id,
          name: longName,
        })
      ).rejects.toThrow('Organization name must be 100 characters or fewer');
    });

    it('should trim whitespace from organization name', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const nameWithWhitespace = '  Trimmed Organization Name  ';
      const expectedName = 'Trimmed Organization Name';

      const result = await caller.organizations.update({
        organizationId: testOrganization.id,
        name: nameWithWhitespace,
      });

      expect(result).toEqual({
        organization: {
          id: testOrganization.id,
          name: expectedName,
        },
      });

      // Verify the organization was updated with trimmed name in the database
      const updatedOrg = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(updatedOrg[0].name).toBe(expectedName);

      // Reset the name for other tests
      await db
        .update(organizations)
        .set({ name: 'Test Organization' })
        .where(eq(organizations.id, testOrganization.id));
    });

    it('should handle valid edge case names', async () => {
      const caller = await createCallerForUser(regularUser.id);

      // Test with minimum length name (1 character)
      const minName = 'A';
      let result = await caller.organizations.update({
        organizationId: testOrganization.id,
        name: minName,
      });
      expect(result.organization.name).toBe(minName);

      // Test with maximum length name (100 characters)
      const maxName = 'a'.repeat(100);
      result = await caller.organizations.update({
        organizationId: testOrganization.id,
        name: maxName,
      });
      expect(result.organization.name).toBe(maxName);

      // Reset the name for other tests
      await db
        .update(organizations)
        .set({ name: 'Test Organization' })
        .where(eq(organizations.id, testOrganization.id));
    });
  });

  describe('createOrganization with company_domain', () => {
    let createdOrgId: string | undefined;

    afterEach(async () => {
      if (createdOrgId) {
        await db.delete(organizations).where(eq(organizations.id, createdOrgId));
        createdOrgId = undefined;
      }
    });

    it('should store company_domain when provided', async () => {
      const org = await createOrganization('Domain Org', regularUser.id, true, 'acme.com');
      createdOrgId = org.id;

      const [row] = await db.select().from(organizations).where(eq(organizations.id, org.id));

      expect(row.company_domain).toBe('acme.com');
    });

    it('should default company_domain to null when omitted', async () => {
      const org = await createOrganization('No Domain Org', regularUser.id, true);
      createdOrgId = org.id;

      const [row] = await db.select().from(organizations).where(eq(organizations.id, org.id));

      expect(row.company_domain).toBeNull();
    });
  });

  describe('creditTransactions procedure', () => {
    it('is refused to a member without a billing role', async () => {
      const caller = await createCallerForUser(memberUser.id);
      const input = { organizationId: testOrganization.id };
      await expect(caller.organizations.creditTransactions(input)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await expect(caller.organizations.creditTransactionsPage(input)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    });

    it('does not expose internal creator attribution to organization owners', async () => {
      const [transaction] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: regularUser.id,
          created_by_kilo_user_id: adminUser.id,
          organization_id: testOrganization.id,
          amount_microdollars: 1_000_000,
          is_free: true,
        })
        .returning({ id: credit_transactions.id });
      if (!transaction) throw new Error('Failed to create organization credit transaction');

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.creditTransactions({
        organizationId: testOrganization.id,
      });
      const returnedTransaction = result.find(row => row.id === transaction.id);

      expect(returnedTransaction).toBeDefined();
      expect(returnedTransaction).not.toHaveProperty('created_by_kilo_user_id');
      expect(returnedTransaction).not.toHaveProperty('created_by_user_name');
      expect(returnedTransaction).not.toHaveProperty('created_by_user_email');

      await db.delete(credit_transactions).where(eq(credit_transactions.id, transaction.id));
    });
  });

  describe('getCreditBlocks procedure', () => {
    it('lists bounded deductions for billing roles only and never consumption rows', async () => {
      const org = await createOrganization('Credit block ledger', regularUser.id);
      try {
        await addUserToOrganization(org.id, memberUser.id, 'member');
        await db.insert(credit_transactions).values([
          ...Array.from({ length: 101 }, (_, index) => ({
            kilo_user_id: regularUser.id,
            organization_id: org.id,
            amount_microdollars: -1,
            is_free: false,
            description: `Adjustment ${index}`,
            credit_category: 'manual_decrement',
          })),
          {
            kilo_user_id: regularUser.id,
            organization_id: org.id,
            amount_microdollars: -1,
            is_free: false,
            description: 'Consumption',
            credit_category: `kpo:consumption:ai-gateway:${crypto.randomUUID()}`,
            created_at: '2099-01-01T00:00:00Z',
          },
        ]);
        const read = async (userId: string) =>
          (await createCallerForUser(userId)).organizations.getCreditBlocks({
            organizationId: org.id,
          });

        const ownerView = await read(regularUser.id);
        expect(ownerView.deductions).toHaveLength(100);
        expect(ownerView.deductions.map(row => row.description)).not.toContain('Consumption');
        const memberView = await read(memberUser.id);
        expect(memberView.deductions).toEqual([]);
        expect(memberView.totalBalance_mUsd).toBe(ownerView.totalBalance_mUsd);
      } finally {
        await db.delete(credit_transactions).where(eq(credit_transactions.organization_id, org.id));
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });
  });

  describe('updateCompanyDomain procedure', () => {
    it('should set company_domain for organization owner', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.updateCompanyDomain({
        organizationId: testOrganization.id,
        company_domain: 'example.com',
      });

      expect(result).toEqual({ success: true });

      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(row.company_domain).toBe('example.com');
    });

    it('should normalize a URL to just the domain', async () => {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.updateCompanyDomain({
        organizationId: testOrganization.id,
        company_domain: 'https://acme.com/about',
      });

      expect(result).toEqual({ success: true });

      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(row.company_domain).toBe('acme.com');
    });

    it('should pass through a bare domain unchanged', async () => {
      const caller = await createCallerForUser(regularUser.id);
      await caller.organizations.updateCompanyDomain({
        organizationId: testOrganization.id,
        company_domain: 'my-company.co.uk',
      });

      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(row.company_domain).toBe('my-company.co.uk');
    });

    it('should reject an invalid domain format', async () => {
      const caller = await createCallerForUser(regularUser.id);

      await expect(
        caller.organizations.updateCompanyDomain({
          organizationId: testOrganization.id,
          company_domain: 'not-a-domain',
        })
      ).rejects.toThrow();
    });

    it('should clear company_domain with null', async () => {
      // First set a domain
      await db
        .update(organizations)
        .set({ company_domain: 'to-be-cleared.com' })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.updateCompanyDomain({
        organizationId: testOrganization.id,
        company_domain: null,
      });

      expect(result).toEqual({ success: true });

      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(row.company_domain).toBeNull();
    });

    it('should clear company_domain with empty string', async () => {
      await db
        .update(organizations)
        .set({ company_domain: 'to-be-cleared.com' })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.organizations.updateCompanyDomain({
        organizationId: testOrganization.id,
        company_domain: '',
      });

      expect(result).toEqual({ success: true });

      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(row.company_domain).toBeNull();
    });

    it('should reject non-owner members', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.organizations.updateCompanyDomain({
          organizationId: testOrganization.id,
          company_domain: 'hacker.com',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should reject non-members', async () => {
      const caller = await createCallerForUser(nonMemberUser.id);

      await expect(
        caller.organizations.updateCompanyDomain({
          organizationId: testOrganization.id,
          company_domain: 'hacker.com',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });
  });

  describe('getSummary and getPaymentSummary procedures', () => {
    it('allows members to read the narrow summary and rejects non-members', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const member = await insertTestUser({ is_admin: false });
      const org = await createOrganization(`Summary ${crypto.randomUUID()}`, owner.id);
      await addUserToOrganization(org.id, member.id, 'member');

      try {
        const memberCaller = await createCallerForUser(member.id);
        await expect(
          memberCaller.organizations.getSummary({ organizationId: org.id })
        ).resolves.toMatchObject({
          id: org.id,
          name: org.name,
          plan: 'teams',
        });

        const nonMemberCaller = await createCallerForUser(nonMemberUser.id);
        await expect(
          nonMemberCaller.organizations.getSummary({ organizationId: org.id })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      } finally {
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });

    it('requires billing access for the payment summary', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const member = await insertTestUser({ is_admin: false });
      const billingManager = await insertTestUser({ is_admin: false });
      const org = await createOrganization(`Payment Summary ${crypto.randomUUID()}`, owner.id);
      await addUserToOrganization(org.id, member.id, 'member');
      await addUserToOrganization(org.id, billingManager.id, 'billing_manager');

      try {
        const memberCaller = await createCallerForUser(member.id);
        await expect(
          memberCaller.organizations.getPaymentSummary({ organizationId: org.id })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

        const billingCaller = await createCallerForUser(billingManager.id);
        await expect(
          billingCaller.organizations.getPaymentSummary({ organizationId: org.id })
        ).resolves.toEqual({
          name: org.name,
          settings: { enable_usage_limits: false, code_indexing_enabled: true },
          total_microdollars_acquired: 0,
          microdollars_used: 0,
        });
      } finally {
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });

    it.each(['teams', 'enterprise'] as const)(
      'filters settings through toClientOrganizationSettings for %s organizations',
      async plan => {
        const owner = await insertTestUser({ is_admin: false });
        const name = `Settings ${plan} ${crypto.randomUUID()}`;
        const org = await createOrganization(name, owner.id, true, undefined, plan);
        const settings = {
          default_model: 'model-x',
          disable_openrouter: true,
          data_region: 'us' as const,
          disable_new_models: true,
        };
        await db.update(organizations).set({ settings }).where(eq(organizations.id, org.id));

        try {
          const caller = await createCallerForUser(owner.id);
          const expectedSettings =
            plan === 'enterprise'
              ? settings
              : {
                  default_model: settings.default_model,
                };

          await expect(
            caller.organizations.getSummary({ organizationId: org.id })
          ).resolves.toEqual({
            id: org.id,
            name,
            plan,
            settings: expectedSettings,
          });
          await expect(
            caller.organizations.getPaymentSummary({ organizationId: org.id })
          ).resolves.toEqual({
            name,
            settings: expectedSettings,
            total_microdollars_acquired: 0,
            microdollars_used: 0,
          });
        } finally {
          await db.delete(organizations).where(eq(organizations.id, org.id));
        }
      }
    );

    it('reconciles due credit expirations in the payment summary', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const org = await createOrganization(`Expiring ${crypto.randomUUID()}`, owner.id);
      try {
        await db
          .update(organizations)
          .set({
            microdollars_used: 3_000_000,
            total_microdollars_acquired: 10_000_000,
            microdollars_balance: 7_000_000,
            next_credit_expiration_at: '2024-01-10T00:00:00Z',
          })
          .where(eq(organizations.id, org.id));
        await db.insert(credit_transactions).values({
          kilo_user_id: owner.id,
          organization_id: org.id,
          amount_microdollars: 10_000_000,
          is_free: true,
          expiry_date: '2024-01-10T00:00:00Z',
          expiration_baseline_microdollars_used: 0,
          original_baseline_microdollars_used: 0,
        });

        const caller = await createCallerForUser(owner.id);
        await expect(
          caller.organizations.getPaymentSummary({ organizationId: org.id })
        ).resolves.toEqual({
          name: org.name,
          settings: { enable_usage_limits: false, code_indexing_enabled: true },
          total_microdollars_acquired: 3_000_000,
          microdollars_used: 3_000_000,
        });
      } finally {
        await db.delete(credit_transactions).where(eq(credit_transactions.organization_id, org.id));
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });

    it('rejects soft-deleted organizations with NOT_FOUND', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const org = await createOrganization(`Deleted ${crypto.randomUUID()}`, owner.id);
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, org.id));

      try {
        const caller = await createCallerForUser(owner.id);
        await expect(
          caller.organizations.getSummary({ organizationId: org.id })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(
          caller.organizations.getPaymentSummary({ organizationId: org.id })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });

    it('rejects with NOT_FOUND when the organization is soft-deleted during expiration reconciliation', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const org = await createOrganization(
        `Deleted During Expiry ${crypto.randomUUID()}`,
        owner.id
      );
      const reconcile = creditExpiration.processOrganizationExpirations;
      const interception = jest
        .spyOn(creditExpiration, 'processOrganizationExpirations')
        .mockImplementationOnce(async (organizationId, now, options) => {
          const result = await reconcile(organizationId, now, options);
          await db
            .update(organizations)
            .set({ deleted_at: new Date().toISOString() })
            .where(eq(organizations.id, organizationId));
          return result;
        });

      try {
        await db
          .update(organizations)
          .set({
            microdollars_used: 3_000_000,
            total_microdollars_acquired: 10_000_000,
            microdollars_balance: 7_000_000,
            next_credit_expiration_at: '2024-01-10T00:00:00Z',
          })
          .where(eq(organizations.id, org.id));
        await db.insert(credit_transactions).values({
          kilo_user_id: owner.id,
          organization_id: org.id,
          amount_microdollars: 10_000_000,
          is_free: true,
          expiry_date: '2024-01-10T00:00:00Z',
          expiration_baseline_microdollars_used: 0,
          original_baseline_microdollars_used: 0,
        });

        const caller = await createCallerForUser(owner.id);
        await expect(
          caller.organizations.getPaymentSummary({ organizationId: org.id })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(interception).toHaveBeenCalledTimes(1);
      } finally {
        interception.mockRestore();
        await db.delete(credit_transactions).where(eq(credit_transactions.organization_id, org.id));
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });
  });
});
