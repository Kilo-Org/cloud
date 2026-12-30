import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createBearerCallerForRouter,
  createCallerForRouter,
  createSessionCallerForRouter,
} from '@/routers/router-test-caller';
import { organizationsMembersRouter } from './organization-members-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createOrganization,
  addUserToOrganization,
  OrganizationRoleUpdateLimitError,
  updateUserRoleInOrganization,
  inviteUserToOrganization,
  ORGANIZATION_MISSING_MESSAGE,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  admin_action_audit_logs,
  cli_sessions_v2,
  kiloclaw_instances,
  organization_audit_logs,
  organization_group_policy_settings,
  organization_invitations,
  organization_membership_removals,
  organization_memberships,
  organization_sso_domains,
  organization_user_limits,
  organizations,
  external_side_effect_outbox,
  passkey_credentials,
  session_step_up_proofs,
  shared_cloud_agent_sessions,
  support_access_grant_events,
  support_access_grants,
  type User,
  type Organization,
} from '@kilocode/db/schema';

import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import { closeCloudAgentOrgStreams } from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import {
  createAuditLog,
  createAuditLogs,
} from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type * as OrganizationAuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { sendOrganizationInviteEmail } from '@kilocode/web-shared/lib/email';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { removeUserFromOrganization } from '@/lib/organizations/organization-member-removal';
import type * as MemberRemovalModule from '@/lib/organizations/organization-member-removal';
import {
  cleanupInviteEmailOutbox,
  markInviteEmailFailed,
  markInviteEmailRetry,
  resetInviteEmailForResend,
} from '@kilocode/db/external-side-effect-outbox';
import {
  assertInviteSeatCapacity,
  getOrganizationSeatUsage,
  lockOrganizationInvites,
} from '@/lib/organizations/organization-seats';
import { ORGANIZATION_INVITE_SEAT_LIMIT_REACHED } from '@kilocode/app-shared/organizations';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ members: organizationsMembersRouter }),
});

/**
 * Runs `run` with the fixture organization's plan and seat state overridden,
 * then restores the row. Every test in this file shares one organization, so a
 * seat limit set for one case must not leak into the next.
 */
async function withOrganizationSeats(
  override: { seat_count: number; require_seats?: boolean; plan?: 'teams' | 'enterprise' },
  run: () => Promise<void>
): Promise<void> {
  const [before] = await db
    .select({
      seat_count: organizations.seat_count,
      require_seats: organizations.require_seats,
      plan: organizations.plan,
    })
    .from(organizations)
    .where(eq(organizations.id, testOrganization.id))
    .limit(1);
  if (!before) throw new Error('Missing test organization');

  await db.update(organizations).set(override).where(eq(organizations.id, testOrganization.id));
  try {
    await run();
  } finally {
    await db.update(organizations).set(before).where(eq(organizations.id, testOrganization.id));
  }
}

/**
 * An organization that has bought seats. A freshly created one has none, and
 * the invite procedure refuses a seat-consuming invitation to a full
 * organization, so a test about another rule buys the seats it needs.
 */
async function createOrganizationWithSeats(
  name: string,
  ownerId: string,
  seats = 20
): Promise<Organization> {
  const organization = await createOrganization(name, ownerId);
  await db
    .update(organizations)
    .set({ seat_count: seats })
    .where(eq(organizations.id, organization.id));
  return organization;
}

const mockKiloClawDestroy = jest.fn().mockResolvedValue({ ok: true });
jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: jest.fn().mockImplementation(() => ({ destroy: mockKiloClawDestroy })),
}));

jest.mock('@/lib/session-ingest-client', () => ({
  invalidateOrganizationSessionAccess: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-internal-api', () => ({
  closeCloudAgentOrgStreams: jest.fn().mockResolvedValue(undefined),
}));

// Mock `updateUserRoleInOrganization` so the failed-role-update test can drive a
// failure inside the transaction while every other test keeps the real
// implementation. SWC makes ESM exports non-configurable, so `jest.spyOn` on the
// named export fails; replace it on the module instead.
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organizations'
  );
  return {
    ...actual,
    updateUserRoleInOrganization: jest.fn(
      actual.updateUserRoleInOrganization as typeof updateUserRoleInOrganization
    ),
    inviteUserToOrganization: jest.fn(
      actual.inviteUserToOrganization as typeof inviteUserToOrganization
    ),
  };
});

jest.mock('@/lib/organizations/organization-member-removal', () => {
  const actual = jest.requireActual<typeof MemberRemovalModule>(
    '@/lib/organizations/organization-member-removal'
  );
  return {
    ...actual,
    removeUserFromOrganization: jest.fn(actual.removeUserFromOrganization),
  };
});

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

function wrapCapturedQuery(builder: object, statements: string[]): object {
  return new Proxy(builder, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === 'then') {
        const sqlValue =
          typeof (target as { toSQL?: () => { sql: string } }).toSQL === 'function'
            ? (target as { toSQL: () => { sql: string } }).toSQL().sql
            : null;
        if (sqlValue !== null) statements.push(sqlValue);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
      }
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = (value as (...a: unknown[]) => unknown).apply(target, args);
        return result !== null && typeof result === 'object'
          ? wrapCapturedQuery(result, statements)
          : result;
      };
    },
  });
}

// Mock the email service to prevent actual API calls during tests
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendOrganizationInviteEmail: jest.fn().mockResolvedValue({ sent: true }),
  subjects: { orgInvitation: 'Kilo: Teams Invitation' },
  renderTemplate: jest.fn().mockReturnValue('<html></html>'),
  creditsVars: jest.fn().mockReturnValue({}),
  RawHtml: class RawHtml {
    constructor(public readonly html: string) {}
  },
}));

// Test users and organization will be created dynamically
let regularUser: User;
let adminUser: User;
let memberUser: User;
let billingManagerUser: User;
let nonMemberUser: User;
// Holds the `admin` organization role (distinct from `adminUser`, who is Kilo staff).
let orgAdminUser: User;
let testOrganization: Organization;

describe('organizations members trpc router', () => {
  beforeAll(async () => {
    regularUser = await insertTestUser({
      google_user_email: 'regular-members@example.com',
      google_user_name: 'Regular Members User',
      is_admin: false,
    });

    adminUser = await insertTestUser({
      google_user_email: 'admin-members@admin.example.com',
      google_user_name: 'Admin Members User',
      is_admin: true,
    });

    memberUser = await insertTestUser({
      google_user_email: 'member-members@example.com',
      google_user_name: 'Member Members User',
      is_admin: false,
    });

    billingManagerUser = await insertTestUser({
      google_user_email: 'billing-manager-members@example.com',
      google_user_name: 'Billing Manager Members User',
      is_admin: false,
    });

    nonMemberUser = await insertTestUser({
      google_user_email: 'non-member-members@example.com',
      google_user_name: 'Non Member Members User',
      is_admin: false,
    });

    orgAdminUser = await insertTestUser({
      google_user_email: 'org-admin-members@example.com',
      google_user_name: 'Org Admin Members User',
      is_admin: false,
    });

    testOrganization = await createOrganization('Test Members Organization', regularUser.id);
    // The invite procedure refuses a seat-consuming invitation when the
    // organization has no free seat, and every test here adds members and
    // invitations to this one organization, so the fixture buys far more than
    // the file uses; the seat-limit tests shrink it to its used count themselves.
    await db
      .update(organizations)
      .set({ seat_count: 1000 })
      .where(eq(organizations.id, testOrganization.id));

    await addUserToOrganization(testOrganization.id, memberUser.id, 'member');
    await addUserToOrganization(testOrganization.id, billingManagerUser.id, 'billing_manager');
    await addUserToOrganization(testOrganization.id, orgAdminUser.id, 'admin');
  });

  describe('listPublic procedure', () => {
    it('returns members without private invite fields', async () => {
      const ownerCaller = await createCallerForRouter(testRouter, regularUser.id);
      const memberCaller = await createCallerForRouter(testRouter, memberUser.id);
      const invitedEmail = `${crypto.randomUUID()}@public-list-invite.example.com`;

      await ownerCaller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: invitedEmail,
        role: 'member',
      });

      const result = await memberCaller.organizations.members.listPublic({
        organizationId: testOrganization.id,
      });
      const activeMember = result.find(
        member => member.status === 'active' && member.id === regularUser.id
      );
      const invitedMember = result.find(member => member.status === 'invited');

      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: regularUser.id,
            name: 'Regular Members User',
            email: 'regular-members@example.com',
            role: 'owner',
            status: 'active',
          }),
          expect.objectContaining({
            email: invitedEmail,
            role: 'member',
            status: 'invited',
          }),
        ])
      );
      expect(invitedMember).toBeDefined();
      expect(activeMember).toBeDefined();
      expect(activeMember).not.toHaveProperty('dailyUsageLimitUsd');
      expect(activeMember).not.toHaveProperty('currentDailyUsageUsd');
      expect(invitedMember).not.toHaveProperty('inviteToken');
      expect(invitedMember).not.toHaveProperty('inviteId');
      expect(invitedMember).not.toHaveProperty('inviteUrl');
      expect(invitedMember).not.toHaveProperty('dailyUsageLimitUsd');
      expect(invitedMember).not.toHaveProperty('currentDailyUsageUsd');
    });

    it('reads public members from readDb without limit or usage joins', async () => {
      const caller = await createCallerForRouter(testRouter, memberUser.id);
      const readStatements: string[] = [];
      const actualReadSelect = readDb.select.bind(readDb) as unknown as (
        ...args: unknown[]
      ) => object;
      const captureReadSelect = (...args: unknown[]) =>
        wrapCapturedQuery(actualReadSelect(...args), readStatements);
      const selectSpy = jest.spyOn(readDb, 'select');
      selectSpy.mockImplementation(captureReadSelect as unknown as typeof readDb.select);
      try {
        const result = await caller.organizations.members.listPublic({
          organizationId: testOrganization.id,
        });
        expect(result).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: regularUser.id, status: 'active' }),
            expect.objectContaining({ id: memberUser.id, status: 'active' }),
          ])
        );
      } finally {
        selectSpy.mockRestore();
      }

      const publicMemberStatements = readStatements.filter(statement =>
        /external_side_effect_outbox|"kilocode_users"\."is_bot"/.test(statement)
      );
      expect(publicMemberStatements).toHaveLength(2);
      const text = publicMemberStatements.join('\n');
      expect(text).toMatch(/organization_memberships/);
      expect(text).toMatch(/organization_invitations/);
      expect(text).not.toMatch(/organization_user_limits/);
      expect(text).not.toMatch(/organization_user_usage/);
    });
  });

  describe('search procedure', () => {
    it('answers a member with names and avatars only', async () => {
      const memberCaller = await createCallerForRouter(testRouter, memberUser.id);

      const result = await memberCaller.organizations.members.search({
        organizationId: testOrganization.id,
        query: 'regular',
      });

      expect(result).toEqual({
        members: [
          {
            id: regularUser.id,
            name: 'Regular Members User',
            image_url: regularUser.google_user_image_url,
          },
        ],
      });
    });

    it('refuses members of another organization when the credential signs a different organization', async () => {
      const caller = organizationsMembersRouter.createCaller({
        user: memberUser,
        userBearerFamily: 'uts',
        signedOrganizationId: crypto.randomUUID(),
      });
      await expect(
        caller.search({ organizationId: testOrganization.id, query: 'regular' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    });

    it('requires an SSO sign-in before searching an SSO organization', async () => {
      const organization = await createOrganization('SSO member search', regularUser.id);
      try {
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: 'sso-search-' + crypto.randomUUID() + '.example.test',
        });
        await db
          .update(organizations)
          .set({ external_org_id: 'org_' + crypto.randomUUID() })
          .where(eq(organizations.id, organization.id));
        const caller = organizationsMembersRouter.createCaller({
          user: regularUser,
          userBearerFamily: 'uts',
          utsInteractiveSso: { amr: ['oauth'] },
        });
        await expect(
          caller.search({ organizationId: organization.id, query: 'regular' })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'This organization requires SSO sign-in',
        });
      } finally {
        await db.delete(organizations).where(eq(organizations.id, organization.id));
      }
    });

    it('refuses a Kilo admin who holds no membership of their own', async () => {
      const kiloAdminCaller = await createCallerForRouter(testRouter, adminUser.id);

      await expect(
        kiloAdminCaller.organizations.members.search({
          organizationId: testOrganization.id,
          query: 'regular',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('refuses a query shorter than two characters', async () => {
      const memberCaller = await createCallerForRouter(testRouter, memberUser.id);

      await expect(
        memberCaller.organizations.members.search({
          organizationId: testOrganization.id,
          query: ' r ',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('Kilo admin elevated writes', () => {
    async function elevatedAudits(actorId: string, organizationId: string) {
      return db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, actorId),
            eq(admin_action_audit_logs.target_id, organizationId)
          )
        );
    }

    it('refuses a support write grant acting on an owner invitation', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createOrganizationWithSeats('Support Owner Invite Org', owner.id);
      const ownerCaller = await createSessionCallerForRouter(testRouter, owner.id);
      const invitation = await ownerCaller.organizations.members.invite({
        organizationId: organization.id,
        email: `owner-support-${crypto.randomUUID()}@example.com`,
        role: 'owner',
      });
      const staff = await insertTestUser({ is_admin: true });
      const approver = await insertTestUser({ is_admin: true });
      const now = new Date();
      await db.insert(support_access_grants).values({
        actor_kilo_user_id: staff.id,
        organization_id: organization.id,
        action_class: 'support_write',
        status: 'active',
        reason: 'investigating a customer report',
        approved_by_kilo_user_id: approver.id,
        decided_at: now.toISOString(),
        requested_duration_seconds: 900,
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
      });
      const webSessionId = 'support-owner-invite-session';
      const [credential] = await db
        .insert(passkey_credentials)
        .values({
          kilo_user_id: staff.id,
          credential_id: `support-owner-invite-${crypto.randomUUID()}`,
          public_key: 'unused-public-key',
        })
        .returning();
      await db.insert(session_step_up_proofs).values({
        kilo_user_id: staff.id,
        session_id_hash: hashWebSessionId(webSessionId),
        method: 'webauthn_uv',
        passkey_credential_id: credential!.id,
        purpose: 'operation',
        action_binding_hash: hashStepUpBinding('support_write', {
          surface: 'trpc',
          route: 'organizations.members.resendInvite',
          method: 'mutation',
          target: { kind: 'organization', id: organization.id },
        }),
        verified_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
      });
      setAdminStepUpEnabledForTest(true);
      try {
        const caller = await createSessionCallerForRouter(testRouter, staff.id, { webSessionId });
        await expect(
          caller.organizations.members.resendInvite({
            organizationId: organization.id,
            inviteId: invitation.invitationId,
          })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You do not have the required organizational role to access this feature',
        });
      } finally {
        setAdminStepUpEnabledForTest(undefined);
        const grantRows = await db

          .select({ id: support_access_grants.id })
          .from(support_access_grants)
          .where(eq(support_access_grants.actor_kilo_user_id, staff.id));
        for (const row of grantRows) {
          await db
            .delete(support_access_grant_events)
            .where(eq(support_access_grant_events.grant_id, row.id));
        }
        await db
          .delete(support_access_grants)
          .where(eq(support_access_grants.actor_kilo_user_id, staff.id));
      }
    });

    it('records nothing when a real owner acts on an owner invitation', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createOrganizationWithSeats('Real Owner Invite Org', owner.id);
      const caller = await createSessionCallerForRouter(testRouter, owner.id);

      const invite = await caller.organizations.members.invite({
        organizationId: organization.id,
        email: `owner-self-invite-${crypto.randomUUID()}@example.com`,
        role: 'owner',
      });
      await caller.organizations.members.deleteInvite({
        organizationId: organization.id,
        inviteId: invite.invitationId,
      });

      expect(await elevatedAudits(owner.id, organization.id)).toHaveLength(0);
    });

    it('refuses owner authority to a Kilo admin holding the admin role when support access is on', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createOrganizationWithSeats('Owner Authority On Org', owner.id);
      const member = await insertTestUser({ is_admin: false });
      await addUserToOrganization(organization.id, member.id, 'member');
      const coOwner = await insertTestUser({ is_admin: false });
      await addUserToOrganization(organization.id, coOwner.id, 'owner');
      const kiloAdmin = await insertTestUser({ is_admin: true });
      await addUserToOrganization(organization.id, kiloAdmin.id, 'admin');
      const caller = await createSessionCallerForRouter(testRouter, kiloAdmin.id);

      // Both halves of owner authority: granting owner, and changing an owner.
      for (const change of [
        { memberId: member.id, role: 'owner' as const },
        { memberId: coOwner.id, role: 'member' as const },
      ]) {
        await expect(
          caller.organizations.members.update({
            organizationId: organization.id,
            ...change,
            dailyUsageLimitUsd: 10,
          })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Only an organization owner can manage owners',
        });
      }
      const memberships = await db

        .select({
          userId: organization_memberships.kilo_user_id,
          role: organization_memberships.role,
        })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            inArray(organization_memberships.kilo_user_id, [member.id, coOwner.id])
          )
        );
      expect(memberships).toEqual(
        expect.arrayContaining([
          { userId: member.id, role: 'member' },
          { userId: coOwner.id, role: 'owner' },
        ])
      );
      expect(
        await db
          .select()
          .from(organization_user_limits)
          .where(eq(organization_user_limits.organization_id, organization.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(organization_audit_logs)
          .where(
            and(
              eq(organization_audit_logs.organization_id, organization.id),
              eq(organization_audit_logs.action, 'organization.member.change_role')
            )
          )
      ).toEqual([]);
      // Refused before the audited write starts: the staff actor is never
      // named in an admin-bypass row.
      expect(await elevatedAudits(kiloAdmin.id, organization.id)).toEqual([]);
    });

    it('refuses Kilo admin self-removal over a bearer credential and keeps the membership', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createOrganization('Bearer Self Removal Org', owner.id);
      const kiloAdmin = await insertTestUser({ is_admin: true });
      await addUserToOrganization(organization.id, kiloAdmin.id, 'admin');

      await expect(
        (await createBearerCallerForRouter(testRouter, kiloAdmin.id)).organizations.members.remove({
          organizationId: organization.id,
          memberId: kiloAdmin.id,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, kiloAdmin.id)
        ),
      });
      expect(membership?.role).toBe('admin');
      expect(await elevatedAudits(kiloAdmin.id, organization.id)).toEqual([]);
    });

    it('enforce applies the real role and rejects admin self-removal', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createOrganization('Enforced Self Removal Org', owner.id);
      const kiloAdmin = await insertTestUser({ is_admin: true });
      await addUserToOrganization(organization.id, kiloAdmin.id, 'admin');
      await expect(
        (await createCallerForRouter(testRouter, kiloAdmin.id)).organizations.members.remove({
          organizationId: organization.id,
          memberId: kiloAdmin.id,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('does not record writes by members acting within their own role', async () => {
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createOrganization('Member Write Org', owner.id);
      const member = await insertTestUser({ is_admin: false });
      await addUserToOrganization(organization.id, member.id, 'member');
      const kiloAdminOwner = await insertTestUser({ is_admin: true });
      await addUserToOrganization(organization.id, kiloAdminOwner.id, 'owner');

      await (
        await createCallerForRouter(testRouter, owner.id)
      ).organizations.members.update({
        organizationId: organization.id,
        memberId: member.id,
        role: 'admin',
      });
      await (
        await createCallerForRouter(testRouter, kiloAdminOwner.id)
      ).organizations.members.update({
        organizationId: organization.id,
        memberId: member.id,
        role: 'member',
      });

      expect(await elevatedAudits(owner.id, organization.id)).toEqual([]);
      expect(await elevatedAudits(kiloAdminOwner.id, organization.id)).toEqual([]);
    });
  });

  describe('update procedure', () => {
    it('requires a free Teams seat to promote a billing manager to member', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Billing Manager Promotion', owner.id);
      await db
        .update(organizations)
        .set({ plan: 'teams', require_seats: true, seat_count: 1 })
        .where(eq(organizations.id, organization.id));
      await addUserToOrganization(organization.id, billingManagerUser.id, 'billing_manager');
      const caller = await createCallerForRouter(testRouter, owner.id);
      const input = { organizationId: organization.id, memberId: billingManagerUser.id };
      const readRole = async (memberId = input.memberId) => {
        const [membership] = await db
          .select({ role: organization_memberships.role })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, input.organizationId),
              eq(organization_memberships.kilo_user_id, memberId)
            )
          );
        return membership?.role;
      };

      await expect(getOrganizationSeatUsage(organization.id)).resolves.toEqual({
        used: 1,
        total: 1,
      });
      await expect(
        caller.organizations.members.update({ ...input, role: 'member' })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
      });
      await expect(readRole()).resolves.toBe('billing_manager');

      const bot = await insertTestUser({ is_bot: true });
      await addUserToOrganization(organization.id, bot.id, 'billing_manager');
      await caller.organizations.members.update({ ...input, memberId: bot.id, role: 'member' });
      await expect(readRole(bot.id)).resolves.toBe('member');
      await expect(getOrganizationSeatUsage(organization.id)).resolves.toEqual({
        used: 1,
        total: 1,
      });

      await db
        .update(organizations)
        .set({ seat_count: 2 })
        .where(eq(organizations.id, organization.id));
      await caller.organizations.members.update({ ...input, role: 'member' });
      await expect(readRole()).resolves.toBe('member');

      await caller.organizations.members.update({ ...input, role: 'billing_manager' });
      await expect(readRole()).resolves.toBe('billing_manager');
    });

    it('waits for a concurrent invitation before trying to take the last Teams seat', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Concurrent Seat Claims', owner.id);
      const organizationId = organization.id;
      await db
        .update(organizations)
        .set({ plan: 'teams', require_seats: true, seat_count: 2 })
        .where(eq(organizations.id, organizationId));
      const memberId = billingManagerUser.id;
      await addUserToOrganization(organizationId, memberId, 'billing_manager');
      const caller = await createCallerForRouter(testRouter, owner.id);
      const email = `${crypto.randomUUID()}@last-seat.example.com`;
      const { promise: lockHeld, resolve: signalLockHeld } = Promise.withResolvers<number>();
      const { promise: releaseGate, resolve: finishInvite } = Promise.withResolvers<void>();
      const invitation = db.transaction(async tx => {
        await lockOrganizationInvites(tx, organizationId);
        const backend = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
        const pid = backend.rows[0]?.pid;
        if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
        signalLockHeld(pid);
        await releaseGate;
        await assertInviteSeatCapacity(tx, organizationId, 'member');
        return inviteUserToOrganization(organizationId, owner.id, email, 'member', tx);
      });

      const holderPid = await Promise.race([
        lockHeld,
        invitation.then(() => {
          throw new Error('Invitation committed before releasing the lock gate');
        }),
      ]);
      const promotion = caller.organizations.members.update({
        organizationId,
        memberId,
        role: 'member',
      });
      const outcomes = Promise.allSettled([invitation, promotion]);
      try {
        let blocked = false;
        for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
          const waiting = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND wait_event = 'advisory'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          blocked = waiting.rows.length > 0;
        }
        expect(blocked).toBe(true);
      } finally {
        finishInvite();
        await outcomes;
      }

      const [inviteOutcome, promotionOutcome] = await outcomes;
      expect(inviteOutcome).toMatchObject({ status: 'fulfilled', value: { email } });
      expect(promotionOutcome).toMatchObject({
        status: 'rejected',
        reason: {
          code: 'PRECONDITION_FAILED',
          message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
        },
      });
      await expect(getOrganizationSeatUsage(organizationId)).resolves.toEqual({
        used: 2,
        total: 2,
      });
    }, 20000);

    it('should update member role for organization owner', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@owner-promote.example.com`,
        google_user_name: 'Owner Promote Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: targetUser.id,
        role: 'owner',
      });

      expect(result).toEqual({
        success: true,
        updated: 'role and limit',
      });
    });

    it('writes a change_role audit row naming the actor and both roles', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@role-change-audit.example.com`,
        google_user_name: 'Role Change Audit Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await caller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: targetUser.id,
        role: 'admin',
      });

      const auditRows = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.member.change_role'),
            eq(
              organization_audit_logs.message,
              `Changed role for user ${targetUser.google_user_email} from member to admin`
            )
          )
        );
      expect(auditRows).toEqual([
        expect.objectContaining({
          actor_id: regularUser.id,
          actor_email: regularUser.google_user_email,
          actor_name: regularUser.google_user_name,
        }),
      ]);
    });

    it('leaves zero audit rows when a role update fails', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@failed-role-update.example.com`,
        google_user_name: 'Failed Role Update Target',
        is_admin: false,
      });
      // The user is a member, so the pre-check passes and the mutation enters the
      // role-update transaction. The mocked update then fails inside it, so the
      // audit row written in the same transaction must roll back.
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      jest
        .mocked(updateUserRoleInOrganization)
        .mockResolvedValueOnce({ success: false, updated: 'none' });

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
          role: 'admin',
        })
      ).rejects.toThrow('Failed to update user role');

      const auditRows = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.member.change_role'),
            eq(organization_audit_logs.actor_id, regularUser.id)
          )
        );

      const rowsForTarget = auditRows.filter(row =>
        row.message.includes(targetUser.google_user_email)
      );
      expect(rowsForTarget).toHaveLength(0);
    });

    it('should update daily usage limit for organization owner', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: memberUser.id,
        dailyUsageLimitUsd: 50.0,
      });

      expect(result).toEqual({
        success: true,
        updated: 'limit',
      });
    });

    it('should throw FORBIDDEN error when user tries to change their own role', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: regularUser.id,
          role: 'member',
        })
      ).rejects.toThrow('You cannot change your own role');
    });

    it('throws FORBIDDEN when an organization admin tries to modify or remove their own daily usage limit', async () => {
      const ownerCaller = await createCallerForRouter(testRouter, regularUser.id);
      await ownerCaller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: orgAdminUser.id,
        dailyUsageLimitUsd: 25.0,
      });
      const beforeRows = await db
        .select()
        .from(organization_user_limits)
        .where(
          and(
            eq(organization_user_limits.organization_id, testOrganization.id),
            eq(organization_user_limits.kilo_user_id, orgAdminUser.id)
          )
        );
      expect(beforeRows).toHaveLength(1);

      const adminCaller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await expect(
        adminCaller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: orgAdminUser.id,
          dailyUsageLimitUsd: null,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'You cannot change your own daily usage limit',
      });

      await expect(
        adminCaller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: orgAdminUser.id,
          dailyUsageLimitUsd: 500.0,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'You cannot change your own daily usage limit',
      });

      const afterRows = await db
        .select()
        .from(organization_user_limits)
        .where(
          and(
            eq(organization_user_limits.organization_id, testOrganization.id),
            eq(organization_user_limits.kilo_user_id, orgAdminUser.id)
          )
        );
      expect(afterRows).toEqual(beforeRows);

      // Owners follow the same self-modification invariant.
      await expect(
        ownerCaller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: regularUser.id,
          dailyUsageLimitUsd: null,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'You cannot change your own daily usage limit',
      });
    });

    it('refuses an organization admin changing the daily usage limit of an owner', async () => {
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: regularUser.id,
          dailyUsageLimitUsd: 0,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Only an organization owner can manage owners',
      });
      expect(
        await db
          .select()
          .from(organization_user_limits)
          .where(
            and(
              eq(organization_user_limits.organization_id, testOrganization.id),
              eq(organization_user_limits.kilo_user_id, regularUser.id)
            )
          )
      ).toEqual([]);
    });

    it('refuses an organization admin setting the limit of a member promoted to owner meanwhile', async () => {
      const target = await insertTestUser();
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);
      const targetMembership = and(
        eq(organization_memberships.organization_id, testOrganization.id),
        eq(organization_memberships.kilo_user_id, target.id)
      );
      let pending: Promise<unknown> | undefined;
      try {
        await db.transaction(async tx => {
          await tx.update(organization_memberships).set({ role: 'owner' }).where(targetMembership);
          const {
            rows: [{ pid }],
          } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          let complete = false;
          pending = caller.organizations.members
            .update({
              organizationId: testOrganization.id,
              memberId: target.id,
              dailyUsageLimitUsd: 0,
            })
            .finally(() => {
              complete = true;
            });
          void pending.catch(() => undefined);
          let waiting = false;
          for (let attempt = 0; attempt < 2000 && !waiting && !complete; attempt++) {
            const result = await db.execute(
              sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`
            );
            waiting = result.rows.length > 0;
          }
          expect(waiting).toBe(true);
        });
        await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' });
      } finally {
        await pending?.catch(() => undefined);
      }
      expect(
        await db
          .select()
          .from(organization_user_limits)
          .where(eq(organization_user_limits.kilo_user_id, target.id))
      ).toEqual([]);
    });

    it('writes the limit sent together with a role change', async () => {
      const target = await insertTestUser();
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await caller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: target.id,
        role: 'billing_manager',
        dailyUsageLimitUsd: 12,
      });

      expect(
        await db
          .select({ limit: organization_user_limits.microdollar_limit })
          .from(organization_user_limits)
          .where(eq(organization_user_limits.kilo_user_id, target.id))
      ).toEqual([{ limit: 12_000_000 }]);
    });

    it('lets an organization admin update a member role, matching owner authority', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@org-admin-update.example.com`,
        google_user_name: 'Org Admin Update Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      const result = await caller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: targetUser.id,
        role: 'billing_manager',
      });

      expect(result).toEqual({ success: true, updated: 'role and limit' });
    });

    it('lets an organization admin grant the admin role', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@org-admin-grant-admin.example.com`,
        google_user_name: 'Org Admin Grant Admin Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      const result = await caller.organizations.members.update({
        organizationId: testOrganization.id,
        memberId: targetUser.id,
        role: 'admin',
      });

      expect(result).toEqual({ success: true, updated: 'role and limit' });
    });

    it('does not let an administrator change a target promoted after admission', async () => {
      const target = await insertTestUser();
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);
      const real = jest.requireActual<{
        updateUserRoleInOrganization: typeof updateUserRoleInOrganization;
      }>('@kilocode/web-shared/lib/organizations/organizations');
      jest.mocked(updateUserRoleInOrganization).mockImplementationOnce(async (...args) => {
        await real.updateUserRoleInOrganization(testOrganization.id, target.id, 'owner');
        return real.updateUserRoleInOrganization(...args);
      });
      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: target.id,
          role: 'admin',
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const [membership] = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, target.id)
          )
        );
      expect(membership?.role).toBe('owner');
    });

    it('waits for a concurrent parent deletion before admitting inherited owner authority', async () => {
      const actor = await insertTestUser();
      const target = await insertTestUser();
      const parent = crypto.randomUUID();
      const child = crypto.randomUUID();
      await db.insert(organizations).values({ id: parent, name: 'Parent authority' });
      await db
        .insert(organizations)
        .values({ id: child, name: 'Child authority', parent_organization_id: parent });
      await db.insert(organization_memberships).values([
        { organization_id: parent, kilo_user_id: actor.id, role: 'owner' },
        { organization_id: child, kilo_user_id: target.id, role: 'member' },
      ]);
      const caller = await createCallerForRouter(testRouter, actor.id);
      const real = jest.requireActual<{
        updateUserRoleInOrganization: typeof updateUserRoleInOrganization;
      }>('@kilocode/web-shared/lib/organizations/organizations');
      jest.mocked(updateUserRoleInOrganization).mockImplementationOnce(async (...args) => {
        let pending: Promise<unknown> | undefined;
        try {
          await db.transaction(async tx => {
            await tx
              .update(organizations)
              .set({ deleted_at: new Date().toISOString() })
              .where(eq(organizations.id, parent));
            const {
              rows: [{ pid }],
            } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
            let complete = false;
            const update = real.updateUserRoleInOrganization(...args).finally(() => {
              complete = true;
            });
            pending = update;
            void update.catch(() => undefined);
            let waiting = false;
            for (let attempt = 0; attempt < 2000 && !waiting && !complete; attempt++) {
              const result = await db.execute(
                sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`
              );
              waiting = result.rows.length > 0;
            }
            expect(waiting).toBe(true);
          });
          await pending;
          throw new Error('Deleted parent must not authorize a role write');
        } finally {
          await pending?.catch(() => undefined);
        }
      });
      await expect(
        caller.organizations.members.update({
          organizationId: child,
          memberId: target.id,
          role: 'owner',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      const [member] = await db
        .select()
        .from(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, target.id));
      expect(member.role).toBe('member');
    });

    it('rejects an organization admin granting the owner role', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@org-admin-promote.example.com`,
        google_user_name: 'Org Admin Promote Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
          role: 'owner',
        })
      ).rejects.toThrow('Only an organization owner can manage owners');
    });

    it('rejects an organization admin changing an existing owner role', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@org-admin-demote.example.com`,
        google_user_name: 'Org Admin Demote Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'owner');

      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
          role: 'member',
        })
      ).rejects.toThrow('Only an organization owner can manage owners');
    });

    it('should throw FORBIDDEN error when non-owner tries to assign owner role', async () => {
      const targetUser = await insertTestUser({
        google_user_email: 'target-role-update@example.com',
        google_user_name: 'Target Role Update User',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, memberUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
          role: 'owner',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should reject billing managers promoting members to owner', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@billing-manager-promote.example.com`,
        google_user_name: 'Billing Manager Promote Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
          role: 'owner',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should reject billing managers changing owner roles', async () => {
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: regularUser.id,
          role: 'member',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should reject billing managers updating member usage limits', async () => {
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          dailyUsageLimitUsd: 50.0,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should throw UNAUTHORIZED error for non-member users', async () => {
      const caller = await createCallerForRouter(testRouter, nonMemberUser.id);

      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          role: 'owner',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('lets a parent owner manage a child member without a direct child membership', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@inherited-child-update-owner.example.com`,
        is_admin: false,
      });
      const childMember = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@inherited-child-update-member.example.com`,
        is_admin: false,
      });
      const child = await createOrganization('Inherited Child Members Update', childOwner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: testOrganization.id, require_seats: false })
        .where(eq(organizations.id, child.id));
      await addUserToOrganization(child.id, childMember.id, 'member');

      try {
        const directMembership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          ),
        });
        expect(directMembership).toBeUndefined();

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.organizations.members.update({
          organizationId: child.id,
          memberId: childMember.id,
          role: 'admin',
        });

        expect(result).toEqual({ success: true, updated: 'role and limit' });
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, childMember.id)
          ),
        });
        expect(membership?.role).toBe('admin');
      } finally {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, child.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
      }
    });

    it('should validate input schema', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Test invalid UUID
      await expect(
        caller.organizations.members.update({
          organizationId: 'invalid-uuid',
          memberId: memberUser.id,
          role: 'owner',
        })
      ).rejects.toThrow();

      // Test invalid daily usage limit (too high)
      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          dailyUsageLimitUsd: 3000, // Over MAX_DAILY_LIMIT_USD
        })
      ).rejects.toThrow();

      // Test invalid daily usage limit (negative)
      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          dailyUsageLimitUsd: -10,
        })
      ).rejects.toThrow();
    });

    it.each(['owner', 'admin', 'billing_manager'] as const)(
      'revokes inherited-only child resources, streams, caches, and worker instances when downgrading %s to member',
      async previousRole => {
        const parentOwner = await insertTestUser({
          google_user_email: `parent-downgrade-owner-${previousRole}-${crypto.randomUUID()}@example.com`,
          google_user_name: 'Parent Downgrade Owner',
        });
        const target = await insertTestUser({
          google_user_email: `parent-downgrade-target-${previousRole}-${crypto.randomUUID()}@example.com`,
          google_user_name: 'Parent Downgrade Target',
        });
        const parent = await createOrganizationWithSeats(
          `Downgrade Parent ${previousRole}`,
          parentOwner.id
        );
        const inheritedChild = await createOrganization(
          `Downgrade Inherited Child ${previousRole}`,
          parentOwner.id
        );
        const retainedChild = await createOrganization(
          `Downgrade Retained Child ${previousRole}`,
          parentOwner.id
        );
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id, require_seats: false })
          .where(inArray(organizations.id, [inheritedChild.id, retainedChild.id]));
        await addUserToOrganization(parent.id, target.id, previousRole);
        await addUserToOrganization(retainedChild.id, target.id, 'member');

        const [inheritedInstance] = await db
          .insert(kiloclaw_instances)
          .values({
            user_id: target.id,
            sandbox_id: `downgrade-inherited-${crypto.randomUUID()}`,
            organization_id: inheritedChild.id,
          })
          .returning({ id: kiloclaw_instances.id });
        const [retainedInstance] = await db
          .insert(kiloclaw_instances)
          .values({
            user_id: target.id,
            sandbox_id: `downgrade-retained-${crypto.randomUUID()}`,
            organization_id: retainedChild.id,
          })
          .returning({ id: kiloclaw_instances.id });
        const inheritedSessionId = `ses_${crypto.randomUUID()}`;
        const retainedSessionId = `ses_${crypto.randomUUID()}`;
        const inheritedPublicId = crypto.randomUUID();
        const retainedPublicId = crypto.randomUUID();
        await db.insert(cli_sessions_v2).values([
          {
            session_id: inheritedSessionId,
            kilo_user_id: target.id,
            organization_id: inheritedChild.id,
            public_id: inheritedPublicId,
          },
          {
            session_id: retainedSessionId,
            kilo_user_id: target.id,
            organization_id: retainedChild.id,
            public_id: retainedPublicId,
          },
        ]);
        const inheritedShareId = crypto.randomUUID();
        const retainedShareId = crypto.randomUUID();
        await db.insert(shared_cloud_agent_sessions).values([
          {
            public_id: inheritedShareId,
            kilo_user_id: target.id,
            organization_id: inheritedChild.id,
            session_id: inheritedSessionId,
            cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
          },
          {
            public_id: retainedShareId,
            kilo_user_id: target.id,
            organization_id: retainedChild.id,
            session_id: retainedSessionId,
            cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
          },
        ]);

        jest.mocked(invalidateOrganizationSessionAccess).mockClear();
        jest.mocked(closeCloudAgentOrgStreams).mockClear();
        mockKiloClawDestroy.mockClear();

        try {
          const caller = await createCallerForRouter(testRouter, parentOwner.id);
          await caller.organizations.members.update({
            organizationId: parent.id,
            memberId: target.id,
            role: 'member',
          });

          const [afterInheritedInstance] = await db
            .select({ destroyedAt: kiloclaw_instances.destroyed_at })
            .from(kiloclaw_instances)
            .where(eq(kiloclaw_instances.id, inheritedInstance.id));
          const [afterRetainedInstance] = await db
            .select({ destroyedAt: kiloclaw_instances.destroyed_at })
            .from(kiloclaw_instances)
            .where(eq(kiloclaw_instances.id, retainedInstance.id));
          expect(afterInheritedInstance?.destroyedAt).not.toBeNull();
          expect(afterRetainedInstance?.destroyedAt).toBeNull();

          const [afterInheritedSession] = await db
            .select({ publicId: cli_sessions_v2.public_id })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, inheritedSessionId));
          const [afterRetainedSession] = await db
            .select({ publicId: cli_sessions_v2.public_id })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, retainedSessionId));
          expect(afterInheritedSession?.publicId).toBeNull();
          expect(afterRetainedSession?.publicId).toBe(retainedPublicId);

          const [afterInheritedShare] = await db
            .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
            .from(shared_cloud_agent_sessions)
            .where(eq(shared_cloud_agent_sessions.public_id, inheritedShareId));
          const [afterRetainedShare] = await db
            .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
            .from(shared_cloud_agent_sessions)
            .where(eq(shared_cloud_agent_sessions.public_id, retainedShareId));
          expect(afterInheritedShare?.revokedAt).not.toBeNull();
          expect(afterRetainedShare?.revokedAt).toBeNull();

          expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
            target.id,
            inheritedChild.id,
            { allSessions: true }
          );
          expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalledWith(
            target.id,
            retainedChild.id,
            expect.anything()
          );
          expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(target.id, inheritedChild.id);
          expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(target.id, retainedChild.id);
          expect(mockKiloClawDestroy).toHaveBeenCalledTimes(1);
          expect(mockKiloClawDestroy).toHaveBeenCalledWith(target.id, inheritedInstance.id, {
            reason: 'org_member_cleanup',
            signal: expect.any(AbortSignal),
          });
        } finally {
          await db
            .delete(kiloclaw_instances)
            .where(inArray(kiloclaw_instances.id, [inheritedInstance.id, retainedInstance.id]));
          await db
            .delete(shared_cloud_agent_sessions)
            .where(
              inArray(shared_cloud_agent_sessions.public_id, [inheritedShareId, retainedShareId])
            );
          await db
            .delete(cli_sessions_v2)
            .where(inArray(cli_sessions_v2.session_id, [inheritedSessionId, retainedSessionId]));
          await db
            .update(organizations)
            .set({ parent_organization_id: null })
            .where(inArray(organizations.id, [inheritedChild.id, retainedChild.id]));
          await db
            .delete(organizations)
            .where(inArray(organizations.id, [inheritedChild.id, retainedChild.id, parent.id]));
        }
      }
    );

    it('maps OrganizationRoleUpdateLimitError to PRECONDITION_FAILED', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@role-limit.example.com`,
        google_user_name: 'Role Limit Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'billing_manager');

      jest
        .mocked(updateUserRoleInOrganization)
        .mockRejectedValueOnce(new OrganizationRoleUpdateLimitError());

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.organizations.members.update({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
          role: 'member',
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: new OrganizationRoleUpdateLimitError().message,
      });
    });
  });

  describe('setChildMemberships procedure', () => {
    async function createChildOrganization(name: string, ownerId: string): Promise<Organization> {
      const child = await createOrganization(name, ownerId);
      await db
        .update(organizations)
        .set({ parent_organization_id: testOrganization.id, require_seats: false })
        .where(eq(organizations.id, child.id));
      return child;
    }

    async function cleanupChildOrganizations(childOrganizationIds: string[]): Promise<void> {
      if (childOrganizationIds.length === 0) return;
      for (const childOrganizationId of childOrganizationIds) {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganizationId));
        await db.delete(organizations).where(eq(organizations.id, childOrganizationId));
      }
    }

    it('enforce denies an admin with no parent membership', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const child = await createChildOrganization('Enforced Child Members', childOwner.id);
      const kiloAdmin = await insertTestUser({ is_admin: true });
      try {
        await expect(
          (
            await createCallerForRouter(testRouter, kiloAdmin.id)
          ).organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [child.id],
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('enforce uses a real billing-manager role for an admin', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const child = await createChildOrganization('Enforced Billing Child', childOwner.id);
      const kiloAdmin = await insertTestUser({ is_admin: true });
      await addUserToOrganization(testOrganization.id, kiloAdmin.id, 'billing_manager');
      try {
        const result = await (
          await createCallerForRouter(testRouter, kiloAdmin.id)
        ).organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [child.id],
        });
        expect(result.added).toEqual([child.id]);
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('enforce uses a real admin role for an admin', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      const child = await createChildOrganization('Enforced Admin Child', childOwner.id);
      const kiloAdmin = await insertTestUser({ is_admin: true });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      await addUserToOrganization(testOrganization.id, kiloAdmin.id, 'admin');
      try {
        const caller = await createCallerForRouter(testRouter, kiloAdmin.id);
        const input = { organizationId: testOrganization.id, memberId: target.id };
        await expect(
          caller.organizations.members.setChildMemberships({
            ...input,
            childOrganizationIds: [child.id],
          })
        ).resolves.toEqual({ success: true, added: [child.id], removed: [] });
        await expect(
          caller.organizations.members.setChildMemberships({ ...input, childOrganizationIds: [] })
        ).resolves.toEqual({ success: true, added: [], removed: [child.id] });

        const audits = await db
          .select()
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.actor_id, kiloAdmin.id),
              eq(admin_action_audit_logs.target_id, testOrganization.id),
              eq(admin_action_audit_logs.action, 'organization.child_memberships.set')
            )
          );
        expect(audits).toEqual([]);
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('enforce denies a support write grant without a qualifying parent role', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      const child = await createChildOrganization('Enforced Support Child', childOwner.id);
      const kiloAdmin = await insertTestUser({ is_admin: true });
      const approver = await insertTestUser({ is_admin: true });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const now = new Date();
      await db.insert(support_access_grants).values({
        actor_kilo_user_id: kiloAdmin.id,
        organization_id: testOrganization.id,
        action_class: 'support_write',
        status: 'active',
        reason: 'investigating a customer report',
        approved_by_kilo_user_id: approver.id,
        decided_at: now.toISOString(),
        requested_duration_seconds: 900,
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
      });
      try {
        await expect(
          (
            await createCallerForRouter(testRouter, kiloAdmin.id)
          ).organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: target.id,
            childOrganizationIds: [child.id],
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, target.id)
          ),
        });
        expect(membership).toBeUndefined();
      } finally {
        await db
          .delete(support_access_grants)
          .where(eq(support_access_grants.actor_kilo_user_id, kiloAdmin.id));
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('allows parent owners to assign parent members to child organizations', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@child-owner.example.com`,
        google_user_name: 'Child Owner',
        is_admin: false,
      });
      const childA = await createChildOrganization('Child Members A', childOwner.id);
      const childB = await createChildOrganization('Child Members B', childOwner.id);
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      try {
        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [childA.id, childB.id],
        });

        expect(result).toEqual({ success: true, added: [childA.id, childB.id], removed: [] });
        const rows = await db
          .select({ organizationId: organization_memberships.organization_id })
          .from(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, memberUser.id));
        expect(rows.map(row => row.organizationId)).toEqual(
          expect.arrayContaining([childA.id, childB.id])
        );
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [childB.id],
          })
        ).resolves.toEqual({ success: true, added: [], removed: [childA.id] });
      } finally {
        await cleanupChildOrganizations([childA.id, childB.id]);
      }
    });

    it('allows parent billing managers to assign parent members to child organizations as members', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@billing-child-owner.example.com`,
        google_user_name: 'Billing Child Owner',
        is_admin: false,
      });
      const child = await createChildOrganization('Billing Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      try {
        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [child.id],
        });

        expect(result).toEqual({ success: true, added: [child.id], removed: [] });
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [],
          })
        ).resolves.toEqual({ success: true, added: [], removed: [child.id] });
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('allows parent admins to add and remove ordinary child memberships', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const child = await createChildOrganization('Admin Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);
      const input = { organizationId: testOrganization.id, memberId: target.id };
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            ...input,
            childOrganizationIds: [child.id],
          })
        ).resolves.toEqual({ success: true, added: [child.id], removed: [] });

        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, target.id)
          ),
        });
        expect(membership?.role).toBe('member');

        await expect(
          caller.organizations.members.setChildMemberships({ ...input, childOrganizationIds: [] })
        ).resolves.toEqual({ success: true, added: [], removed: [child.id] });

        const remainingMembership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, target.id)
          ),
        });
        expect(remainingMembership).toBeUndefined();
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(target.id, child.id);
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('records the parent organization name on child membership audit rows', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const child = await createChildOrganization('Parent Name Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);
      const input = { organizationId: testOrganization.id, memberId: target.id };

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            ...input,
            childOrganizationIds: [child.id],
          })
        ).resolves.toEqual({ success: true, added: [child.id], removed: [] });

        const addedAudits = await db
          .select()
          .from(organization_audit_logs)
          .where(
            and(
              eq(organization_audit_logs.organization_id, child.id),
              sql`${organization_audit_logs.details}->>'id' = 'member.parentAdded'`
            )
          );
        expect(addedAudits).toHaveLength(1);
        expect(addedAudits[0].details).toMatchObject({
          id: 'member.parentAdded',
          parent: testOrganization.name,
        });
        expect(addedAudits[0].details).not.toMatchObject({ parent: testOrganization.id });

        await expect(
          caller.organizations.members.setChildMemberships({ ...input, childOrganizationIds: [] })
        ).resolves.toEqual({ success: true, added: [], removed: [child.id] });

        const removedAudits = await db
          .select()
          .from(organization_audit_logs)
          .where(
            and(
              eq(organization_audit_logs.organization_id, child.id),
              sql`${organization_audit_logs.details}->>'id' = 'member.parentRemoved'`
            )
          );
        expect(removedAudits).toHaveLength(1);
        expect(removedAudits[0].details).toMatchObject({
          id: 'member.parentRemoved',
          parent: testOrganization.name,
        });
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('clears a child removal tombstone when re-adding a parent member to the child', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const child = await createChildOrganization('Child Tombstone Clear', childOwner.id);
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      try {
        await db.insert(organization_membership_removals).values({
          organization_id: child.id,
          kilo_user_id: target.id,
          previous_role: 'member',
        });

        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: target.id,
            childOrganizationIds: [child.id],
          })
        ).resolves.toEqual({ success: true, added: [child.id], removed: [] });

        const [tombstone] = await db
          .select({ id: organization_membership_removals.id })
          .from(organization_membership_removals)
          .where(
            and(
              eq(organization_membership_removals.organization_id, child.id),
              eq(organization_membership_removals.kilo_user_id, target.id)
            )
          );
        expect(tombstone).toBeUndefined();
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    async function childMembershipAdminRows(actorId: string) {
      return db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, actorId),
            eq(admin_action_audit_logs.action, 'organization.child_memberships.set')
          )
        );
    }

    it('refuses a Kilo admin without a direct billing role over a bearer credential', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      const kiloAdmin = await insertTestUser({ is_admin: true });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      await addUserToOrganization(testOrganization.id, kiloAdmin.id, 'member');
      const child = await createChildOrganization('Bearer Staff Child Members', childOwner.id);
      try {
        await expect(
          (
            await createBearerCallerForRouter(testRouter, kiloAdmin.id)
          ).organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: target.id,
            childOrganizationIds: [child.id],
          })
        ).rejects.toMatchObject({ code: expect.stringMatching(/^(FORBIDDEN|UNAUTHORIZED)$/) });
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, target.id)
          ),
        });
        expect(membership).toBeUndefined();
        expect(await childMembershipAdminRows(kiloAdmin.id)).toEqual([]);
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('rejects parent members assigning or removing child memberships', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@member-child-owner.example.com`,
        google_user_name: 'Member Child Owner',
        is_admin: false,
      });
      const child = await createChildOrganization('Member Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, memberUser.id);

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [child.id],
          })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You do not have the required organizational role to access this feature',
        });
        const deniedAssignment = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, memberUser.id)
          ),
        });
        expect(deniedAssignment).toBeUndefined();

        await addUserToOrganization(child.id, billingManagerUser.id, 'member');
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: billingManagerUser.id,
            childOrganizationIds: [],
          })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You do not have the required organizational role to access this feature',
        });
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, billingManagerUser.id)
          ),
        });
        expect(membership?.role).toBe('member');
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('rejects outsiders assigning or removing child memberships', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const child = await createChildOrganization('Outsider Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, nonMemberUser.id);
      const input = { organizationId: testOrganization.id, memberId: target.id };

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            ...input,
            childOrganizationIds: [child.id],
          })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You do not have access to this organization',
        });
        const deniedAssignment = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, target.id)
          ),
        });
        expect(deniedAssignment).toBeUndefined();

        await addUserToOrganization(child.id, target.id, 'member');
        await expect(
          caller.organizations.members.setChildMemberships({ ...input, childOrganizationIds: [] })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You do not have access to this organization',
        });

        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, target.id)
          ),
        });
        expect(membership?.role).toBe('member');
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it.each(['owner', 'admin', 'billing_manager'] as const)(
      'rejects an inherited parent %s without a direct privileged membership',
      async role => {
        const grandparentOwner = await insertTestUser({ is_admin: false });
        const actor = await insertTestUser({ is_admin: false });
        const grandparent = await createOrganization('Grandparent Members', grandparentOwner.id);
        const childOwner = await insertTestUser({ is_admin: false });
        const target = await insertTestUser({ is_admin: false });
        await addUserToOrganization(grandparent.id, actor.id, role);
        await addUserToOrganization(testOrganization.id, target.id, 'member');
        const child = await createChildOrganization('Inherited Actor Child Members', childOwner.id);
        const caller = await createCallerForRouter(testRouter, actor.id);

        try {
          await db
            .update(organizations)
            .set({ parent_organization_id: grandparent.id })
            .where(eq(organizations.id, testOrganization.id));
          await expect(
            caller.organizations.members.setChildMemberships({
              organizationId: testOrganization.id,
              memberId: target.id,
              childOrganizationIds: [child.id],
            })
          ).rejects.toMatchObject({
            code: 'UNAUTHORIZED',
            message: 'You do not have the required organizational role to access this feature',
          });

          await addUserToOrganization(testOrganization.id, actor.id, 'member');
          await expect(
            caller.organizations.members.setChildMemberships({
              organizationId: testOrganization.id,
              memberId: target.id,
              childOrganizationIds: [child.id],
            })
          ).rejects.toMatchObject({
            code: 'UNAUTHORIZED',
            message: 'You do not have the required organizational role to access this feature',
          });

          const membership = await db.query.organization_memberships.findFirst({
            where: and(
              eq(organization_memberships.organization_id, child.id),
              eq(organization_memberships.kilo_user_id, target.id)
            ),
          });
          expect(membership).toBeUndefined();
        } finally {
          await cleanupChildOrganizations([child.id]);
          await db
            .update(organizations)
            .set({ parent_organization_id: null })
            .where(eq(organizations.id, testOrganization.id));
          await db.delete(organizations).where(eq(organizations.id, grandparent.id));
        }
      }
    );

    it('rejects parent admins assigning service accounts', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const bot = await insertTestUser({ is_bot: true });
      await addUserToOrganization(testOrganization.id, bot.id, 'member');
      const child = await createChildOrganization('Bot Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: bot.id,
            childOrganizationIds: [child.id],
          })
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
          message: 'User is not a member of the parent organization',
        });

        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, bot.id)
          ),
        });
        expect(membership).toBeUndefined();
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('rejects assigning users who are not parent organization members', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@non-parent-child-owner.example.com`,
        google_user_name: 'Non Parent Child Owner',
        is_admin: false,
      });
      const child = await createChildOrganization('Non Parent Child Members', childOwner.id);
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: nonMemberUser.id,
            childOrganizationIds: [child.id],
          })
        ).rejects.toThrow('User is not a member of the parent organization');
      } finally {
        await cleanupChildOrganizations([child.id]);
      }
    });

    it('rejects assigning members to organizations that are not direct children', async () => {
      const unrelatedOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@unrelated-child-owner.example.com`,
        google_user_name: 'Unrelated Child Owner',
        is_admin: false,
      });
      const unrelatedOrganization = await createOrganization(
        'Unrelated Members Org',
        unrelatedOwner.id
      );
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [unrelatedOrganization.id],
          })
        ).rejects.toThrow('Selected organizations must be direct child organizations');
      } finally {
        await db.delete(organizations).where(eq(organizations.id, unrelatedOrganization.id));
      }
    });

    it.each(['owner', 'admin', 'billing_manager'] as const)(
      'rejects a billing manager omitting a child %s membership without partial changes',
      async role => {
        const childOwner = await insertTestUser({ is_admin: false });
        const elevatedChild = await createChildOrganization('Elevated Child', childOwner.id);
        const existingChild = await createChildOrganization('Existing Member Child', childOwner.id);
        const newChild = await createChildOrganization('New Member Child', childOwner.id);
        const childIds = [elevatedChild.id, existingChild.id, newChild.id];
        await addUserToOrganization(elevatedChild.id, memberUser.id, role);
        await addUserToOrganization(existingChild.id, memberUser.id, 'member');
        jest.mocked(invalidateOrganizationSessionAccess).mockClear();
        const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

        try {
          await expect(
            caller.organizations.members.setChildMemberships({
              organizationId: testOrganization.id,
              memberId: memberUser.id,
              childOrganizationIds: [newChild.id],
            })
          ).rejects.toMatchObject({
            code: 'FORBIDDEN',
            message: 'Elevated child team memberships must be managed in the child team',
          });

          const rows = await db
            .select({
              organizationId: organization_memberships.organization_id,
              role: organization_memberships.role,
            })
            .from(organization_memberships)
            .where(
              and(
                eq(organization_memberships.kilo_user_id, memberUser.id),
                inArray(organization_memberships.organization_id, childIds)
              )
            );
          expect(rows).toEqual(
            expect.arrayContaining([
              { organizationId: elevatedChild.id, role },
              { organizationId: existingChild.id, role: 'member' },
            ])
          );
          expect(rows).toHaveLength(2);
          const audits = await db
            .select()
            .from(organization_audit_logs)
            .where(inArray(organization_audit_logs.organization_id, childIds));
          expect(audits).toEqual([]);
          expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
        } finally {
          await cleanupChildOrganizations(childIds);
        }
      }
    );

    // The refused change is still an admin-bypass write for a Kilo admin, so it
    // records a failure row; the parent owner acts within their own role.
    it.each([['parent owner', () => regularUser.id, []]])(
      'rejects an omitted elevated membership for a %s',
      async (_label, getActorId, expectedFailureCodes) => {
        const childOwner = await insertTestUser({ is_admin: false });
        const child = await createChildOrganization('Protected Child', childOwner.id);
        await addUserToOrganization(child.id, memberUser.id, 'owner');
        const caller = await createSessionCallerForRouter(testRouter, getActorId());
        jest.mocked(invalidateOrganizationSessionAccess).mockClear();
        const readActorAudits = () =>
          db
            .select({
              id: admin_action_audit_logs.id,
              outcome: admin_action_audit_logs.outcome,
              metadata: admin_action_audit_logs.metadata,
            })
            .from(admin_action_audit_logs)
            .where(
              and(
                eq(admin_action_audit_logs.actor_id, getActorId()),
                eq(admin_action_audit_logs.target_id, testOrganization.id),
                eq(admin_action_audit_logs.action, 'organization.child_memberships.set')
              )
            )
            .orderBy(admin_action_audit_logs.id);

        try {
          const auditsBefore = await readActorAudits();
          await expect(
            caller.organizations.members.setChildMemberships({
              organizationId: testOrganization.id,
              memberId: memberUser.id,
              childOrganizationIds: [],
            })
          ).rejects.toMatchObject({
            code: 'FORBIDDEN',
            message: 'Elevated child team memberships must be managed in the child team',
          });

          const membership = await db.query.organization_memberships.findFirst({
            where: and(
              eq(organization_memberships.organization_id, child.id),
              eq(organization_memberships.kilo_user_id, memberUser.id)
            ),
          });
          expect(membership?.role).toBe('owner');
          expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
          const beforeIds = new Set(auditsBefore.map(audit => audit.id));
          const newAudits = (await readActorAudits()).filter(audit => !beforeIds.has(audit.id));
          expect(newAudits).toEqual(
            expectedFailureCodes.map(errorCode =>
              expect.objectContaining({
                outcome: 'failure',
                metadata: expect.objectContaining({ errorCode }),
              })
            )
          );
        } finally {
          await cleanupChildOrganizations([child.id]);
        }
      }
    );

    it('removes a member while retaining a selected elevated child membership', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const elevatedChild = await createChildOrganization('Selected Elevated Child', childOwner.id);
      const memberChild = await createChildOrganization('Removable Member Child', childOwner.id);
      const newChild = await createChildOrganization('Added Member Child', childOwner.id);
      const childIds = [elevatedChild.id, memberChild.id, newChild.id];
      await addUserToOrganization(elevatedChild.id, memberUser.id, 'admin');
      await addUserToOrganization(memberChild.id, memberUser.id, 'member');
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      try {
        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [elevatedChild.id, newChild.id],
        });

        expect(result).toEqual({ success: true, added: [newChild.id], removed: [memberChild.id] });
        const rows = await db
          .select({
            organizationId: organization_memberships.organization_id,
            role: organization_memberships.role,
          })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, memberUser.id),
              inArray(organization_memberships.organization_id, childIds)
            )
          );
        expect(rows).toEqual(
          expect.arrayContaining([
            { organizationId: elevatedChild.id, role: 'admin' },
            { organizationId: newChild.id, role: 'member' },
          ])
        );
        expect(rows).toHaveLength(2);
        const audits = await db
          .select({
            organizationId: organization_audit_logs.organization_id,
            action: organization_audit_logs.action,
          })
          .from(organization_audit_logs)
          .where(inArray(organization_audit_logs.organization_id, childIds));
        expect(audits).toEqual(
          expect.arrayContaining([
            { organizationId: newChild.id, action: 'organization.member.admin_add' },
            { organizationId: memberChild.id, action: 'organization.member.remove' },
          ])
        );
        expect(audits).toHaveLength(2);
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(1);
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          memberUser.id,
          memberChild.id
        );
      } finally {
        await cleanupChildOrganizations(childIds);
      }
    });

    it.each([
      { role: 'owner', outcome: 'commit' },
      { role: 'admin', outcome: 'commit' },
      { role: 'billing_manager', outcome: 'commit' },
      { role: 'owner', outcome: 'rollback' },
      { role: 'admin', outcome: 'rollback' },
      { role: 'billing_manager', outcome: 'rollback' },
    ] as const)(
      'waits for the $outcome of a concurrent $role demotion before deciding removal',
      async ({ role, outcome }) => {
        const childOwner = await insertTestUser({ is_admin: false });
        const child = await createChildOrganization('Concurrent Demotion Child', childOwner.id);
        await addUserToOrganization(child.id, memberUser.id, role);
        const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
        jest.mocked(invalidateOrganizationSessionAccess).mockClear();
        const demoted = Promise.withResolvers<number>();
        const allowCompletion = Promise.withResolvers<void>();
        const rollbackError = new Error('Demotion rolled back');
        const demotion = withWebAuthorityWriter(async tx => {
          await updateUserRoleInOrganization(child.id, memberUser.id, 'member', { tx });
          const result = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const pid = result.rows[0]?.pid;
          if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          demoted.resolve(pid);
          await allowCompletion.promise;
          if (outcome === 'rollback') throw rollbackError;
        }).then(
          value => ({ value }),
          (error: unknown) => {
            demoted.reject(error);
            return { error };
          }
        );
        const holderPid = await demoted.promise;
        let requestFinished = false;
        const attempt = caller.organizations.members
          .setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [],
          })
          .then(
            value => {
              requestFinished = true;
              return { value };
            },
            (error: unknown) => {
              requestFinished = true;
              return { error };
            }
          );

        try {
          let blocked = false;
          for (let i = 0; i < 2000 && !blocked && !requestFinished; i += 1) {
            const waiting = await db.execute(sql`
              SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND ${holderPid} = ANY(pg_blocking_pids(pid))
            `);
            blocked = waiting.rows.length > 0;
            if (!blocked) await new Promise<void>(resolve => setImmediate(resolve));
          }
          expect(blocked).toBe(true);
          expect(requestFinished).toBe(false);
          allowCompletion.resolve();

          if (outcome === 'commit') {
            expect(await demotion).toEqual({ value: undefined });
            expect(await attempt).toEqual({
              value: { success: true, added: [], removed: [child.id] },
            });
          } else {
            expect(await demotion).toEqual({ error: rollbackError });
            expect(await attempt).toMatchObject({
              error: {
                code: 'FORBIDDEN',
                message: 'Elevated child team memberships must be managed in the child team',
              },
            });
          }

          const membership = await db.query.organization_memberships.findFirst({
            where: and(
              eq(organization_memberships.organization_id, child.id),
              eq(organization_memberships.kilo_user_id, memberUser.id)
            ),
          });
          const audits = await db
            .select({ action: organization_audit_logs.action })
            .from(organization_audit_logs)
            .where(eq(organization_audit_logs.organization_id, child.id));
          const removals = await db
            .select()
            .from(organization_membership_removals)
            .where(eq(organization_membership_removals.organization_id, child.id));

          if (outcome === 'commit') {
            expect(membership).toBeUndefined();
            expect(audits).toEqual([{ action: 'organization.member.remove' }]);
            expect(removals).toHaveLength(1);
            expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(1);
            expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
              memberUser.id,
              child.id
            );
          } else {
            expect(membership?.role).toBe(role);
            expect(audits).toEqual([]);
            expect(removals).toEqual([]);
            expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
          }
        } finally {
          allowCompletion.resolve();
          await demotion;
          await attempt;
          await cleanupChildOrganizations([child.id]);
        }
      },
      20_000
    );

    it('rolls back earlier changes when a later omitted membership is elevated', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const children = await Promise.all([
        createChildOrganization('Earlier Addition Child', childOwner.id),
        createChildOrganization('Earlier Removal Child', childOwner.id),
        createChildOrganization('Later Elevated Child', childOwner.id),
      ]);
      const childIds = children.map(child => child.id).sort();
      const [addedChildId, removedChildId, elevatedChildId] = childIds;
      if (!addedChildId || !removedChildId || !elevatedChildId) {
        throw new Error('Child organization IDs unavailable');
      }
      await addUserToOrganization(removedChildId, memberUser.id, 'member');
      await addUserToOrganization(elevatedChildId, memberUser.id, 'admin');
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      const createAudits = jest.mocked(createAuditLogs);
      createAudits.mockClear();
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [addedChildId],
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(createAudits).not.toHaveBeenCalled();

        const memberships = await db
          .select({
            organizationId: organization_memberships.organization_id,
            role: organization_memberships.role,
          })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, memberUser.id),
              inArray(organization_memberships.organization_id, childIds)
            )
          )
          .orderBy(organization_memberships.organization_id);
        expect(memberships).toEqual([
          { organizationId: removedChildId, role: 'member' },
          { organizationId: elevatedChildId, role: 'admin' },
        ]);
        const audits = await db
          .select()
          .from(organization_audit_logs)
          .where(inArray(organization_audit_logs.organization_id, childIds));
        const removals = await db
          .select()
          .from(organization_membership_removals)
          .where(inArray(organization_membership_removals.organization_id, childIds));
        expect(audits).toEqual([]);
        expect(removals).toEqual([]);
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
      } finally {
        await cleanupChildOrganizations(childIds);
      }
    });

    it('refuses removal when a concurrent child role promotion commits first', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const existingChild = await createChildOrganization(
        'Concurrent Promotion Child',
        childOwner.id
      );
      const newChild = await createChildOrganization('Concurrent Addition Child', childOwner.id);
      const childIds = [existingChild.id, newChild.id];
      await addUserToOrganization(existingChild.id, memberUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
      const promoted = Promise.withResolvers<number>();
      const allowCommit = Promise.withResolvers<void>();
      const promotion = db.transaction(async tx => {
        await tx
          .update(organization_memberships)
          .set({ role: 'admin' })
          .where(
            and(
              eq(organization_memberships.organization_id, existingChild.id),
              eq(organization_memberships.kilo_user_id, memberUser.id)
            )
          );
        const result = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
        const pid = result.rows[0]?.pid;
        if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
        promoted.resolve(pid);
        await allowCommit.promise;
      });
      const holderPid = await promoted.promise;
      const attempt = caller.organizations.members
        .setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [newChild.id],
        })
        .then(
          value => ({ value }),
          (error: unknown) => ({ error })
        );

      try {
        let blocked = false;
        for (let i = 0; i < 2000 && !blocked; i += 1) {
          const waiting = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          blocked = waiting.rows.length > 0;
          if (!blocked) await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(blocked).toBe(true);
        allowCommit.resolve();
        await promotion;
        expect(await attempt).toMatchObject({
          error: {
            code: 'FORBIDDEN',
            message: 'Elevated child team memberships must be managed in the child team',
          },
        });
        const rows = await db
          .select({
            organizationId: organization_memberships.organization_id,
            role: organization_memberships.role,
          })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, memberUser.id),
              inArray(organization_memberships.organization_id, childIds)
            )
          );
        expect(rows).toEqual([{ organizationId: existingChild.id, role: 'admin' }]);
        const audits = await db
          .select()
          .from(organization_audit_logs)
          .where(inArray(organization_audit_logs.organization_id, childIds));
        expect(audits).toEqual([]);
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
      } finally {
        allowCommit.resolve();
        await promotion;
        await attempt;
        await cleanupChildOrganizations(childIds);
      }
    }, 20_000);

    it('completes concurrent additions without reversing policy and membership locks', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const child = await createChildOrganization('Concurrent Membership Addition', childOwner.id);
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      const inserted = Promise.withResolvers<number>();
      const allowPolicyUpdate = Promise.withResolvers<void>();
      const competingAddition = db.transaction(async tx => {
        await tx.insert(organization_memberships).values({
          organization_id: child.id,
          kilo_user_id: memberUser.id,
          role: 'admin',
        });
        const result = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
        const pid = result.rows[0]?.pid;
        if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
        inserted.resolve(pid);
        await allowPolicyUpdate.promise;
        await bumpOrganizationGroupPolicyRevision(tx, child.id, childOwner.id);
      });
      const holderPid = await inserted.promise;
      const attempt = caller.organizations.members
        .setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [child.id],
        })
        .then(
          value => ({ value }),
          (error: unknown) => ({ error })
        );

      try {
        let blocked = false;
        for (let i = 0; i < 2000 && !blocked; i += 1) {
          const waiting = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          blocked = waiting.rows.length > 0;
          if (!blocked) await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(blocked).toBe(true);
        allowPolicyUpdate.resolve();
        await expect(competingAddition).resolves.toBeUndefined();
        expect(await attempt).toEqual({
          value: { success: true, added: [], removed: [] },
        });
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, memberUser.id)
          ),
        });
        expect(membership?.role).toBe('admin');
      } finally {
        allowPolicyUpdate.resolve();
        await competingAddition;
        await attempt;
        await cleanupChildOrganizations([child.id]);
      }
    }, 20_000);

    it('serializes overlapping replacements for different members in child ID order', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const firstChild = await createChildOrganization('Concurrent Swap First', childOwner.id);
      const secondChild = await createChildOrganization('Concurrent Swap Second', childOwner.id);
      const [firstId, secondId] = [firstChild.id, secondChild.id].sort();
      await addUserToOrganization(firstId, memberUser.id, 'member');
      await addUserToOrganization(secondId, orgAdminUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      const policyLockHeld = Promise.withResolvers<number>();
      const releasePolicyLock = Promise.withResolvers<void>();
      const policyLock = db.transaction(async tx => {
        await lockOrganizationGroupPolicy(tx, firstId);
        const result = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
        const pid = result.rows[0]?.pid;
        if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
        policyLockHeld.resolve(pid);
        await releasePolicyLock.promise;
      });
      const holderPid = await policyLockHeld.promise;
      const attempts = [
        caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [secondId],
        }),
        caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: orgAdminUser.id,
          childOrganizationIds: [firstId],
        }),
      ];
      const results = Promise.allSettled(attempts);

      try {
        let waiters = 0;
        for (let i = 0; i < 2000 && waiters < 2; i += 1) {
          const waiting = await db.execute<{ count: number }>(sql`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          waiters = waiting.rows[0]?.count ?? 0;
          if (waiters < 2) await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(waiters).toBe(2);
        releasePolicyLock.resolve();
        await policyLock;
        expect(await results).toEqual([
          { status: 'fulfilled', value: { success: true, added: [secondId], removed: [firstId] } },
          { status: 'fulfilled', value: { success: true, added: [firstId], removed: [secondId] } },
        ]);
        const memberships = await db
          .select({
            organizationId: organization_memberships.organization_id,
            userId: organization_memberships.kilo_user_id,
            role: organization_memberships.role,
          })
          .from(organization_memberships)
          .where(
            and(
              inArray(organization_memberships.organization_id, [firstId, secondId]),
              inArray(organization_memberships.kilo_user_id, [memberUser.id, orgAdminUser.id])
            )
          );
        expect(memberships).toEqual(
          expect.arrayContaining([
            { organizationId: secondId, userId: memberUser.id, role: 'member' },
            { organizationId: firstId, userId: orgAdminUser.id, role: 'member' },
          ])
        );
        expect(memberships).toHaveLength(2);
      } finally {
        releasePolicyLock.resolve();
        await policyLock;
        await results;
        await cleanupChildOrganizations([firstId, secondId]);
      }
    }, 20_000);

    it('serializes an opposite swap and a concurrent child invitation without deadlock', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const firstChild = await createChildOrganization('Invite Swap First', childOwner.id);
      const secondChild = await createChildOrganization('Invite Swap Second', childOwner.id);
      const [firstId, secondId] = [firstChild.id, secondChild.id].sort();
      await addUserToOrganization(secondId, memberUser.id, 'member');
      await db
        .delete(organization_group_policy_settings)
        .where(eq(organization_group_policy_settings.organization_id, secondId));
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      const organizationLockHeld = Promise.withResolvers<number>();
      const allowInvitation = Promise.withResolvers<void>();
      const invitation = db.transaction(async tx => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, secondId))
          .for('update');
        const result = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
        const pid = result.rows[0]?.pid;
        if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
        organizationLockHeld.resolve(pid);
        await allowInvitation.promise;
        await tx
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, memberUser.id)
            )
          )
          .for('share');
        await tx.insert(organization_invitations).values({
          organization_id: secondId,
          email: `${crypto.randomUUID()}@child-invitation-lock.example.com`,
          role: 'member',
          invited_by: childOwner.id,
          token: crypto.randomUUID(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
      });
      const holderPid = await organizationLockHeld.promise;
      const attempt = caller.organizations.members
        .setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [firstId],
        })
        .then(
          value => ({ value }),
          (error: unknown) => ({ error })
        );

      try {
        let blocked = false;
        for (let i = 0; i < 2000 && !blocked; i += 1) {
          const waiting = await db.execute<{ query: string }>(sql`
            SELECT query FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          blocked = waiting.rows.some(row =>
            /insert into "organization_group_policy_settings"/i.test(row.query)
          );
          if (!blocked) await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(blocked).toBe(true);
        allowInvitation.resolve();
        await expect(invitation).resolves.toBeUndefined();
        expect(await attempt).toEqual({
          value: { success: true, added: [firstId], removed: [secondId] },
        });
      } finally {
        allowInvitation.resolve();
        await invitation;
        await attempt;
        await db
          .delete(organization_invitations)
          .where(eq(organization_invitations.organization_id, secondId));
        await cleanupChildOrganizations([firstId, secondId]);
      }
    }, 20_000);

    it('rolls back membership and audit changes when a later addition fails', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const firstChild = await createChildOrganization('Rollback First Child', childOwner.id);
      const secondChild = await createChildOrganization('Rollback Second Child', childOwner.id);
      const [existingChildId, newChildId] = [firstChild.id, secondChild.id].sort();
      const childIds = [existingChildId, newChildId];
      await addUserToOrganization(existingChildId, memberUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      const createAudits = jest.mocked(createAuditLogs);
      const actual = jest.requireActual<typeof OrganizationAuditLogsModule>(
        '@kilocode/web-shared/lib/organizations/organization-audit-logs'
      );
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
      createAudits.mockClear();
      createAudits.mockRejectedValueOnce(new Error('Audit write failed'));

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: memberUser.id,
            childOrganizationIds: [newChildId],
          })
        ).rejects.toThrow('Audit write failed');
        expect(createAudits).toHaveBeenCalledTimes(1);
        expect(createAudits.mock.calls[0]?.[0]).toHaveLength(2);

        const rows = await db
          .select({
            organizationId: organization_memberships.organization_id,
            role: organization_memberships.role,
          })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, memberUser.id),
              inArray(organization_memberships.organization_id, childIds)
            )
          );
        expect(rows).toEqual([{ organizationId: existingChildId, role: 'member' }]);
        const audits = await db
          .select()
          .from(organization_audit_logs)
          .where(inArray(organization_audit_logs.organization_id, childIds));
        expect(audits).toEqual([]);
        const removals = await db
          .select()
          .from(organization_membership_removals)
          .where(inArray(organization_membership_removals.organization_id, childIds));
        expect(removals).toEqual([]);
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
      } finally {
        createAudits.mockReset();
        createAudits.mockImplementation(actual.createAuditLogs);
        await cleanupChildOrganizations(childIds);
      }
    });

    it('batches child membership locks, row locks, tombstone cleanup, and audits', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const children = await Promise.all([
        createChildOrganization('Batch Lock Child 1', childOwner.id),
        createChildOrganization('Batch Lock Child 2', childOwner.id),
        createChildOrganization('Batch Lock Child 3', childOwner.id),
        createChildOrganization('Batch Lock Child 4', childOwner.id),
      ]);
      const sorted = [...children].sort((left, right) => left.id.localeCompare(right.id));
      const addIds = sorted.slice(0, 2).map(child => child.id);
      const removeIds = sorted.slice(2).map(child => child.id);
      await Promise.all(
        removeIds.map(childId => addUserToOrganization(childId, target.id, 'member'))
      );
      await db.insert(organization_membership_removals).values(
        addIds.map(childId => ({
          organization_id: childId,
          kilo_user_id: target.id,
          removed_by: childOwner.id,
          previous_role: 'member' as const,
        }))
      );
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);
      const createAudits = jest.mocked(createAuditLogs);
      createAudits.mockClear();
      jest.mocked(createAuditLog).mockClear();

      const executeStatements: string[] = [];
      const selectStatements: string[] = [];
      const deleteStatements: string[] = [];
      const realTransaction = db.transaction.bind(db) as typeof db.transaction;
      const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(((
        callback: (tx: object) => Promise<unknown>
      ) =>
        realTransaction(async tx => {
          const wrappedTx = new Proxy(tx, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property, target);
              if (property === 'execute') {
                return (statement: unknown, ...rest: unknown[]) => {
                  executeStatements.push(new PgDialect().sqlToQuery(statement as SQL).sql);
                  return (value as (...a: unknown[]) => unknown).apply(target, [
                    statement,
                    ...rest,
                  ]);
                };
              }
              if (property === 'select' || property === 'delete') {
                return (...callArgs: unknown[]) => {
                  const builder = (value as (...a: unknown[]) => object).apply(target, callArgs);
                  return wrapCapturedQuery(
                    builder,
                    property === 'select' ? selectStatements : deleteStatements
                  );
                };
              }
              return typeof value === 'function'
                ? (value as (...a: unknown[]) => unknown).bind(target)
                : value;
            },
          }) as typeof tx;
          return callback(wrappedTx);
        })) as unknown as typeof db.transaction);

      try {
        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: target.id,
          childOrganizationIds: addIds,
        });

        expect(result).toEqual({ success: true, added: addIds, removed: removeIds });
        expect(createAudits).toHaveBeenCalledTimes(1);
        const entries = createAudits.mock.calls[0]?.[0] ?? [];
        expect(entries).toHaveLength(4);
        expect(entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              action: 'organization.member.admin_add',
              organization_id: addIds[0],
            }),
            expect.objectContaining({
              action: 'organization.member.admin_add',
              organization_id: addIds[1],
            }),
            expect.objectContaining({
              action: 'organization.member.remove',
              organization_id: removeIds[0],
            }),
            expect.objectContaining({
              action: 'organization.member.remove',
              organization_id: removeIds[1],
            }),
          ])
        );
        expect(jest.mocked(createAuditLog)).not.toHaveBeenCalled();

        const batchedLocks = executeStatements.filter(statement =>
          /WITH ordered_locks AS MATERIALIZED/i.test(statement)
        );
        expect(batchedLocks).toHaveLength(2);
        const membershipLock = batchedLocks.find(
          statement => !/organization-group-policy/.test(statement)
        );
        const policyLock = batchedLocks.find(statement =>
          /organization-group-policy/.test(statement)
        );
        expect(membershipLock).toMatch(/WITH ordered_locks AS MATERIALIZED/i);
        expect(membershipLock).toMatch(/ORDER BY ord/i);
        expect(membershipLock).toMatch(/hashtextextended/);
        expect(policyLock).toMatch(/WITH ordered_locks AS MATERIALIZED/i);
        expect(policyLock).toMatch(/ORDER BY ord/i);
        expect(policyLock).toMatch(/organization-group-policy:/);
        expect(policyLock).toMatch(/lower\(/i);

        const rowLocks = selectStatements.filter(
          statement => /organization_memberships/i.test(statement) && /for update/i.test(statement)
        );
        expect(rowLocks).toHaveLength(1);
        expect(rowLocks[0]).toMatch(/order by .*organization_id/i);

        const tombstoneDeletes = deleteStatements.filter(statement =>
          /organization_membership_removals/i.test(statement)
        );
        expect(tombstoneDeletes).toHaveLength(1);

        const remainingAddedTombstones = await db
          .select({ id: organization_membership_removals.id })
          .from(organization_membership_removals)
          .where(
            and(
              eq(organization_membership_removals.kilo_user_id, target.id),
              inArray(organization_membership_removals.organization_id, addIds)
            )
          );
        expect(remainingAddedTombstones).toEqual([]);
      } finally {
        transactionSpy.mockRestore();
        await cleanupChildOrganizations(children.map(child => child.id));
      }
    });

    it('runs post-commit session invalidation with bounded concurrency across removed children', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const childCount = 12;
      const children = await Promise.all(
        Array.from({ length: childCount }, (_, index) =>
          createChildOrganization(`Concurrent Removal Child ${index}`, childOwner.id)
        )
      );
      const childIds = children.map(child => child.id).sort();
      await Promise.all(
        childIds.map(childId => addUserToOrganization(childId, memberUser.id, 'member'))
      );
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
      let inFlight = 0;
      let peakInFlight = 0;
      const invalidatedChildIds: string[] = [];
      jest
        .mocked(invalidateOrganizationSessionAccess)
        .mockImplementation(async (_memberId, childId) => {
          invalidatedChildIds.push(childId);
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise(resolve => setTimeout(resolve, 0));
          inFlight -= 1;
        });
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      try {
        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [],
        });

        expect(result).toEqual({ success: true, added: [], removed: childIds });
        expect(peakInFlight).toBe(10);
        expect(invalidatedChildIds.sort()).toEqual(childIds);
      } finally {
        jest.mocked(invalidateOrganizationSessionAccess).mockReset();
        jest.mocked(invalidateOrganizationSessionAccess).mockResolvedValue(undefined);
        await cleanupChildOrganizations(childIds);
      }
    }, 30_000);

    it('continues post-commit invalidation for every removed child when one invalidation fails', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const children = await Promise.all([
        createChildOrganization('Failing Invalidation Child 0', childOwner.id),
        createChildOrganization('Failing Invalidation Child 1', childOwner.id),
        createChildOrganization('Failing Invalidation Child 2', childOwner.id),
      ]);
      const childIds = children.map(child => child.id).sort();
      await Promise.all(
        childIds.map(childId => addUserToOrganization(childId, memberUser.id, 'member'))
      );
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
      const invalidatedChildIds: string[] = [];
      jest
        .mocked(invalidateOrganizationSessionAccess)
        .mockImplementation(async (_memberId, childId) => {
          invalidatedChildIds.push(childId);
          if (childId === childIds[0]) {
            throw new Error('session ingest unavailable');
          }
        });
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      try {
        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
          childOrganizationIds: [],
        });

        expect(result).toEqual({ success: true, added: [], removed: childIds });
        expect(invalidatedChildIds.sort()).toEqual(childIds);
      } finally {
        jest.mocked(invalidateOrganizationSessionAccess).mockReset();
        jest.mocked(invalidateOrganizationSessionAccess).mockResolvedValue(undefined);
        await cleanupChildOrganizations(childIds);
      }
    }, 30_000);

    it('rejects adding a member to a seat-constrained child organization with no free seats and rolls back atomically', async () => {
      const childOwner = await insertTestUser({ is_admin: false });
      const target = await insertTestUser({ is_admin: false });
      await addUserToOrganization(testOrganization.id, target.id, 'member');

      const openChild = await createChildOrganization('Seat Open Child', childOwner.id);
      const fullChild = await createChildOrganization('Seat Full Child', childOwner.id);
      await db
        .update(organizations)
        .set({ plan: 'teams', require_seats: true, seat_count: 1 })
        .where(eq(organizations.id, fullChild.id));

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      try {
        await expect(
          caller.organizations.members.setChildMemberships({
            organizationId: testOrganization.id,
            memberId: target.id,
            childOrganizationIds: [openChild.id, fullChild.id],
          })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
          message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
        });

        const memberships = await db
          .select({ organizationId: organization_memberships.organization_id })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, target.id),
              inArray(organization_memberships.organization_id, [openChild.id, fullChild.id])
            )
          );
        expect(memberships).toEqual([]);

        // Expanding seat capacity allows the child membership assignment to succeed.
        await db
          .update(organizations)
          .set({ seat_count: 2 })
          .where(eq(organizations.id, fullChild.id));

        const result = await caller.organizations.members.setChildMemberships({
          organizationId: testOrganization.id,
          memberId: target.id,
          childOrganizationIds: [openChild.id, fullChild.id],
        });
        expect(result.success).toBe(true);
        expect([...result.added].sort()).toEqual([openChild.id, fullChild.id].sort());
      } finally {
        await cleanupChildOrganizations([openChild.id, fullChild.id]);
      }
    });
  });

  describe('remove procedure', () => {
    let testMemberUser: User;

    beforeEach(() => {
      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
    });

    beforeAll(async () => {
      testMemberUser = await insertTestUser({
        google_user_email: 'test-member-remove@example.com',
        google_user_name: 'Test Member Remove User',
        is_admin: false,
      });

      await addUserToOrganization(testOrganization.id, testMemberUser.id, 'member');
    });

    it('should remove member for organization owner', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.organizations.members.remove({
        organizationId: testOrganization.id,
        memberId: testMemberUser.id,
      });

      expect(result).toEqual({
        success: true,
        updated: testMemberUser.id,
      });
      expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
        testMemberUser.id,
        testOrganization.id,
        { allSessions: true }
      );

      await addUserToOrganization(testOrganization.id, testMemberUser.id, 'member');
    });

    it('should complete removal when session access invalidation fails', async () => {
      const user = await insertTestUser({
        google_user_email: 'best-effort-invalidation@example.com',
        google_user_name: 'Best Effort Invalidation User',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, user.id, 'member');
      jest
        .mocked(invalidateOrganizationSessionAccess)
        .mockRejectedValueOnce(new Error('invalidation unavailable'));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: user.id,
        })
      ).resolves.toEqual({ success: true, updated: user.id });

      const remainingMembership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, testOrganization.id),
          eq(organization_memberships.kilo_user_id, user.id)
        ),
      });
      expect(remainingMembership).toBeUndefined();
      expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
        user.id,
        testOrganization.id,
        { allSessions: true }
      );
    });

    it('should throw UNAUTHORIZED error when regular member tries to remove themselves', async () => {
      // Create a fresh user for this test to avoid conflicts
      const freshMemberUser = await insertTestUser({
        google_user_email: 'fresh-member-remove@example.com',
        google_user_name: 'Fresh Member Remove User',
        is_admin: false,
      });

      // Add them to the organization as a regular member (not admin/owner)
      await addUserToOrganization(testOrganization.id, freshMemberUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, freshMemberUser.id);

      // Regular members don't have permission to remove members (including themselves)
      // The access check happens first, so they get UNAUTHORIZED before the self-removal check
      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: freshMemberUser.id,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should throw NOT_FOUND error for non-existent member', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: nonMemberUser.id,
        })
      ).rejects.toThrow('User is not a member of this organization');
    });

    it('should throw UNAUTHORIZED error for non-member users', async () => {
      const caller = await createCallerForRouter(testRouter, nonMemberUser.id);

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: memberUser.id,
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('refuses to remove a service account member', async () => {
      const botUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@service-account-remove.example.com`,
        google_user_name: 'Service Account Remove Target',
        is_bot: true,
      });
      await addUserToOrganization(testOrganization.id, botUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: botUser.id,
        })
      ).rejects.toThrow('Service account users cannot be removed');

      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, testOrganization.id),
          eq(organization_memberships.kilo_user_id, botUser.id)
        ),
      });
      expect(membership).toBeDefined();
    });

    it('writes a remove audit row naming the actor and the removed member', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@remove-audit.example.com`,
        google_user_name: 'Remove Audit Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await caller.organizations.members.remove({
        organizationId: testOrganization.id,
        memberId: targetUser.id,
      });

      const auditRows = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, testOrganization.id),
            eq(organization_audit_logs.action, 'organization.member.remove'),
            eq(organization_audit_logs.message, `Removed user ${targetUser.google_user_email}`)
          )
        );
      expect(auditRows).toEqual([
        expect.objectContaining({
          actor_id: regularUser.id,
          actor_email: regularUser.google_user_email,
          actor_name: regularUser.google_user_name,
        }),
      ]);
    });

    it('lets an organization admin remove a non-owner member', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@org-admin-remove-member.example.com`,
        google_user_name: 'Org Admin Remove Member Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'member');

      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      const result = await caller.organizations.members.remove({
        organizationId: testOrganization.id,
        memberId: targetUser.id,
      });

      expect(result).toEqual({ success: true, updated: targetUser.id });
    });

    it('rejects an organization admin removing an owner', async () => {
      const targetUser = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@org-admin-remove-owner.example.com`,
        google_user_name: 'Org Admin Remove Owner Target',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, targetUser.id, 'owner');

      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: targetUser.id,
        })
      ).rejects.toThrow('Only an organization owner can manage owners');
    });

    it('does not let an administrator remove a target promoted after admission', async () => {
      const target = await insertTestUser();
      await addUserToOrganization(testOrganization.id, target.id, 'member');
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);
      const real = jest.requireActual<typeof MemberRemovalModule>(
        '@/lib/organizations/organization-member-removal'
      );
      jest.mocked(removeUserFromOrganization).mockImplementationOnce(async (...args) => {
        await updateUserRoleInOrganization(testOrganization.id, target.id, 'owner');
        return real.removeUserFromOrganization(...args);
      });

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: target.id,
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const [membership] = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, target.id)
          )
        );
      expect(membership?.role).toBe('owner');
    });

    it('should reject billing managers removing owners', async () => {
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.remove({
          organizationId: testOrganization.id,
          memberId: regularUser.id,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should validate input schema', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Test invalid UUID
      await expect(
        caller.organizations.members.remove({
          organizationId: 'invalid-uuid',
          memberId: memberUser.id,
        })
      ).rejects.toThrow();
    });
  });

  describe('invite procedure', () => {
    it('refuses a seat-consuming invitation when every seat is used', async () => {
      const { used } = await getOrganizationSeatUsage(testOrganization.id);
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@seats-full.example.com`;

      await withOrganizationSeats({ seat_count: used }, async () => {
        await expect(
          caller.organizations.members.invite({
            organizationId: testOrganization.id,
            email,
            role: 'member',
          })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
          message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
        });
      });

      const invitations = await db
        .select({ id: organization_invitations.id })
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, testOrganization.id),
            eq(organization_invitations.email, email)
          )
        );
      expect(invitations).toHaveLength(0);

      const queued = await db
        .select({ id: external_side_effect_outbox.id })
        .from(external_side_effect_outbox)
        .where(sql`${external_side_effect_outbox.payload}->>'to' = ${email}`);
      expect(queued).toHaveLength(0);
    });

    it('still invites a billing manager when every seat is used', async () => {
      const { used } = await getOrganizationSeatUsage(testOrganization.id);
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@seats-full-billing.example.com`;

      await withOrganizationSeats({ seat_count: used }, async () => {
        const result = await caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email,
          role: 'billing_manager',
        });
        expect(result).toHaveProperty('invitationId');
      });
    });

    it('does not limit invitations when the plan does not require seats or is enterprise', async () => {
      const { used } = await getOrganizationSeatUsage(testOrganization.id);
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const unrestrictedPlans = [
        { seat_count: used, require_seats: false },
        { seat_count: used, require_seats: true, plan: 'enterprise' as const },
      ];

      for (const override of unrestrictedPlans) {
        const email = `${crypto.randomUUID()}@unlimited-seats.example.com`;
        await withOrganizationSeats(override, async () => {
          const result = await caller.organizations.members.invite({
            organizationId: testOrganization.id,
            email,
            role: 'member',
          });
          expect(result).toHaveProperty('invitationId');
        });
      }
    });

    it('reports an outstanding invitation before a full organization', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@full-org-existing-invite.example.com`;

      // The organization still has room while the invitation is created.
      await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });
      const { used } = await getOrganizationSeatUsage(testOrganization.id);

      await withOrganizationSeats({ seat_count: used }, async () => {
        await expect(
          caller.organizations.members.invite({
            organizationId: testOrganization.id,
            email,
            role: 'member',
          })
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'This email already has a pending invitation',
        });
      });
    });

    it('reports an existing member before a full organization', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { used } = await getOrganizationSeatUsage(testOrganization.id);

      await withOrganizationSeats({ seat_count: used }, async () => {
        await expect(
          caller.organizations.members.invite({
            organizationId: testOrganization.id,
            email: memberUser.google_user_email,
            role: 'member',
          })
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'This user is already a member of this organization',
        });
      });
    });

    it('maps a deleted organization to NOT_FOUND', async () => {
      // The invited organization row can disappear between the mutation's own
      // 404 check and the invite write; the catch block must turn the library
      // error into NOT_FOUND. SWC makes ESM exports non-configurable, so the
      // module's mock factory above is the way to simulate the rejection.
      const invite = jest.mocked(inviteUserToOrganization);
      const realInvite = invite.getMockImplementation();
      invite.mockImplementationOnce(
        () => Promise.reject(new Error(ORGANIZATION_MISSING_MESSAGE)) as never
      );
      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);

        await expect(
          caller.organizations.members.invite({
            organizationId: testOrganization.id,
            email: `${crypto.randomUUID()}@deleted-org.example.com`,
            role: 'member',
          })
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
          message: ORGANIZATION_MISSING_MESSAGE,
        });
      } finally {
        if (realInvite) {
          invite.mockImplementation(realInvite as never);
        }
      }
    });

    it('creates one invitation when the same new address is invited twice at once', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@concurrent-invite.example.com`;
      const invite = () =>
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email,
          role: 'member',
        });

      // Two transactions take the same organization's invite lock, so the
      // second waits for the first and then sees its invitation. There is no
      // unique constraint on (organization_id, email) to fall back on.
      const results = await Promise.allSettled([invite(), invite()]);

      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toMatchObject({
            code: 'CONFLICT',
            message: 'This email already has a pending invitation',
          });
        }
      }

      const invitations = await db
        .select({ id: organization_invitations.id })
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, testOrganization.id),
            eq(organization_invitations.email, email)
          )
        );
      expect(invitations).toHaveLength(1);
    });

    it('should invite member for organization owner', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: 'new-member@example.com',
        role: 'member',
      });

      expect(result).toHaveProperty('acceptInviteUrl');
      expect(result.acceptInviteUrl).toMatch(/^https?:\/\/.+\/users\/accept-invite\/.+$/);
      expect(result).toHaveProperty('invitationId');
      expect(result).toHaveProperty('emailStatus', 'pending');
    });

    it('refuses an address past the 254-character maximum and creates no invitation', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // A 64-character local part then three 63-character labels: 254 characters
      // is the longest address a mail system delivers.
      const longest = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
      const oneMore = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`;
      expect(longest).toHaveLength(254);
      expect(oneMore).toHaveLength(255);

      const accepted = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: longest,
        role: 'member',
      });
      expect(accepted).toHaveProperty('invitationId');

      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: oneMore,
          role: 'member',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('Email address must be 254 characters or fewer'),
      });

      const overLengthInvitations = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, testOrganization.id),
            eq(organization_invitations.email, oneMore)
          )
        );
      expect(overLengthInvitations).toHaveLength(0);

      const queuedForOverLength = await db
        .select()
        .from(external_side_effect_outbox)
        .where(sql`${external_side_effect_outbox.payload}->>'to' = ${oneMore}`);
      expect(queuedForOverLength).toHaveLength(0);
    });

    it('writes an invitation and outbox row and does not send mail in the mutation', async () => {
      const sendInviteEmail = jest.mocked(sendOrganizationInviteEmail);
      sendInviteEmail.mockClear();

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@outbox-invite.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      expect(sendInviteEmail).not.toHaveBeenCalled();

      const outboxRows = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0].status).toBe('pending');
      expect(outboxRows[0].payload).toMatchObject({ to: email });
      expect((outboxRows[0].payload as { acceptInviteUrl: string }).acceptInviteUrl).toMatch(
        /\/users\/accept-invite\/.+/
      );

      // Phase 1 keeps the raw token beside the digest so a rolling-release
      // instance can still accept the invitation.
      const [invitation] = await db
        .select()
        .from(organization_invitations)
        .where(eq(organization_invitations.id, result.invitationId));
      expect(invitation.token).not.toBeNull();
      expect(invitation.token_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('drain sends the invite email once and marks the row delivered', async () => {
      const sendInviteEmail = jest.mocked(sendOrganizationInviteEmail);
      sendInviteEmail.mockClear();

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@drain-invite.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      expect(sendInviteEmail).not.toHaveBeenCalled();

      await db
        .update(external_side_effect_outbox)
        .set({ last_error: 'legacy recipient error canary@example.com' })
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));

      await dispatchQueuedInviteEmails();

      const [outboxRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));

      expect(outboxRow.status).toBe('delivered');
      expect(outboxRow.last_error).toBeNull();
      expect(outboxRow.payload).toEqual({ invitationId: result.invitationId, redacted: true });
      expect(sendInviteEmail).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
    });

    it('does not send the invite email after the invitation is accepted', async () => {
      const sendInviteEmail = jest.mocked(sendOrganizationInviteEmail);
      sendInviteEmail.mockClear();

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@accepted-before-drain.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      // Accept the invitation before the cron pass: this sets `accepted_at`
      // while the outbox row is still `pending`.
      await db
        .update(organization_invitations)
        .set({ accepted_at: sql`NOW()` })
        .where(eq(organization_invitations.id, result.invitationId));

      await dispatchQueuedInviteEmails({ limit: 5000 });

      expect(sendInviteEmail).not.toHaveBeenCalled();

      const [outboxRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(outboxRow.status).toBe('failed');
      expect(outboxRow.last_error).toBe('expired_or_accepted');
      expect(outboxRow.payload).toEqual({ invitationId: result.invitationId, redacted: true });
    });

    it('resendInvite resets the same outbox row without inserting a second', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@resend-invite.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      // Simulate a terminal failure after 8 attempts with the details already redacted.
      await db
        .update(external_side_effect_outbox)
        .set({
          status: 'failed',
          attempts: 8,
          last_error: 'send failed',
          payload: { invitationId: result.invitationId, redacted: true },
        })
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));

      const resendResult = await caller.organizations.members.resendInvite({
        organizationId: testOrganization.id,
        inviteId: result.invitationId,
      });

      expect(resendResult).toEqual({ success: true, updated: result.invitationId });

      const outboxRows = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));

      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0].status).toBe('pending');
      expect(outboxRows[0].attempts).toBe(0);
      expect(outboxRows[0].last_error).toBeNull();
      expect(outboxRows[0].payload).toMatchObject({
        invitationId: result.invitationId,
        to: email,
        organizationName: testOrganization.name,
        inviterName: regularUser.google_user_name,
      });
      expect((outboxRows[0].payload as { acceptInviteUrl: string }).acceptInviteUrl).toMatch(
        /\/users\/accept-invite\/.+/
      );

      // Resending a redacted row queues a complete message again; delivering it
      // re-redacts the stored details.
      await dispatchQueuedInviteEmails({ limit: 5000 });
      const [deliveredRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(deliveredRow.status).toBe('delivered');
      expect(deliveredRow.payload).toEqual({
        invitationId: result.invitationId,
        redacted: true,
      });

      // A resend starts a fresh link: the invitation carries the new raw token
      // and its digest during the rolling release.
      const [invitation] = await db
        .select()
        .from(organization_invitations)
        .where(eq(organization_invitations.id, result.invitationId));
      expect(invitation.token).not.toBeNull();
      expect(invitation.token_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('resendInvite refuses a revoked invitation and leaves the outbox row terminal', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@resend-after-revoke.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      await caller.organizations.members.deleteInvite({
        organizationId: testOrganization.id,
        inviteId: result.invitationId,
      });

      await expect(
        caller.organizations.members.resendInvite({
          organizationId: testOrganization.id,
          inviteId: result.invitationId,
        })
      ).rejects.toThrow('This invitation has expired');

      // The revoked invitation's outbox row must stay terminal: no re-arm.
      const [outboxRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(outboxRow.status).toBe('failed');
      expect(outboxRow.last_error).toBe('revoked');
      expect(outboxRow.payload).toEqual({ invitationId: result.invitationId, redacted: true });
    });

    it('resetInviteEmailForResend does not re-arm a revoked invitation outbox row', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@reset-fence-revoke.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      // Revoke the invitation: this expires the invitation and marks the outbox
      // row `failed` atomically.
      await caller.organizations.members.deleteInvite({
        organizationId: testOrganization.id,
        inviteId: result.invitationId,
      });

      // Call the DB reset directly, bypassing the router-level guard, to prove
      // the fence itself refuses a revoked invitation.
      const reset = await resetInviteEmailForResend(db, result.invitationId, {
        invitationId: result.invitationId,
        to: email,
        organizationName: testOrganization.name,
        inviterName: regularUser.google_user_name,
        acceptInviteUrl: 'https://app.kilo.ai/users/accept-invite/test-token',
      });

      expect(reset).toBeNull();

      const [outboxRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(outboxRow.status).toBe('failed');
      expect(outboxRow.last_error).toBe('revoked');
      expect(outboxRow.payload).toEqual({ invitationId: result.invitationId, redacted: true });
    });

    it('resetInviteEmailForResend returns null when the outbox row is sending', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@reset-fence-sending.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      // Simulate a drainer holding a `sending` claim.
      await db
        .update(external_side_effect_outbox)
        .set({ status: 'sending', claimed_at: sql`NOW()` })
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));

      const reset = await resetInviteEmailForResend(db, result.invitationId, {
        invitationId: result.invitationId,
        to: email,
        organizationName: testOrganization.name,
        inviterName: regularUser.google_user_name,
        acceptInviteUrl: 'https://app.kilo.ai/users/accept-invite/test-token',
      });

      expect(reset).toBeNull();

      const [outboxRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(outboxRow.status).toBe('sending');
    });

    it('resendInvite refuses an expired invitation and does not reset the outbox row', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@resend-after-expiry.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      // Simulate a terminal send failure, then expiry.
      await db
        .update(external_side_effect_outbox)
        .set({ status: 'failed', attempts: 8, last_error: 'send failed' })
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      await db
        .update(organization_invitations)
        .set({ expires_at: sql`NOW() - interval '1 hour'` })
        .where(eq(organization_invitations.id, result.invitationId));

      await expect(
        caller.organizations.members.resendInvite({
          organizationId: testOrganization.id,
          inviteId: result.invitationId,
        })
      ).rejects.toThrow('This invitation has expired');

      const [outboxRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(outboxRow.status).toBe('failed');
      expect(outboxRow.attempts).toBe(8);
      expect(outboxRow.last_error).toBe('send failed');
    });

    it('resendInvite refuses an already-accepted invitation', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@resend-after-accept.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      await db
        .update(organization_invitations)
        .set({ accepted_at: sql`NOW()` })
        .where(eq(organization_invitations.id, result.invitationId));

      await expect(
        caller.organizations.members.resendInvite({
          organizationId: testOrganization.id,
          inviteId: result.invitationId,
        })
      ).rejects.toThrow('This invitation has already been accepted');
    });

    it('marks the outbox row failed after eight send failures and leaves the invitation unchanged', async () => {
      const sendInviteEmail = jest.mocked(sendOrganizationInviteEmail);
      sendInviteEmail.mockRejectedValue(new Error('send failed'));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@eight-failures.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      try {
        // Drive eight send failures. Each drain claims the pending row, fails the
        // send, and backs off; clearing `next_attempt_at` makes the next pass
        // claim it again. The eighth failure transitions the row to `failed`.
        for (let i = 0; i < 8; i++) {
          await dispatchQueuedInviteEmails();
          await db
            .update(external_side_effect_outbox)
            .set({ next_attempt_at: null })
            .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
        }

        const [outboxRow] = await db
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));

        expect(outboxRow.status).toBe('failed');
        expect(outboxRow.attempts).toBe(8);
        expect(outboxRow.payload).toEqual({
          invitationId: result.invitationId,
          redacted: true,
        });

        // The invitation row is untouched: still pending, not accepted, not expired.
        const [invitation] = await db
          .select()
          .from(organization_invitations)
          .where(eq(organization_invitations.id, result.invitationId));
        expect(invitation.accepted_at).toBeNull();
        expect(new Date(invitation.expires_at).getTime()).toBeGreaterThan(Date.now());
      } finally {
        sendInviteEmail.mockResolvedValue({ sent: true });
      }
    });

    it('redacts invite details on force-fail and terminal retry', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@force-failed-invite.example.com`;
      const invite = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      const [claimed] = await db
        .update(external_side_effect_outbox)
        .set({ status: 'sending', claimed_at: sql`NOW()` })
        .where(eq(external_side_effect_outbox.invitation_id, invite.invitationId))
        .returning();
      const forced = await markInviteEmailFailed(db, {
        id: claimed.id,
        claimedAt: claimed.claimed_at!,
        error: 'definitive_failure',
      });
      expect(forced?.status).toBe('failed');
      expect(forced?.last_error).toBe('definitive_failure');
      expect(forced?.payload).toEqual({ invitationId: invite.invitationId, redacted: true });

      const retryEmail = `${crypto.randomUUID()}@retry-terminal-invite.example.com`;
      const retryInvite = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: retryEmail,
        role: 'member',
      });

      const [retryClaimed] = await db
        .update(external_side_effect_outbox)
        .set({ status: 'sending', claimed_at: sql`NOW()`, attempts: 1 })
        .where(eq(external_side_effect_outbox.invitation_id, retryInvite.invitationId))
        .returning();
      const retried = await markInviteEmailRetry(db, {
        id: retryClaimed.id,
        claimedAt: retryClaimed.claimed_at!,
        error: 'temporary_failure',
      });
      expect(retried?.outcome).toBe('retried');
      expect(retried?.row.payload).toMatchObject({ to: retryEmail });

      const [finalClaim] = await db
        .update(external_side_effect_outbox)
        .set({ status: 'sending', claimed_at: sql`NOW()`, attempts: 7 })
        .where(eq(external_side_effect_outbox.id, retryClaimed.id))
        .returning();
      const terminal = await markInviteEmailRetry(db, {
        id: finalClaim.id,
        claimedAt: finalClaim.claimed_at!,
        error: 'terminal_failure',
      });
      expect(terminal?.outcome).toBe('failed');
      expect(terminal?.row.payload).toEqual({
        invitationId: retryInvite.invitationId,
        redacted: true,
      });

      const purgeUserId = crypto.randomUUID();
      const [botPurge] = await db
        .insert(external_side_effect_outbox)
        .values({
          operation: 'purge_bot_identity_links',
          invitation_id: crypto.randomUUID(),
          payload: { userId: purgeUserId },
          status: 'sending',
          claimed_at: sql`NOW()`,
        })
        .returning();
      const failedPurge = await markInviteEmailFailed(db, {
        id: botPurge.id,
        claimedAt: botPurge.claimed_at!,
        error: 'retry_later',
      });
      expect(failedPurge?.payload).toEqual({ userId: purgeUserId });

      const webhookUserId = crypto.randomUUID();
      const webhookPayload = {
        userId: webhookUserId,
        personalTriggerIds: ['trigger-1'],
        organizationTriggers: [],
      };
      const [webhookErasure] = await db
        .insert(external_side_effect_outbox)
        .values({
          operation: 'purge_webhook_triggers',
          invitation_id: crypto.randomUUID(),
          payload: webhookPayload,
          status: 'sending',
          attempts: 7,
          claimed_at: sql`NOW()`,
        })
        .returning();
      const failedWebhook = await markInviteEmailRetry(db, {
        id: webhookErasure.id,
        claimedAt: webhookErasure.claimed_at!,
        error: 'retry_later',
      });
      expect(failedWebhook?.outcome).toBe('failed');
      expect(failedWebhook?.row.payload).toEqual(webhookPayload);
    });

    it('cleanup deletes terminal non-live rows and redacts legacy rows', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const inviteFor = async (local: string) => {
        const email = `${crypto.randomUUID()}@${local}.example.com`;
        const result = await caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email,
          role: 'member',
        });
        return { email, invitationId: result.invitationId };
      };

      // Live delivered invitation with legacy unredacted details and legacy
      // error text: keep the row and status, redact the stored fields.
      const liveDelivered = await inviteFor('cleanup-live-delivered');
      await db
        .update(external_side_effect_outbox)
        .set({
          status: 'delivered',
          last_error: `legacy error naming ${liveDelivered.email}`,
        })
        .where(eq(external_side_effect_outbox.invitation_id, liveDelivered.invitationId));

      // Live delivered invitation whose payload was already redacted but whose
      // legacy error text still carries recipient details.
      const liveDeliveredRedacted = await inviteFor('cleanup-live-delivered-redacted');
      await db
        .update(external_side_effect_outbox)
        .set({
          status: 'delivered',
          payload: { invitationId: liveDeliveredRedacted.invitationId, redacted: true },
          last_error: `legacy error naming ${liveDeliveredRedacted.email}`,
        })
        .where(eq(external_side_effect_outbox.invitation_id, liveDeliveredRedacted.invitationId));

      // Terminal rows whose invitation is accepted, expired, or deleted.
      const accepted = await inviteFor('cleanup-accepted');
      await db
        .update(organization_invitations)
        .set({ accepted_at: sql`NOW()` })
        .where(eq(organization_invitations.id, accepted.invitationId));
      await db
        .update(external_side_effect_outbox)
        .set({ status: 'delivered' })
        .where(eq(external_side_effect_outbox.invitation_id, accepted.invitationId));

      const expired = await inviteFor('cleanup-expired');
      await db
        .update(organization_invitations)
        .set({ expires_at: sql`NOW() - interval '1 hour'` })
        .where(eq(organization_invitations.id, expired.invitationId));
      await db
        .update(external_side_effect_outbox)
        .set({ status: 'failed' })
        .where(eq(external_side_effect_outbox.invitation_id, expired.invitationId));

      const deleted = await inviteFor('cleanup-deleted');
      await db
        .delete(organization_invitations)
        .where(eq(organization_invitations.id, deleted.invitationId));
      await db
        .update(external_side_effect_outbox)
        .set({ status: 'failed' })
        .where(eq(external_side_effect_outbox.invitation_id, deleted.invitationId));

      // Pending row whose invitation expired: terminate as failed and redact.
      const unclaimablePending = await inviteFor('cleanup-unclaimable-pending');
      await db
        .update(organization_invitations)
        .set({ expires_at: sql`NOW() - interval '1 hour'` })
        .where(eq(organization_invitations.id, unclaimablePending.invitationId));

      // Live pending invitation: untouched.
      const livePending = await inviteFor('cleanup-live-pending');

      const result = await cleanupInviteEmailOutbox(db, 5000);
      expect(result.deleted).toBeGreaterThanOrEqual(3);
      expect(result.redacted).toBeGreaterThanOrEqual(1);
      expect(result.failed).toBeGreaterThanOrEqual(1);

      const [liveDeliveredRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, liveDelivered.invitationId));
      expect(liveDeliveredRow.status).toBe('delivered');
      expect(liveDeliveredRow.payload).toEqual({
        invitationId: liveDelivered.invitationId,
        redacted: true,
      });
      expect(liveDeliveredRow.last_error).toBeNull();

      const [liveDeliveredRedactedRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, liveDeliveredRedacted.invitationId));
      expect(liveDeliveredRedactedRow.status).toBe('delivered');
      expect(liveDeliveredRedactedRow.payload).toEqual({
        invitationId: liveDeliveredRedacted.invitationId,
        redacted: true,
      });
      expect(liveDeliveredRedactedRow.last_error).toBeNull();

      for (const gone of [accepted, expired, deleted]) {
        const rows = await db
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, gone.invitationId));
        expect(rows).toHaveLength(0);
      }

      const [pendingRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, unclaimablePending.invitationId));
      expect(pendingRow.status).toBe('failed');
      expect(pendingRow.last_error).toBe('expired_or_accepted');
      expect(pendingRow.payload).toEqual({
        invitationId: unclaimablePending.invitationId,
        redacted: true,
      });

      const [livePendingRow] = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, livePending.invitationId));
      expect(livePendingRow.status).toBe('pending');
      expect(livePendingRow.payload).toMatchObject({ to: livePending.email });

      for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
        await expect(cleanupInviteEmailOutbox(db, limit)).resolves.toEqual({
          deleted: 0,
          redacted: 0,
          failed: 0,
        });
      }
    });

    it('should allow owner to invite owner', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: 'new-owner@example.com',
        role: 'owner',
      });

      expect(result).toHaveProperty('acceptInviteUrl');
      expect(result.acceptInviteUrl).toMatch(/^https?:\/\/.+\/users\/accept-invite\/.+$/);
    });

    it('should allow an organization admin to invite an admin', async () => {
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: `${crypto.randomUUID()}@org-admin-invite-admin.example.com`,
        role: 'admin',
      });

      expect(result).toHaveProperty('acceptInviteUrl');
    });

    it('should reject an organization admin inviting an owner', async () => {
      const caller = await createCallerForRouter(testRouter, orgAdminUser.id);

      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: `${crypto.randomUUID()}@org-admin-invite-owner.example.com`,
          role: 'owner',
        })
      ).rejects.toThrow('Only an organization owner can manage owners');
    });

    it('should reject inviting someone who is not a parent organization member', async () => {
      const childOrg = await createOrganizationWithSeats(
        'Child Members Organization',
        regularUser.id
      );
      await db
        .update(organizations)
        .set({ parent_organization_id: testOrganization.id })
        .where(eq(organizations.id, childOrg.id));

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.organizations.members.invite({
          organizationId: childOrg.id,
          email: 'child-org-invite@example.com',
          role: 'member',
        })
      ).rejects.toThrow(
        'Child organizations can only invite people who are already members of the parent organization.'
      );
    });

    it('should invite a parent organization member into a child organization', async () => {
      const childOrg = await createOrganizationWithSeats(
        'Child Members Invite Organization',
        regularUser.id
      );
      await db
        .update(organizations)
        .set({ parent_organization_id: testOrganization.id })
        .where(eq(organizations.id, childOrg.id));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.organizations.members.invite({
        organizationId: childOrg.id,
        email: memberUser.google_user_email,
        role: 'member',
      });

      expect(result).toHaveProperty('acceptInviteUrl');
    });

    it('lets a parent owner invite into a child organization created by another user', async () => {
      const childOwner = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@inherited-child-invite-owner.example.com`,
        is_admin: false,
      });
      const child = await createOrganization('Inherited Child Members Invite', childOwner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: testOrganization.id, require_seats: false })
        .where(eq(organizations.id, child.id));

      try {
        const directMembership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          ),
        });
        expect(directMembership).toBeUndefined();

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.organizations.members.invite({
          organizationId: child.id,
          email: memberUser.google_user_email,
          role: 'member',
        });

        expect(result).toHaveProperty('acceptInviteUrl');
        const invitation = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, result.invitationId),
        });
        expect(invitation).toMatchObject({
          organization_id: child.id,
          email: memberUser.google_user_email,
          role: 'member',
        });
      } finally {
        await db
          .delete(organization_invitations)
          .where(eq(organization_invitations.organization_id, child.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, child.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
      }
    });

    it('should reject billing managers inviting owners', async () => {
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: `${crypto.randomUUID()}@billing-manager-owner-invite.example.com`,
          role: 'owner',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should allow billing managers inviting members', async () => {
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: `${crypto.randomUUID()}@billing-manager-member-invite.example.com`,
        role: 'member',
      });

      expect(result).toHaveProperty('acceptInviteUrl');
      expect(result.acceptInviteUrl).toMatch(/^https?:\/\/.+\/users\/accept-invite\/.+$/);
    });

    it('should reject billing managers inviting billing managers', async () => {
      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: `${crypto.randomUUID()}@billing-manager-billing-invite.example.com`,
          role: 'billing_manager',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should throw UNAUTHORIZED error for non-member users', async () => {
      const caller = await createCallerForRouter(testRouter, nonMemberUser.id);

      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: 'non-member-invite@example.com',
          role: 'member',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should throw NOT_FOUND error for non-existent organization', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentOrgId = '550e8400-e29b-41d4-a716-446655440003';

      await expect(
        caller.organizations.members.invite({
          organizationId: nonExistentOrgId,
          email: 'test@example.com',
          role: 'member',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should validate input schema', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Test invalid UUID
      await expect(
        caller.organizations.members.invite({
          organizationId: 'invalid-uuid',
          email: 'test@example.com',
          role: 'member',
        })
      ).rejects.toThrow();

      // Test invalid email
      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: 'invalid-email',
          role: 'member',
        })
      ).rejects.toThrow();

      // Test invalid role
      await expect(
        caller.organizations.members.invite({
          organizationId: testOrganization.id,
          email: 'test@example.com',
          // @ts-expect-error Testing invalid role
          role: 'invalid-role',
        })
      ).rejects.toThrow();
    });
  });

  describe('deleteInvite procedure', () => {
    let testInviteId: string;

    beforeAll(async () => {
      // Create a test invitation to delete
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: 'delete-test@example.com',
        role: 'member',
      });

      // Get the invitation ID from the database
      const { db } = await import('@kilocode/web-shared/lib/drizzle');
      const { organization_invitations } = await import('@kilocode/db/schema');
      const { eq, and } = await import('drizzle-orm');

      const invitation = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, testOrganization.id),
            eq(organization_invitations.email, 'delete-test@example.com')
          )
        )
        .limit(1);

      testInviteId = invitation[0].id;
    });

    it('should delete invitation for organization owner', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.organizations.members.deleteInvite({
        organizationId: testOrganization.id,
        inviteId: testInviteId,
      });

      expect(result).toEqual({
        success: true,
        updated: testInviteId,
      });
    });

    it('revoked invitation never produces a later invite email', async () => {
      const sendInviteEmail = jest.mocked(sendOrganizationInviteEmail);
      sendInviteEmail.mockClear();

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const email = `${crypto.randomUUID()}@revoke-no-mail.example.com`;

      const result = await caller.organizations.members.invite({
        organizationId: testOrganization.id,
        email,
        role: 'member',
      });

      await caller.organizations.members.deleteInvite({
        organizationId: testOrganization.id,
        inviteId: result.invitationId,
      });

      await dispatchQueuedInviteEmails({ limit: 5000 });

      // The revoked invitation's email must never be sent, even though the drain
      // may still deliver other pending rows. The expired invitation's terminal
      // outbox row is pruned by the same drain.
      expect(sendInviteEmail).not.toHaveBeenCalledWith(expect.objectContaining({ to: email }));

      const remainingOutbox = await db
        .select()
        .from(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, result.invitationId));
      expect(remainingOutbox).toHaveLength(0);
    });

    it('should allow admin to delete member invitation', async () => {
      // Create a test admin user for this test
      const testAdminUser = await insertTestUser({
        google_user_email: 'test-admin-delete@example.com',
        google_user_name: 'Test Admin Delete User',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, testAdminUser.id, 'owner');

      // Create a member invitation
      const ownerCaller = await createCallerForRouter(testRouter, regularUser.id);
      await ownerCaller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: 'admin-delete-member@example.com',
        role: 'member',
      });

      // Get the invitation ID from the database
      const { db } = await import('@kilocode/web-shared/lib/drizzle');
      const { organization_invitations } = await import('@kilocode/db/schema');
      const { eq, and } = await import('drizzle-orm');

      const invitation = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, testOrganization.id),
            eq(organization_invitations.email, 'admin-delete-member@example.com')
          )
        )
        .limit(1);

      const inviteId = invitation[0].id;

      const caller = await createCallerForRouter(testRouter, testAdminUser.id);

      const result = await caller.organizations.members.deleteInvite({
        organizationId: testOrganization.id,
        inviteId: inviteId,
      });

      expect(result).toEqual({
        success: true,
        updated: inviteId,
      });
    });

    it('should reject billing managers deleting invitations', async () => {
      const ownerCaller = await createCallerForRouter(testRouter, regularUser.id);
      const invitedEmail = `${crypto.randomUUID()}@billing-manager-delete-invite.example.com`;
      await ownerCaller.organizations.members.invite({
        organizationId: testOrganization.id,
        email: invitedEmail,
        role: 'member',
      });

      const { db } = await import('@kilocode/web-shared/lib/drizzle');
      const { organization_invitations } = await import('@kilocode/db/schema');
      const { eq, and } = await import('drizzle-orm');

      const invitation = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, testOrganization.id),
            eq(organization_invitations.email, invitedEmail)
          )
        )
        .limit(1);

      const caller = await createCallerForRouter(testRouter, billingManagerUser.id);

      await expect(
        caller.organizations.members.deleteInvite({
          organizationId: testOrganization.id,
          inviteId: invitation[0].id,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should throw NOT_FOUND error for non-existent invitation', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentInviteId = '550e8400-e29b-41d4-a716-446655440004';

      await expect(
        caller.organizations.members.deleteInvite({
          organizationId: testOrganization.id,
          inviteId: nonExistentInviteId,
        })
      ).rejects.toThrow('Invitation not found');
    });

    it('should throw UNAUTHORIZED error for non-member users', async () => {
      const caller = await createCallerForRouter(testRouter, nonMemberUser.id);

      await expect(
        caller.organizations.members.deleteInvite({
          organizationId: testOrganization.id,
          inviteId: 'some-invite-id',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should validate input schema', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Test invalid UUID
      await expect(
        caller.organizations.members.deleteInvite({
          organizationId: 'invalid-uuid',
          inviteId: 'some-invite-id',
        })
      ).rejects.toThrow();
    });
  });
});
