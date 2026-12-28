import { describe, test, expect, afterEach, beforeEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { db, sql, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_context_preferences,
  cli_sessions_v2,
  kiloclaw_instances,
  organizations,
  organization_service_accounts,
  organization_sso_domains,
  external_side_effect_outbox,
  organization_audit_logs,
  organization_invitations,
  organization_memberships,
  organization_membership_removals,
  organization_seats_purchases,
  organization_user_limits,
  shared_cloud_agent_sessions,
  kilocode_users,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, and, asc, inArray } from 'drizzle-orm';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  AUTHORITY_HOLD_CHUNK_SIZE,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  serviceAccountEmail,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import {
  getUserOrganizationsWithSeats,
  getProfileOrganizations,
  createOrganization,
  defaultOrganizationSettings,
  addUserToOrganization,
  addSsoUserToOrganization,
  OrganizationRoleUpdateLimitError,
  updateUserRoleInOrganization,
  inviteUserToOrganization,
  hashOrganizationInviteToken,
  CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER,
  CHILD_ORGANIZATION_ACCEPT_REQUIRES_PARENT_MEMBER,
  getOrganizationMembers,
  acceptOrganizationInvite,
  lockOrganizationMembershipMutation,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
  mutateOrganizationSettings,
  markOrganizationAsDeleted,
} from './organizations';
import { getOrganizationGroupPolicyContext } from './organization-group-policy-context.server';
import type { OrganizationRole, OrganizationSettings } from './organization-types';
import { bumpOrganizationGroupPolicyRevision } from './organization-groups';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { DEFAULT_MEMBER_DAILY_LIMIT_USD } from '@kilocode/web-shared/lib/organizations/constants';
import {
  openAiChatGptConnectorCacheGeneration,
  readOpenAiChatGptConnectorCache,
  resetOpenAiChatGptConnectorCacheForTest,
  writeOpenAiChatGptConnectorCache,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { lockOrganizationServiceAccountMutations } from './service-account-teardown';

// The real hold reserves, re-plans and commits against the database; only the UTS round trip is a
// stand-in that prepares every request.
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  return {
    ...actual,
    runHeldWebAuthorityMutation: jest.fn(
      (mutation: Parameters<typeof actual.runHeldWebAuthorityMutation>[0]) =>
        actual.runHeldWebAuthorityMutation(mutation, {
          ready: async () => true,
          command: async (action, request) => ({
            outcome: action === 'prepare' ? 'prepared' : 'committed',
            intent_id: request.intent_id,
            batch_digest: 'b'.repeat(64),
            applied_count: 0,
          }),
          cancel: async () => null,
          effect: async () => true,
        })
    ),
  };
});

/**
 * Resolves once `reportBlocked` sees a lock waiter row (same bounded poll the
 * serialization tests use against pg_stat_activity); throws when the loop
 * exhausts, so a missing interleaving fails with its cause, not a timeout.
 */
async function waitForRowLockWaiter(reportBlocked: () => Promise<boolean>): Promise<void> {
  let blocked = false;
  for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
    blocked = await reportBlocked();
  }
  if (!blocked) {
    throw new Error('Settings write never queued behind the organization row lock');
  }
}

describe('Organizations', () => {
  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_user_limits);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_invitations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_membership_removals);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_seats_purchases);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kiloclaw_instances);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(shared_cloud_agent_sessions);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(cli_sessions_v2);
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(sql`${organizations.parent_organization_id} IS NOT NULL`);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  describe('createOrganization', () => {
    test('returns fresh base default settings on every call', () => {
      const first = defaultOrganizationSettings();
      const second = defaultOrganizationSettings();

      expect(first).toEqual({ enable_usage_limits: false, code_indexing_enabled: true });
      expect(second).toEqual(first);
      expect(first).not.toBe(second);
    });

    test('enables recommendations digest for new enterprise organizations only', async () => {
      const user = await insertTestUser();

      const enterprise = await createOrganization(
        'Enterprise with recommendations',
        user.id,
        true,
        undefined,
        'enterprise'
      );
      const teams = await createOrganization(
        'Teams without recommendations',
        user.id,
        true,
        undefined,
        'teams'
      );

      expect(enterprise.settings.recommendations_digest_enabled).toBe(true);
      expect(teams.settings.recommendations_digest_enabled).toBeUndefined();
    });
  });

  describe('isOrganizationMember', () => {
    test('returns true for a member of an active organization', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Active membership', user.id);

      await expect(isOrganizationMember(db, organization.id, user.id)).resolves.toBe(true);
    });

    test('returns false for a member of a soft-deleted organization', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Deleted membership', user.id);
      await markOrganizationAsDeleted(organization.id);

      await expect(isOrganizationMember(db, organization.id, user.id)).resolves.toBe(false);
    });

    test('returns false for a user who is not a member', async () => {
      const user = await insertTestUser();
      const nonMember = await insertTestUser();
      const organization = await createOrganization('Membership of another user', user.id);

      await expect(isOrganizationMember(db, organization.id, nonMember.id)).resolves.toBe(false);
    });
  });

  describe('markOrganizationAsDeleted', () => {
    test('clears the Anthropic user profile id', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Deleted Anthropic profile', user.id);
      await db
        .update(organizations)
        .set({ anthropic_user_profile_id: 'uprof_test_org_delete' })
        .where(eq(organizations.id, organization.id));

      await markOrganizationAsDeleted(organization.id);

      const [deleted] = await db
        .select({
          deleted_at: organizations.deleted_at,
          anthropic_user_profile_id: organizations.anthropic_user_profile_id,
        })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(deleted.deleted_at).not.toBeNull();
      expect(deleted.anthropic_user_profile_id).toBeNull();
    });

    test('disables only the deleted organization briefing context', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Deleted briefing context', user.id);
      await db.insert(agent_briefing_context_preferences).values([
        { kilo_user_id: user.id, context_key: 'personal', enabled: true, model: 'test/model' },
        {
          kilo_user_id: user.id,
          context_key: organization.id,
          organization_id: organization.id,
          enabled: true,
          model: 'test/model',
        },
      ]);

      await markOrganizationAsDeleted(organization.id);

      const contexts = await db
        .select({
          key: agent_briefing_context_preferences.context_key,
          enabled: agent_briefing_context_preferences.enabled,
        })
        .from(agent_briefing_context_preferences)
        .where(eq(agent_briefing_context_preferences.kilo_user_id, user.id));
      expect(Object.fromEntries(contexts.map(context => [context.key, context.enabled]))).toEqual({
        personal: true,
        [organization.id]: false,
      });
    });

    test('tears down live service accounts and skips already soft-deleted ones idempotently', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Deleted service accounts', owner.id);

      const liveAccountId = randomUUID();
      const liveUserId = serviceAccountUserId(liveAccountId);
      const initialPepper = 'live-service-account-pepper';
      await insertTestUser({
        id: liveUserId,
        google_user_email: serviceAccountEmail(liveAccountId),
        normalized_email: serviceAccountEmail(liveAccountId),
        email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
        is_bot: true,
        google_user_name: 'Live Bot',
        api_token_pepper: initialPepper,
        stripe_customer_id: `bot_stripe_${liveUserId}`,
      });
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: liveUserId,
        role: 'member',
      });
      await db.insert(organization_service_accounts).values({
        id: liveAccountId,
        organization_id: organization.id,
        kilo_user_id: liveUserId,
        name: 'Live Bot',
        status: 'active',
        created_by_user_id: owner.id,
      });

      const deletedAccountId = randomUUID();
      const deletedUserId = serviceAccountUserId(deletedAccountId);
      await insertTestUser({
        id: deletedUserId,
        google_user_email: serviceAccountEmail(deletedAccountId),
        normalized_email: serviceAccountEmail(deletedAccountId),
        email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
        is_bot: true,
        google_user_name: 'Already Deleted Bot',
        api_token_pepper: 'already-deleted-pepper',
        stripe_customer_id: `bot_stripe_${deletedUserId}`,
      });
      await db.insert(organization_service_accounts).values({
        id: deletedAccountId,
        organization_id: organization.id,
        kilo_user_id: deletedUserId,
        name: 'Already Deleted Bot',
        status: 'suspended',
        created_by_user_id: owner.id,
        deleted_at: new Date(Date.now() - 60_000).toISOString(),
      });

      try {
        await markOrganizationAsDeleted(organization.id);

        const [liveAccount] = await db
          .select()
          .from(organization_service_accounts)
          .where(eq(organization_service_accounts.id, liveAccountId));
        expect(liveAccount?.deleted_at).not.toBeNull();
        expect(liveAccount?.status).toBe('suspended');

        const [liveUser] = await db
          .select()
          .from(kilocode_users)
          .where(eq(kilocode_users.id, liveUserId));
        expect(liveUser?.api_token_pepper).not.toBe(initialPepper);
        expect(liveUser?.blocked_at).not.toBeNull();
        expect(liveUser?.blocked_reason).toBe('service-account-deleted');

        expect(
          await db
            .select()
            .from(organization_memberships)
            .where(eq(organization_memberships.kilo_user_id, liveUserId))
        ).toEqual([]);

        const liveEvents = await db
          .select()
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, liveUserId));
        expect(liveEvents.map(event => event.kind).sort()).toEqual([
          'membership-removed',
          'revoke',
        ]);

        const [deletedUser] = await db
          .select()
          .from(kilocode_users)
          .where(eq(kilocode_users.id, deletedUserId));
        expect(deletedUser?.api_token_pepper).toBe('already-deleted-pepper');
        expect(deletedUser?.blocked_at).toBeNull();
        expect(
          await db
            .select()
            .from(uts_web_authority_outbox)
            .where(eq(uts_web_authority_outbox.subject, deletedUserId))
        ).toEqual([]);

        await markOrganizationAsDeleted(organization.id);

        const [liveUserAfterRepeat] = await db
          .select()
          .from(kilocode_users)
          .where(eq(kilocode_users.id, liveUserId));
        expect(liveUserAfterRepeat?.api_token_pepper).toBe(liveUser?.api_token_pepper);
        expect(
          await db
            .select()
            .from(uts_web_authority_outbox)
            .where(eq(uts_web_authority_outbox.subject, liveUserId))
        ).toHaveLength(2);
      } finally {
        await db
          .delete(uts_web_authority_outbox)
          .where(inArray(uts_web_authority_outbox.subject, [liveUserId, deletedUserId]));
        await db
          .delete(uts_web_authority_versions)
          .where(inArray(uts_web_authority_versions.subject, [liveUserId, deletedUserId]));
      }
    });

    test('batches teardown across multiple service accounts with distinct peppers', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Deleted multiple service accounts', owner.id);

      const accounts = [randomUUID(), randomUUID(), randomUUID()].map(accountId => {
        const userId = serviceAccountUserId(accountId);
        return { accountId, userId, initialPepper: `initial-pepper-${accountId}` };
      });
      for (const account of accounts) {
        await insertTestUser({
          id: account.userId,
          google_user_email: serviceAccountEmail(account.accountId),
          normalized_email: serviceAccountEmail(account.accountId),
          email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
          is_bot: true,
          google_user_name: `Bot ${account.accountId}`,
          api_token_pepper: account.initialPepper,
          stripe_customer_id: `bot_stripe_${account.userId}`,
        });
        await db.insert(organization_memberships).values({
          organization_id: organization.id,
          kilo_user_id: account.userId,
          role: 'member',
        });
        await db.insert(organization_service_accounts).values({
          id: account.accountId,
          organization_id: organization.id,
          kilo_user_id: account.userId,
          name: `Bot ${account.accountId}`,
          status: 'active',
          created_by_user_id: owner.id,
        });
      }

      const userIds = accounts.map(account => account.userId);
      try {
        await markOrganizationAsDeleted(organization.id);

        const users = await db
          .select()
          .from(kilocode_users)
          .where(inArray(kilocode_users.id, userIds));
        expect(users).toHaveLength(accounts.length);
        for (const account of accounts) {
          const user = users.find(candidate => candidate.id === account.userId);
          expect(user?.api_token_pepper).not.toBe(account.initialPepper);
          expect(user?.blocked_at).not.toBeNull();
          expect(user?.blocked_reason).toBe('service-account-deleted');
        }
        expect(new Set(users.map(user => user.api_token_pepper)).size).toBe(accounts.length);

        expect(
          await db
            .select()
            .from(organization_memberships)
            .where(inArray(organization_memberships.kilo_user_id, userIds))
        ).toEqual([]);

        for (const userId of userIds) {
          const events = await db
            .select()
            .from(uts_web_authority_outbox)
            .where(eq(uts_web_authority_outbox.subject, userId));
          expect(events.map(event => event.kind).sort()).toEqual(['membership-removed', 'revoke']);
          const membershipRemoved = events.find(event => event.kind === 'membership-removed');
          expect(membershipRemoved?.body).toMatchObject({
            org_id: organization.id,
            change: 'removed',
            notify: [owner.id],
          });
        }
      } finally {
        await db
          .delete(uts_web_authority_outbox)
          .where(inArray(uts_web_authority_outbox.subject, userIds));
        await db
          .delete(uts_web_authority_versions)
          .where(inArray(uts_web_authority_versions.subject, userIds));
      }
    });

    test('soft-delete does not queue behind the service-account advisory lock', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Advisory lock ordering', owner.id);

      const { outcome, deletion } = await db.transaction(async tx => {
        await lockOrganizationServiceAccountMutations(tx, organization.id);
        const deletion = markOrganizationAsDeleted(organization.id);
        let timeout: NodeJS.Timeout | undefined;
        const outcome = await Promise.race([
          deletion.then(() => 'done' as const),
          new Promise<'blocked'>(resolve => {
            timeout = setTimeout(() => resolve('blocked'), 2_000);
          }),
        ]);
        clearTimeout(timeout);
        return { outcome, deletion };
      });
      await deletion;

      expect(outcome).toBe('done');
    });
  });

  describe('getUserOrganizationsWithSeats', () => {
    test('should return empty array when user has no organizations', async () => {
      const user = await insertTestUser();

      const result = await getUserOrganizationsWithSeats(user.id);

      expect(result).toEqual([]);
    });

    test('should return organizations for user with single organization', async () => {
      const user = await insertTestUser();
      const orgName = 'Test Organization';

      const organization = await createOrganization(orgName, user.id);
      const result = await getUserOrganizationsWithSeats(user.id);

      expect(result).toHaveLength(1);
      expect(result[0].organizationId).toBe(organization.id);
      expect(result[0].organizationName).toBe(orgName);
      expect(result[0].role).toBe('owner');
    });

    test('should return multiple organizations for user with multiple memberships', async () => {
      const user = await insertTestUser();
      const org1 = await createOrganization('Organization 1', user.id);

      const otherUser = await insertTestUser();
      const org2 = await createOrganization('Organization 2', otherUser.id);

      await addUserToOrganization(org2.id, user.id, 'member');

      const result = await getUserOrganizationsWithSeats(user.id);

      expect(result).toHaveLength(2);

      const orgIds = result.map(r => r.organizationId);
      expect(orgIds).toContain(org1.id);
      expect(orgIds).toContain(org2.id);

      const ownerMembership = result.find(r => r.role === 'owner');
      const memberMembership = result.find(r => r.role === 'member');

      expect(ownerMembership?.organizationName).toBe('Organization 1');
      expect(memberMembership?.organizationName).toBe('Organization 2');
    });

    test('should not return organizations where user is not a member', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await createOrganization('Other User Org', user2.id);

      const result = await getUserOrganizationsWithSeats(user1.id);

      expect(result).toEqual([]);
    });

    test('returns exactly the documented UserOrganizationWithSeats key set with no extra org fields', async () => {
      const user = await insertTestUser();
      await createOrganization('Key Set Org', user.id);

      const result = await getUserOrganizationsWithSeats(user.id);

      expect(result).toHaveLength(1);
      expect(Object.keys(result[0]).sort()).toEqual(
        [
          'balance',
          'created_at',
          'isSalesDemo',
          'isTrialExpiredForEnforcement',
          'memberCount',
          'organizationId',
          'organizationName',
          'parentOrganizationId',
          'plan',
          'requireSeats',
          'role',
          'seatCount',
          'trialEndsAt',
          'trialStatus',
        ].sort()
      );
      expect(Object.keys(result[0].seatCount).sort()).toEqual(['total', 'used'].sort());
    });

    test('carries the subscription gate verdict for a hard-expired trial', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Lapsed Trial Org', user.id);
      await db
        .update(organizations)
        .set({
          free_trial_end_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
          require_seats: true,
        })
        .where(eq(organizations.id, organization.id));

      const [row] = await getUserOrganizationsWithSeats(user.id);

      expect(row?.isTrialExpiredForEnforcement).toBe(true);
    });

    test('keeps a running trial entitled', async () => {
      const user = await insertTestUser();
      await createOrganization('Running Trial Org', user.id);

      const [row] = await getUserOrganizationsWithSeats(user.id);

      expect(row?.isTrialExpiredForEnforcement).toBe(false);
    });

    test('publishes a running trial with the date it ends', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Trial Readout Org', user.id);

      const [row] = await getUserOrganizationsWithSeats(user.id);

      // A fresh organization is deep inside its 14-day window, so the row
      // carries the stage a client renders "on trial" from.
      expect(row?.trialStatus).toBe('trial_active');
      // The date is the organization's own trial end, published as an ISO
      // instant so a device never parses a Postgres timestamp.
      expect(String(row?.trialEndsAt)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(Date.parse(String(row?.trialEndsAt))).toBe(
        Date.parse(String(organization.free_trial_end_at))
      );
    });

    test('publishes no trial once it has lapsed', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Lapsed Readout Org', user.id);
      await db
        .update(organizations)
        .set({
          free_trial_end_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
          require_seats: true,
        })
        .where(eq(organizations.id, organization.id));

      const [row] = await getUserOrganizationsWithSeats(user.id);

      expect(row?.trialStatus).toBeNull();
      expect(row?.trialEndsAt).toBeNull();
    });

    test('publishes no trial once a seat subscription pays for the plan', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Subscribed Readout Org', user.id);
      await db.insert(organization_seats_purchases).values({
        subscription_stripe_id: 'sub_readout_active',
        organization_id: organization.id,
        seat_count: 5,
        amount_usd: 50.0,
        starts_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        subscription_status: 'active',
      });

      const [row] = await getUserOrganizationsWithSeats(user.id);

      expect(row?.trialStatus).toBeNull();
      expect(row?.trialEndsAt).toBeNull();
    });

    test('keeps a lapsed trial entitled when trial messaging is suppressed', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Sponsored Trial Org', user.id);
      await db
        .update(organizations)
        .set({
          free_trial_end_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
          settings: { suppress_trial_messaging: true },
        })
        .where(eq(organizations.id, organization.id));

      const [row] = await getUserOrganizationsWithSeats(user.id);

      expect(row?.isTrialExpiredForEnforcement).toBe(false);
    });
  });

  describe('getProfileOrganizations', () => {
    test('returns standalone organizations', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Standalone Organization', user.id);

      const result = await getProfileOrganizations(user.id);

      expect(result).toEqual([
        {
          id: organization.id,
          name: organization.name,
          role: 'owner',
        },
      ]);
    });

    test('prefers a sales demo org over an older non-demo org', async () => {
      const user = await insertTestUser();
      const older = await createOrganization('Older Org', user.id);
      await db
        .update(organizations)
        .set({ created_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, older.id));

      const demo = await createOrganization('Sales Demo Org', user.id);
      await db
        .update(organizations)
        .set({ settings: { is_sales_demo: true } })
        .where(eq(organizations.id, demo.id));

      const result = await getProfileOrganizations(user.id);

      expect(result.map(organization => organization.id)[0]).toBe(demo.id);
    });

    test('hides a parent when the user is also a member of its child', async () => {
      const user = await insertTestUser();
      const parent = await createOrganization('Parent Organization', user.id);
      const child = await createOrganization('Child Organization', user.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const result = await getProfileOrganizations(user.id);

      expect(result).toEqual([
        {
          id: child.id,
          name: child.name,
          role: 'owner',
        },
      ]);
    });

    test('returns a parent when the user has no child membership', async () => {
      const user = await insertTestUser();
      const childOwner = await insertTestUser();
      const parent = await createOrganization('Parent Organization', user.id);
      const child = await createOrganization('Child Organization', childOwner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const result = await getProfileOrganizations(user.id);

      expect(result).toEqual([
        {
          id: parent.id,
          name: parent.name,
          role: 'owner',
        },
      ]);
    });

    test('returns a child when the user has no parent membership', async () => {
      const hierarchyOwner = await insertTestUser();
      const user = await insertTestUser();
      const parent = await createOrganization('Parent Organization', hierarchyOwner.id);
      const child = await createOrganization('Child Organization', hierarchyOwner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await addUserToOrganization(child.id, user.id, 'member');

      const result = await getProfileOrganizations(user.id);

      expect(result).toEqual([
        {
          id: child.id,
          name: child.name,
          role: 'member',
        },
      ]);
    });

    test('keeps unrelated organizations alongside child memberships', async () => {
      const user = await insertTestUser();
      const parent = await createOrganization('Parent Organization', user.id);
      const childOne = await createOrganization('First Child', user.id);
      const childTwo = await createOrganization('Second Child', user.id);
      const unrelated = await createOrganization('Unrelated Organization', user.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, childOne.id));
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, childTwo.id));

      const result = await getProfileOrganizations(user.id);

      expect(result).toHaveLength(3);
      expect(result.map(organization => organization.id)).toEqual(
        expect.arrayContaining([childOne.id, childTwo.id, unrelated.id])
      );
      expect(result.map(organization => organization.id)).not.toContain(parent.id);
    });

    test('excludeAccessBlocked omits a hard-expired trial org with no active subscription', async () => {
      const user = await insertTestUser();
      const activeTrial = await createOrganization('Active Trial Org', user.id);
      const blocked = await createOrganization('Access Blocked Org', user.id);
      await db
        .update(organizations)
        .set({ free_trial_end_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, blocked.id));

      const result = await getProfileOrganizations(user.id, { excludeAccessBlocked: true });

      expect(result.map(organization => organization.id)).toEqual([activeTrial.id]);
    });

    test('excludeAccessBlocked keeps a hard-expired trial org with an active seat purchase', async () => {
      const user = await insertTestUser();
      const subscribed = await createOrganization('Subscribed Org', user.id);
      await db
        .update(organizations)
        .set({ free_trial_end_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, subscribed.id));
      await db.insert(organization_seats_purchases).values({
        subscription_stripe_id: 'sub_profile_active',
        organization_id: subscribed.id,
        seat_count: 5,
        amount_usd: 50.0,
        starts_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        subscription_status: 'active',
      });

      const result = await getProfileOrganizations(user.id, { excludeAccessBlocked: true });

      expect(result.map(organization => organization.id)).toEqual([subscribed.id]);
    });

    test('includes hard-expired trial organizations by default', async () => {
      const user = await insertTestUser();
      const blocked = await createOrganization('Access Blocked Org', user.id);
      await db
        .update(organizations)
        .set({ free_trial_end_at: '2020-01-01T00:00:00.000Z' })
        .where(eq(organizations.id, blocked.id));

      const result = await getProfileOrganizations(user.id);

      expect(result.map(organization => organization.id)).toEqual([blocked.id]);
    });
  });

  describe('createOrganization', () => {
    test('should create organization and add creator as owner', async () => {
      const user = await insertTestUser();
      const orgName = 'New Organization';

      const organization = await createOrganization(orgName, user.id);

      expect(organization.id).toBeDefined();
      expect(organization.name).toBe(orgName);
      expect(organization.created_at).toBeDefined();
      expect(organization.updated_at).toBeDefined();
      expect(organization.total_microdollars_acquired - organization.microdollars_used).toBe(0);
      expect(organization.auto_top_up_enabled).toBe(false);
      expect(organization.settings).toMatchObject({
        enable_usage_limits: false,
        code_indexing_enabled: true,
      });

      const userOrgs = await getUserOrganizationsWithSeats(user.id);

      expect(userOrgs).toHaveLength(1);
      expect(userOrgs[0].role).toBe('owner');
      expect(userOrgs[0].organizationId).toBe(organization.id);
      expect(userOrgs[0].organizationName).toBe(orgName);
    });

    test('should handle organization names with special characters', async () => {
      const user = await insertTestUser();
      const orgName = 'Test Org & Co. (2024)';

      const organization = await createOrganization(orgName, user.id);

      expect(organization.name).toBe(orgName);
    });

    test('should create multiple organizations for same user', async () => {
      const user = await insertTestUser();

      const org1 = await createOrganization('Organization 1', user.id);
      const org2 = await createOrganization('Organization 2', user.id);

      expect(org1.id).not.toBe(org2.id);
      expect(org1.name).toBe('Organization 1');
      expect(org2.name).toBe('Organization 2');

      const userOrgs = await getUserOrganizationsWithSeats(user.id);

      expect(userOrgs).toHaveLength(2);
      expect(userOrgs.every(org => org.role === 'owner')).toBe(true);

      const orgNames = userOrgs.map(org => org.organizationName).sort();
      expect(orgNames).toEqual(['Organization 1', 'Organization 2']);
    });
  });

  describe('addUserToOrganization', () => {
    test('should add user to organization with specified role and return true', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const result = await addUserToOrganization(organization.id, member.id, 'member');

      expect(result).toBe(true);

      const memberOrgs = await getUserOrganizationsWithSeats(member.id);

      expect(memberOrgs).toHaveLength(1);
      expect(memberOrgs[0].role).toBe('member');
      expect(memberOrgs[0].organizationId).toBe(organization.id);
      expect(memberOrgs[0].organizationName).toBe('Test Org');
    });

    test('should return false when user already exists (onConflictDoNothing)', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const firstResult = await addUserToOrganization(organization.id, member.id, 'member');
      expect(firstResult).toBe(true);

      const secondResult = await addUserToOrganization(organization.id, member.id, 'owner');
      expect(secondResult).toBe(false);

      const memberOrgs = await getUserOrganizationsWithSeats(member.id);

      expect(memberOrgs).toHaveLength(1);
      expect(memberOrgs[0].role).toBe('member'); // Original role preserved
    });

    test('should add multiple users to same organization and return true for each', async () => {
      const owner = await insertTestUser();
      const member1 = await insertTestUser();
      const member2 = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const result1 = await addUserToOrganization(organization.id, member1.id, 'member');
      const result2 = await addUserToOrganization(organization.id, member2.id, 'owner');

      expect(result1).toBe(true);
      expect(result2).toBe(true);

      const ownerOrgs = await getUserOrganizationsWithSeats(owner.id);
      const member1Orgs = await getUserOrganizationsWithSeats(member1.id);
      const member2Orgs = await getUserOrganizationsWithSeats(member2.id);

      expect(ownerOrgs).toHaveLength(1);
      expect(member1Orgs).toHaveLength(1);
      expect(member2Orgs).toHaveLength(1);

      expect(ownerOrgs[0].role).toBe('owner');
      expect(member1Orgs[0].role).toBe('member');
      expect(member2Orgs[0].role).toBe('owner');
    });
  });

  describe('addSsoUserToOrganization', () => {
    test('an SSO re-login with an existing membership is a no-op', async () => {
      const member = await insertTestUser();
      const organization = await createOrganization('SSO Org', member.id);
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
        UTS_WEB_AUTHORITY_HOLD: 'on',
      });
      try {
        await expect(addSsoUserToOrganization(organization.id, member.id)).resolves.toBe(false);
        expect(await isOrganizationMember(db, organization.id, member.id)).toBe(true);
      } finally {
        flags.restore();
      }
    });

    test('disables the personal account for a brand-new user provisioned via SSO', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('SSO Org', owner.id);

      const added = await addSsoUserToOrganization(organization.id, member.id, {
        isNewUser: true,
      });

      expect(added).toBe(true);
      const updatedMember = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, member.id),
      });
      expect(updatedMember?.personal_account_disabled).toBe(true);
    });

    test('commits afterJoin in the same transaction and rolls back membership when afterJoin fails', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('SSO Audit Org', owner.id);

      await expect(
        addSsoUserToOrganization(organization.id, member.id, {
          isNewUser: true,
          afterJoin: async tx => {
            await tx.insert(organization_audit_logs).values({
              action: 'organization.sso.auto_provision',
              actor_email: member.google_user_email,
              actor_id: member.id,
              actor_name: member.google_user_name,
              message: 'User joined organization via SSO',
              organization_id: organization.id,
            });
            throw new Error('simulated afterJoin failure');
          },
        })
      ).rejects.toThrow('simulated afterJoin failure');

      expect(await isOrganizationMember(db, organization.id, member.id)).toBe(false);
      const afterRollbackUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, member.id),
      });
      expect(afterRollbackUser?.personal_account_disabled).toBe(false);
      const rolledBackLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.action, 'organization.sso.auto_provision')
          )
        );
      expect(rolledBackLogs).toHaveLength(0);

      const added = await addSsoUserToOrganization(organization.id, member.id, {
        isNewUser: true,
        afterJoin: async tx => {
          await tx.insert(organization_audit_logs).values({
            action: 'organization.sso.auto_provision',
            actor_email: member.google_user_email,
            actor_id: member.id,
            actor_name: member.google_user_name,
            message: 'User joined organization via SSO',
            organization_id: organization.id,
          });
        },
      });
      expect(added).toBe(true);
      expect(await isOrganizationMember(db, organization.id, member.id)).toBe(true);
      const committedLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.action, 'organization.sso.auto_provision')
          )
        );
      expect(committedLogs).toHaveLength(1);

      const afterJoinOnExisting = jest.fn(async () => {});
      await expect(
        addSsoUserToOrganization(organization.id, member.id, {
          afterJoin: afterJoinOnExisting,
        })
      ).resolves.toBe(false);
      expect(afterJoinOnExisting).not.toHaveBeenCalled();
    });

    test.each([
      ['new', 'member'],
      ['new', 'admin'],
      ['new', 'owner'],
      ['new', 'billing_manager'],
      ['existing', 'member'],
      ['existing', 'admin'],
      ['existing', 'owner'],
      ['existing', 'billing_manager'],
    ] as const)(
      'preserves the invited %s account role %s through SSO sign-in and acceptance',
      async (accountKind, role) => {
        const owner = await insertTestUser();
        const organization = await createOrganization('SSO Org', owner.id);
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: 'example.com',
        });
        const email = `jit-invite-${accountKind}-${role}@example.com`;
        const invitation = await inviteUserToOrganization(organization.id, owner.id, email, role);
        const member = await insertTestUser({
          google_user_email: email,
          created_at: new Date(
            new Date(invitation.created_at).getTime() + (accountKind === 'new' ? 1000 : -1000)
          ).toISOString(),
        });

        expect(
          await addSsoUserToOrganization(organization.id, member.id, {
            isNewUser: accountKind === 'new',
            invitationToken: invitation.token,
          })
        ).toBe(false);
        expect(await isOrganizationMember(db, organization.id, member.id)).toBe(false);

        const result = await acceptOrganizationInvite(member.id, invitation.token, {
          provider: 'workos',
          ssoSourceOrganizationId: organization.id,
        });
        expect(result.success).toBe(true);
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, member.id)
          ),
        });
        expect(membership).toMatchObject({ role, invited_by: owner.id });
        const auditLogs = await db
          .select({ action: organization_audit_logs.action })
          .from(organization_audit_logs)
          .where(
            and(
              eq(organization_audit_logs.organization_id, organization.id),
              eq(organization_audit_logs.actor_id, member.id)
            )
          );
        expect(auditLogs).toEqual([{ action: 'organization.user.accept_invite' }]);
        const updatedMember = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, member.id),
        });
        expect(updatedMember?.personal_account_disabled).toBe(accountKind === 'new');
      }
    );

    test('keeps an independently joined member role when accepting an elevated invitation', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser({ google_user_email: 'independent-jit@example.com' });
      const organization = await createOrganization('SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        member.google_user_email,
        'owner'
      );

      expect(await addSsoUserToOrganization(organization.id, member.id)).toBe(true);
      expect(
        await addSsoUserToOrganization(organization.id, member.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      const result = await acceptOrganizationInvite(member.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result).toMatchObject({ success: true, membershipInserted: false });
      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, member.id)
        ),
      });
      expect(membership?.role).toBe('member');
    });

    test.each(['expired', 'revoked', 'accepted'] as const)(
      'does not use a %s invitation to block normal SSO provisioning or grant its role',
      async status => {
        const owner = await insertTestUser();
        const member = await insertTestUser({
          google_user_email: `jit-invite-${status}@example.com`,
        });
        const organization = await createOrganization('SSO Org', owner.id);
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: 'example.com',
        });
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          member.google_user_email,
          'owner'
        );
        await db
          .update(organization_invitations)
          .set(
            status === 'accepted'
              ? { accepted_at: new Date().toISOString() }
              : { expires_at: new Date(Date.now() - 1000).toISOString() }
          )
          .where(eq(organization_invitations.id, invitation.id));

        expect(
          await addSsoUserToOrganization(organization.id, member.id, {
            invitationToken: invitation.token,
          })
        ).toBe(true);
        const result = await acceptOrganizationInvite(member.id, invitation.token, {
          provider: 'workos',
          ssoSourceOrganizationId: organization.id,
        });
        expect(result.success).toBe(false);
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, member.id)
          ),
        });
        expect(membership?.role).toBe('member');
      }
    );

    test('does not grant the invited role when the invitation is revoked after SSO sign-in', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser({ google_user_email: 'jit-revoked-after@example.com' });
      const organization = await createOrganization('SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        member.google_user_email,
        'owner'
      );
      expect(
        await addSsoUserToOrganization(organization.id, member.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      await db
        .update(organization_invitations)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(organization_invitations.id, invitation.id));
      const result = await acceptOrganizationInvite(member.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(false);
      expect(await isOrganizationMember(db, organization.id, member.id)).toBe(false);
    });

    test('does not defer SSO provisioning for another user or an invalid token', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'jit-invite-target@example.com' });
      const other = await insertTestUser({ google_user_email: 'jit-invite-other@example.com' });
      const invalidTokenUser = await insertTestUser({
        google_user_email: 'jit-invite-invalid@example.com',
      });
      const organization = await createOrganization('SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'owner'
      );

      expect(
        await addSsoUserToOrganization(organization.id, other.id, {
          invitationToken: invitation.token,
        })
      ).toBe(true);
      expect(
        await addSsoUserToOrganization(organization.id, invalidTokenUser.id, {
          invitationToken: 'invalid-token',
        })
      ).toBe(true);
      const result = await acceptOrganizationInvite(other.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(false);
    });

    test('matches an IDN invitation across domain spellings and legacy normalization', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser({
        google_user_email: 'idn-member-current@xn--mnchen-3ya.example',
        normalized_email: 'idn-member-invited@münchen.example',
      });
      const organization = await createOrganization('IDN SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'xn--mnchen-3ya.example',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'idn-member-invited@münchen.example',
        'admin'
      );

      expect(
        await addSsoUserToOrganization(organization.id, member.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      const result = await acceptOrganizationInvite(member.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(true);
    });

    test('matches invitation email using the same normalization as acceptance', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser({ google_user_email: 'jit-alias+tag@example.com' });
      const organization = await createOrganization('SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'JIT-ALIAS@example.com',
        'admin'
      );

      expect(
        await addSsoUserToOrganization(organization.id, member.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      const result = await acceptOrganizationInvite(member.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(true);
      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, member.id)
        ),
      });
      expect(membership?.role).toBe('admin');
    });

    test('recognizes the invited account when its stored normalized email is stale', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser({
        google_user_email: 'jit-stale-current@example.com',
        normalized_email: 'jit-stale-old@example.com',
      });
      const organization = await createOrganization('SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'jit-stale-current@example.com',
        'admin'
      );

      // The invitation claims the account, so SSO provisioning defers to it.
      expect(
        await addSsoUserToOrganization(organization.id, member.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      expect(await isOrganizationMember(db, organization.id, member.id)).toBe(false);

      const result = await acceptOrganizationInvite(member.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(true);
      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, member.id)
        ),
      });
      expect(membership?.role).toBe('admin');
    });

    test.each(['other-org', 'wrong-source', 'ordinary'] as const)(
      'does not defer SSO provisioning for a %s invitation',
      async kind => {
        const owner = await insertTestUser();
        const member = await insertTestUser({ google_user_email: `jit-scope-${kind}@example.com` });
        const organization = await createOrganization('SSO Org', owner.id);
        const otherOrganization = await createOrganization('Other Org', owner.id);
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: 'example.com',
        });
        const invitation = await inviteUserToOrganization(
          kind === 'other-org' ? otherOrganization.id : organization.id,
          owner.id,
          member.google_user_email,
          'owner'
        );
        if (kind === 'wrong-source') {
          await db
            .update(organization_invitations)
            .set({ sso_source_organization_id: otherOrganization.id })
            .where(eq(organization_invitations.id, invitation.id));
        } else if (kind === 'ordinary') {
          await db
            .update(organization_invitations)
            .set({ authentication_requirement: 'default', sso_source_organization_id: null })
            .where(eq(organization_invitations.id, invitation.id));
        }

        expect(
          await addSsoUserToOrganization(organization.id, member.id, {
            invitationToken: invitation.token,
          })
        ).toBe(true);
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, member.id)
          ),
        });
        expect(membership?.role).toBe('member');
      }
    );

    test.each(['jit-first', 'accept-first'] as const)(
      'preserves the invitation role when SSO provisioning races acceptance (%s)',
      async order => {
        const owner = await insertTestUser();
        const member = await insertTestUser({ google_user_email: `jit-race-${order}@example.com` });
        const organization = await createOrganization('SSO Org', owner.id);
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: 'example.com',
        });
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          member.google_user_email,
          'admin'
        );
        const add = () =>
          addSsoUserToOrganization(organization.id, member.id, {
            invitationToken: invitation.token,
          });
        const accept = () =>
          acceptOrganizationInvite(member.id, invitation.token, {
            provider: 'workos',
            ssoSourceOrganizationId: organization.id,
          });

        if (order === 'jit-first') {
          const [added, result] = await Promise.all([add(), accept()]);
          expect(added).toBe(false);
          expect(result.success).toBe(true);
        } else {
          const [result, added] = await Promise.all([accept(), add()]);
          expect(result.success).toBe(true);
          expect(added).toBe(false);
        }
        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, member.id)
          ),
        });
        expect(membership?.role).toBe('admin');
      }
    );

    test('leaves the personal account untouched for an existing user authenticating via SSO', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('SSO Org', owner.id);

      const added = await addSsoUserToOrganization(organization.id, member.id);

      expect(added).toBe(true);
      const updatedMember = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, member.id),
      });
      expect(updatedMember?.personal_account_disabled).toBe(false);
    });

    test('does not add a user to a child organization without a live parent membership', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const added = await addSsoUserToOrganization(child.id, member.id, { isNewUser: true });

      expect(added).toBe(false);
      expect(await isOrganizationMember(db, child.id, member.id)).toBe(false);
      const updatedMember = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, member.id),
      });
      expect(updatedMember?.personal_account_disabled).toBe(false);
    });

    test('adds a live parent member to a child organization', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await addUserToOrganization(parent.id, member.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const added = await addSsoUserToOrganization(child.id, member.id);

      expect(added).toBe(true);
      const memberOrgs = await getUserOrganizationsWithSeats(member.id);
      expect(memberOrgs.map(org => org.organizationId).sort()).toEqual(
        [parent.id, child.id].sort()
      );
    });

    test("keeps the invited role for a child organization that inherits its parent's SSO", async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'child-sso-invite@example.com' });
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: parent.id,
        domain: 'example.com',
      });
      await addUserToOrganization(parent.id, invitee.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const invitation = await inviteUserToOrganization(
        child.id,
        owner.id,
        invitee.google_user_email,
        'admin'
      );
      expect(invitation).toMatchObject({
        authentication_requirement: 'workos',
        sso_source_organization_id: parent.id,
      });

      expect(
        await addSsoUserToOrganization(child.id, invitee.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      expect(await isOrganizationMember(db, child.id, invitee.id)).toBe(false);

      const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: parent.id,
      });
      expect(result.success).toBe(true);
      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, child.id),
          eq(organization_memberships.kilo_user_id, invitee.id)
        ),
      });
      expect(membership).toMatchObject({ role: 'admin', invited_by: owner.id });
    });
  });

  describe('updateUserRoleInOrganization', () => {
    test('should update user role from member to owner', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, member.id, 'member');

      const result = await updateUserRoleInOrganization(organization.id, member.id, 'owner');
      expect(result).toBeDefined();

      const memberOrgs = await getUserOrganizationsWithSeats(member.id);

      expect(memberOrgs).toHaveLength(1);
      expect(memberOrgs[0].role).toBe('owner');
    });

    test('should update user role from owner to member', async () => {
      const owner = await insertTestUser();
      const admin = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, admin.id, 'owner');

      await updateUserRoleInOrganization(organization.id, admin.id, 'member');

      const adminOrgs = await getUserOrganizationsWithSeats(admin.id);

      expect(adminOrgs).toHaveLength(1);
      expect(adminOrgs[0].role).toBe('member');
    });

    test('should handle updating role for non-existent membership', async () => {
      const owner = await insertTestUser();
      const nonMember = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const result = await updateUserRoleInOrganization(organization.id, nonMember.id, 'owner');

      expect(result).toBeDefined();

      const nonMemberOrgs = await getUserOrganizationsWithSeats(nonMember.id);
      expect(nonMemberOrgs).toHaveLength(0);
    });

    test('should update updated_at timestamp when role changes', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, member.id, 'member');

      // Wait a bit to ensure timestamp difference
      await new Promise(resolve => setTimeout(resolve, 10));

      await updateUserRoleInOrganization(organization.id, member.id, 'owner');

      const memberOrgs = await getUserOrganizationsWithSeats(member.id);

      expect(memberOrgs).toHaveLength(1);
      expect(memberOrgs[0].role).toBe('owner');
    });

    test('should not affect other users when updating one user role', async () => {
      const owner = await insertTestUser();
      const member1 = await insertTestUser();
      const member2 = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, member1.id, 'member');
      await addUserToOrganization(organization.id, member2.id, 'member');

      await updateUserRoleInOrganization(organization.id, member1.id, 'owner');

      const ownerOrgs = await getUserOrganizationsWithSeats(owner.id);
      const member1Orgs = await getUserOrganizationsWithSeats(member1.id);
      const member2Orgs = await getUserOrganizationsWithSeats(member2.id);

      expect(ownerOrgs).toHaveLength(1);
      expect(member1Orgs).toHaveLength(1);
      expect(member2Orgs).toHaveLength(1);

      expect(ownerOrgs[0].role).toBe('owner');
      expect(member1Orgs[0].role).toBe('owner');
      expect(member2Orgs[0].role).toBe('member');
    });

    test('should update pending invitations when user is not yet a member', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const invitee = await insertTestUser();

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );

      expect(invitation.role).toBe('member');

      await updateUserRoleInOrganization(organization.id, invitee.id, 'owner');

      const [updatedInvitation] = await db
        .select()
        .from(organization_invitations)
        .where(eq(organization_invitations.id, invitation.id));

      expect(updatedInvitation.role).toBe('owner');
      expect(new Date(updatedInvitation.updated_at).getTime()).toBeGreaterThanOrEqual(
        new Date(invitation.updated_at).getTime()
      );
    });

    test('should update pending invitation role for user email', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const invitee = await insertTestUser();

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );

      await updateUserRoleInOrganization(organization.id, invitee.id, 'owner');

      const updatedInvitations = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, organization.id),
            eq(organization_invitations.email, invitee.google_user_email)
          )
        );

      expect(updatedInvitations).toHaveLength(1);
      expect(updatedInvitations[0].role).toBe('owner');
      expect(updatedInvitations[0].id).toBe(invitation.id);
    });

    test('should update a pending invitation addressed with another case or alias', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const invitee = await insertTestUser();
      const [inviteeLocal, inviteeDomain] = invitee.google_user_email.split('@');

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        `${inviteeLocal}+alias@${inviteeDomain.toUpperCase()}`,
        'member'
      );

      await updateUserRoleInOrganization(organization.id, invitee.id, 'owner');

      const [updatedInvitation] = await db
        .select()
        .from(organization_invitations)
        .where(eq(organization_invitations.id, invitation.id));

      expect(updatedInvitation.role).toBe('owner');
    });

    test('should not update expired invitations', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const invitee = await insertTestUser();

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );

      await db
        .update(organization_invitations)
        .set({ expires_at: sql`NOW() - INTERVAL '1 day'` })
        .where(eq(organization_invitations.id, invitation.id));

      await updateUserRoleInOrganization(organization.id, invitee.id, 'owner');

      const [unchangedInvitation] = await db
        .select()
        .from(organization_invitations)
        .where(eq(organization_invitations.id, invitation.id));

      expect(unchangedInvitation.role).toBe('member'); // Should remain unchanged
    });

    test('should not update accepted invitations', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const invitee = await insertTestUser();

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );

      await acceptOrganizationInvite(invitee.id, invitation.token);

      await updateUserRoleInOrganization(organization.id, invitee.id, 'owner');

      const [unchangedInvitation] = await db
        .select()
        .from(organization_invitations)
        .where(eq(organization_invitations.id, invitation.id));

      expect(unchangedInvitation.role).toBe('member'); // Should remain unchanged

      const [membership] = await db
        .select()
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, invitee.id)
          )
        );

      expect(membership.role).toBe('owner');
    });

    test('should reject invitation when user is already a member', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const invitee = await insertTestUser();

      await addUserToOrganization(organization.id, invitee.id, 'member');

      await expect(
        inviteUserToOrganization(organization.id, owner.id, invitee.google_user_email, 'member')
      ).rejects.toThrow('User is already a member of this organization');

      await updateUserRoleInOrganization(organization.id, invitee.id, 'owner');

      const [membership] = await db
        .select()
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, invitee.id)
          )
        );

      expect(membership.role).toBe('owner');
    });

    describe('membership-removed demotion authority', () => {
      const subjects: string[] = [];
      let previousEnv: NodeJS.ProcessEnv;

      beforeEach(() => {
        previousEnv = process.env;
        process.env = {
          ...previousEnv,
          UTS_BROWSER_SESSIONS: 'on',
          UTS_WEB_AUTHORITY_HOLD: 'on',
        };
      });

      afterEach(async () => {
        process.env = previousEnv;
        const ids = subjects.splice(0);
        if (ids.length === 0) return;
        await db
          .delete(uts_web_authority_outbox)
          .where(inArray(uts_web_authority_outbox.subject, ids));
        await db
          .delete(uts_web_authority_intents)
          .where(inArray(uts_web_authority_intents.subject, ids));
        await db
          .delete(uts_web_authority_versions)
          .where(inArray(uts_web_authority_versions.subject, ids));
      });

      function authorityRows(subject: string) {
        return db
          .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, subject))
          .orderBy(asc(uts_web_authority_outbox.source_version));
      }

      async function roleOf(organizationId: string, userId: string) {
        const [membership] = await db
          .select({ role: organization_memberships.role })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, organizationId),
              eq(organization_memberships.kilo_user_id, userId)
            )
          );
        return membership?.role;
      }

      async function memberWithRole(from: OrganizationRole) {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        subjects.push(member.id, owner.id);
        const organization = await createOrganization('Demotion Org', owner.id);
        await addUserToOrganization(organization.id, member.id, from);
        return { owner, member, organization };
      }

      test.each<[OrganizationRole, OrganizationRole]>([
        ['owner', 'member'],
        ['admin', 'member'],
        ['owner', 'billing_manager'],
        ['admin', 'billing_manager'],
        ['billing_manager', 'member'],
      ])('membership-removed: %s -> %s records one demoted event', async (from, to) => {
        const { owner, member, organization } = await memberWithRole(from);

        await expect(updateUserRoleInOrganization(organization.id, member.id, to)).resolves.toEqual(
          { success: true, updated: 'membership' }
        );

        expect(await roleOf(organization.id, member.id)).toBe(to);
        await expect(authorityRows(member.id)).resolves.toEqual([
          {
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: organization.id,
              change: 'demoted',
              notify: [owner.id],
            },
          },
        ]);
      });

      test.each<[OrganizationRole, OrganizationRole]>([
        ['member', 'member'],
        ['member', 'billing_manager'],
        ['member', 'admin'],
        ['owner', 'admin'],
        ['billing_manager', 'billing_manager'],
        ['billing_manager', 'admin'],
        ['billing_manager', 'owner'],
      ])('membership-removed: %s -> %s records no event', async (from, to) => {
        const { member, organization } = await memberWithRole(from);

        await expect(updateUserRoleInOrganization(organization.id, member.id, to)).resolves.toEqual(
          { success: true, updated: 'membership' }
        );

        expect(await roleOf(organization.id, member.id)).toBe(to);
        await expect(authorityRows(member.id)).resolves.toEqual([]);
      });

      test('membership-removed: a repeated demotion records the event once', async () => {
        const { member, organization } = await memberWithRole('admin');

        await updateUserRoleInOrganization(organization.id, member.id, 'member');
        await updateUserRoleInOrganization(organization.id, member.id, 'member');

        await expect(authorityRows(member.id)).resolves.toEqual([
          expect.objectContaining({ kind: 'membership-removed' }),
        ]);
      });

      test('membership-removed: an invitation-only role change records no event', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        subjects.push(invitee.id);
        const organization = await createOrganization('Invitation demotion Org', owner.id);
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'admin'
        );

        await expect(
          updateUserRoleInOrganization(organization.id, invitee.id, 'member')
        ).resolves.toEqual({ success: true, updated: 'invitation' });

        const [updated] = await db
          .select({ role: organization_invitations.role })
          .from(organization_invitations)
          .where(eq(organization_invitations.id, invitation.id));
        expect(updated?.role).toBe('member');
        await expect(authorityRows(invitee.id)).resolves.toEqual([]);
      });

      test('membership-removed: an authorized demotion names the locked actor', async () => {
        const { owner, member, organization } = await memberWithRole('admin');
        const check = jest.fn<
          Promise<void>,
          [
            lockedRole: OrganizationRole,
            actorRoles: { role: OrganizationRole }[],
            tx: DrizzleTransaction,
          ]
        >(async () => undefined);

        await expect(
          updateUserRoleInOrganization(organization.id, member.id, 'member', {
            authorization: { actorId: owner.id, check },
          })
        ).resolves.toEqual({ success: true, updated: 'membership' });

        expect(check).toHaveBeenCalledWith('admin', expect.any(Array), expect.anything());
        await expect(authorityRows(member.id)).resolves.toEqual([
          {
            kind: 'membership-removed',
            body: {
              actor: `user:${owner.id}`,
              org_id: organization.id,
              change: 'demoted',
              notify: [owner.id],
            },
          },
        ]);
      });

      test('membership-removed: an enrolled subject commits the demotion under a prepared hold', async () => {
        const { owner, member, organization } = await memberWithRole('admin');
        await db
          .insert(uts_web_authority_versions)
          .values({ stream: 'user', subject: member.id, source_version: 40, hold_required: true });

        await expect(
          updateUserRoleInOrganization(organization.id, member.id, 'billing_manager')
        ).resolves.toEqual({ success: true, updated: 'membership' });

        expect(await roleOf(organization.id, member.id)).toBe('billing_manager');
        // The hold, not the outbox, carries an enrolled subject's effect.
        await expect(authorityRows(member.id)).resolves.toEqual([]);
        const [version] = await db
          .select({ source_version: uts_web_authority_versions.source_version })
          .from(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, member.id));
        expect(version?.source_version).toBe(41);
        const [intent] = await db
          .select({
            phase: uts_web_authority_intents.phase,
            request: uts_web_authority_intents.request,
          })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, member.id));
        expect(intent?.phase).toBe('committed');
        expect(intent?.request).toMatchObject({
          subject: member.id,
          predecessor_version: 40,
          effects: [
            {
              kind: 'membership-removed',
              body: {
                actor: 'system:organization-membership',
                org_id: organization.id,
                change: 'demoted',
                notify: [owner.id],
                subject: member.id,
                source_version: 41,
              },
            },
          ],
        });
      });

      test('membership-removed: an enrolled subject keeps its role when a caller transaction cannot hold', async () => {
        const { member, organization } = await memberWithRole('owner');
        await db
          .insert(uts_web_authority_versions)
          .values({ stream: 'user', subject: member.id, source_version: 40, hold_required: true });

        await expect(
          withWebAuthorityWriter(tx =>
            updateUserRoleInOrganization(organization.id, member.id, 'member', { tx })
          )
        ).rejects.toThrow('Enrolled authority mutation has no prepared hold');

        expect(await roleOf(organization.id, member.id)).toBe('owner');
        await expect(authorityRows(member.id)).resolves.toEqual([]);
      });

      test('membership update in a caller transaction returns the post-commit connector invalidation', async () => {
        const { member, organization } = await memberWithRole('member');
        resetOpenAiChatGptConnectorCacheForTest();
        writeOpenAiChatGptConnectorCache(member.id, false, openAiChatGptConnectorCacheGeneration());

        let result: Awaited<ReturnType<typeof updateUserRoleInOrganization>> | undefined;
        await withWebAuthorityWriter(async tx => {
          result = await updateUserRoleInOrganization(organization.id, member.id, 'admin', { tx });
          expect(readOpenAiChatGptConnectorCache(member.id)).toBe(false);
        });

        expect(result?.updated).toBe('membership');
        expect(readOpenAiChatGptConnectorCache(member.id)).toBe(false);
        result?.postCommitInvalidation?.();
        expect(readOpenAiChatGptConnectorCache(member.id)).toBeNull();
      });

      test('membership-removed: an enrolled subject promotion succeeds without an authority event', async () => {
        const { member, organization } = await memberWithRole('member');
        await db
          .insert(uts_web_authority_versions)
          .values({ stream: 'user', subject: member.id, source_version: 40, hold_required: true });

        await expect(
          updateUserRoleInOrganization(organization.id, member.id, 'admin')
        ).resolves.toEqual({ success: true, updated: 'membership' });

        expect(await roleOf(organization.id, member.id)).toBe('admin');
        await expect(authorityRows(member.id)).resolves.toEqual([]);
      });

      test('membership-removed: billing_manager -> member emits parent demotion and child removal/demotion events according to direct child roles', async () => {
        const { owner, member, organization: parent } = await memberWithRole('billing_manager');
        const inheritedOnlyChild = await createOrganization('Inherited Only Child', owner.id);
        const directMemberChild = await createOrganization('Direct Member Child', owner.id);
        const directBillingChild = await createOrganization('Direct Billing Child', owner.id);
        const directAdminChild = await createOrganization('Direct Admin Child', owner.id);
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(
            inArray(organizations.id, [
              inheritedOnlyChild.id,
              directMemberChild.id,
              directBillingChild.id,
              directAdminChild.id,
            ])
          );
        await addUserToOrganization(directMemberChild.id, member.id, 'member');
        await addUserToOrganization(directBillingChild.id, member.id, 'billing_manager');
        await addUserToOrganization(directAdminChild.id, member.id, 'admin');

        const [revokedInstance] = await db
          .insert(kiloclaw_instances)
          .values({
            user_id: member.id,
            sandbox_id: `billing-revoked-${randomUUID()}`,
            organization_id: inheritedOnlyChild.id,
          })
          .returning({ id: kiloclaw_instances.id, sandboxId: kiloclaw_instances.sandbox_id });
        const [retainedInstance] = await db
          .insert(kiloclaw_instances)
          .values({
            user_id: member.id,
            sandbox_id: `billing-retained-${randomUUID()}`,
            organization_id: directMemberChild.id,
          })
          .returning({ id: kiloclaw_instances.id });
        const revokedSessionId = `ses_${randomUUID()}`;
        const retainedSessionId = `ses_${randomUUID()}`;
        const revokedPublicId = randomUUID();
        const retainedPublicId = randomUUID();
        await db.insert(cli_sessions_v2).values([
          {
            session_id: revokedSessionId,
            kilo_user_id: member.id,
            organization_id: inheritedOnlyChild.id,
            public_id: revokedPublicId,
          },
          {
            session_id: retainedSessionId,
            kilo_user_id: member.id,
            organization_id: directMemberChild.id,
            public_id: retainedPublicId,
          },
        ]);
        const revokedShareId = randomUUID();
        const retainedShareId = randomUUID();
        await db.insert(shared_cloud_agent_sessions).values([
          {
            public_id: revokedShareId,
            kilo_user_id: member.id,
            organization_id: inheritedOnlyChild.id,
            session_id: revokedSessionId,
            cloud_agent_session_id: `workspace_${randomUUID()}`,
          },
          {
            public_id: retainedShareId,
            kilo_user_id: member.id,
            organization_id: directMemberChild.id,
            session_id: retainedSessionId,
            cloud_agent_session_id: `workspace_${randomUUID()}`,
          },
        ]);

        await expect(updateUserRoleInOrganization(parent.id, member.id, 'member')).resolves.toEqual(
          {
            success: true,
            updated: 'membership',
            revokedChildOrganizationIds: [inheritedOnlyChild.id],
            destroyedInstances: [
              { instanceId: revokedInstance.id, sandboxId: revokedInstance.sandboxId },
            ],
          }
        );

        const [afterRevokedInstance] = await db
          .select({ destroyedAt: kiloclaw_instances.destroyed_at })
          .from(kiloclaw_instances)
          .where(eq(kiloclaw_instances.id, revokedInstance.id));
        const [afterRetainedInstance] = await db
          .select({ destroyedAt: kiloclaw_instances.destroyed_at })
          .from(kiloclaw_instances)
          .where(eq(kiloclaw_instances.id, retainedInstance.id));
        expect(afterRevokedInstance?.destroyedAt).not.toBeNull();
        expect(afterRetainedInstance?.destroyedAt).toBeNull();

        const [afterRevokedSession] = await db
          .select({ publicId: cli_sessions_v2.public_id })
          .from(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, revokedSessionId));
        const [afterRetainedSession] = await db
          .select({ publicId: cli_sessions_v2.public_id })
          .from(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, retainedSessionId));
        expect(afterRevokedSession?.publicId).toBeNull();
        expect(afterRetainedSession?.publicId).toBe(retainedPublicId);

        const [afterRevokedShare] = await db
          .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
          .from(shared_cloud_agent_sessions)
          .where(eq(shared_cloud_agent_sessions.public_id, revokedShareId));
        const [afterRetainedShare] = await db
          .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
          .from(shared_cloud_agent_sessions)
          .where(eq(shared_cloud_agent_sessions.public_id, retainedShareId));
        expect(afterRevokedShare?.revokedAt).not.toBeNull();
        expect(afterRetainedShare?.revokedAt).toBeNull();

        const expectedChildEvents = [
          { orgId: inheritedOnlyChild.id, change: 'removed' as const },
          { orgId: directMemberChild.id, change: 'demoted' as const },
        ].sort((a, b) => (a.orgId < b.orgId ? -1 : a.orgId > b.orgId ? 1 : 0));

        await expect(authorityRows(member.id)).resolves.toEqual([
          {
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: parent.id,
              change: 'demoted',
              notify: [owner.id],
            },
          },
          ...expectedChildEvents.map(({ orgId, change }) => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: orgId,
              change,
              notify: [owner.id],
            },
          })),
        ]);
      });

      test('membership-removed: owner -> member revokes inherited-only child while owner -> billing_manager demotes it', async () => {
        const first = await memberWithRole('owner');
        const revokedChild = await createOrganization('Owner To Member Child', first.owner.id);
        const retainedBillingChild = await createOrganization(
          'Owner To Member Direct Billing Child',
          first.owner.id
        );
        const retainedAdminChild = await createOrganization(
          'Owner To Member Direct Admin Child',
          first.owner.id
        );
        await db
          .update(organizations)
          .set({ parent_organization_id: first.organization.id })
          .where(
            inArray(organizations.id, [
              revokedChild.id,
              retainedBillingChild.id,
              retainedAdminChild.id,
            ])
          );
        await addUserToOrganization(retainedBillingChild.id, first.member.id, 'billing_manager');
        await addUserToOrganization(retainedAdminChild.id, first.member.id, 'admin');

        await updateUserRoleInOrganization(first.organization.id, first.member.id, 'member');

        const firstChildEvents = [
          { orgId: revokedChild.id, change: 'removed' as const },
          { orgId: retainedBillingChild.id, change: 'demoted' as const },
        ].sort((a, b) => (a.orgId < b.orgId ? -1 : a.orgId > b.orgId ? 1 : 0));
        await expect(authorityRows(first.member.id)).resolves.toEqual([
          {
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: first.organization.id,
              change: 'demoted',
              notify: [first.owner.id],
            },
          },
          ...firstChildEvents.map(({ orgId, change }) => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: orgId,
              change,
              notify: [first.owner.id],
            },
          })),
        ]);

        const second = await memberWithRole('owner');
        const keptInheritedChild = await createOrganization(
          'Owner To Billing Child',
          second.owner.id
        );
        await db
          .update(organizations)
          .set({ parent_organization_id: second.organization.id })
          .where(eq(organizations.id, keptInheritedChild.id));

        await updateUserRoleInOrganization(
          second.organization.id,
          second.member.id,
          'billing_manager'
        );

        await expect(authorityRows(second.member.id)).resolves.toEqual([
          {
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: second.organization.id,
              change: 'demoted',
              notify: [second.owner.id],
            },
          },
          {
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: keptInheritedChild.id,
              change: 'demoted',
              notify: [second.owner.id],
            },
          },
        ]);
      });

      test('membership-removed: an enrolled billing_manager -> member commits parent demotion and inherited child removal under one prepared hold', async () => {
        const { owner, member, organization: parent } = await memberWithRole('billing_manager');
        const child = await createOrganization('Held Billing Manager Child', owner.id);
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));
        await db
          .insert(uts_web_authority_versions)
          .values({ stream: 'user', subject: member.id, source_version: 50, hold_required: true });

        await expect(updateUserRoleInOrganization(parent.id, member.id, 'member')).resolves.toEqual(
          {
            success: true,
            updated: 'membership',
            revokedChildOrganizationIds: [child.id],
            destroyedInstances: [],
          }
        );

        expect(await roleOf(parent.id, member.id)).toBe('member');
        await expect(authorityRows(member.id)).resolves.toEqual([]);
        const [intent] = await db
          .select({
            phase: uts_web_authority_intents.phase,
            request: uts_web_authority_intents.request,
          })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, member.id));
        expect(intent?.phase).toBe('committed');
        expect(intent?.request).toMatchObject({
          subject: member.id,
          predecessor_version: 50,
          effects: [
            {
              kind: 'membership-removed',
              body: {
                actor: 'system:organization-membership',
                org_id: parent.id,
                change: 'demoted',
                notify: [owner.id],
                subject: member.id,
                source_version: 51,
              },
            },
            {
              kind: 'membership-removed',
              body: {
                actor: 'system:organization-membership',
                org_id: child.id,
                change: 'removed',
                notify: [owner.id],
                subject: member.id,
                source_version: 52,
              },
            },
          ],
        });
      });

      test('membership-removed: refuses an enrolled demotion exceeding AUTHORITY_HOLD_CHUNK_SIZE effects without updating the role', async () => {
        const { owner, member, organization: parent } = await memberWithRole('billing_manager');
        await db.insert(organizations).values(
          Array.from({ length: AUTHORITY_HOLD_CHUNK_SIZE }, (_, index) => ({
            name: `Chunk Cap Child ${index}`,
            created_by_kilo_user_id: owner.id,
            parent_organization_id: parent.id,
          }))
        );
        await db
          .insert(uts_web_authority_versions)
          .values({ stream: 'user', subject: member.id, source_version: 60, hold_required: true });

        await expect(
          updateUserRoleInOrganization(parent.id, member.id, 'member')
        ).rejects.toBeInstanceOf(OrganizationRoleUpdateLimitError);

        expect(await roleOf(parent.id, member.id)).toBe('billing_manager');
        await expect(authorityRows(member.id)).resolves.toEqual([]);
        await expect(
          db
            .select({ phase: uts_web_authority_intents.phase })
            .from(uts_web_authority_intents)
            .where(eq(uts_web_authority_intents.subject, member.id))
        ).resolves.toEqual([]);
      });

      test.each<[OrganizationRole, OrganizationRole, OrganizationRole]>([
        ['owner', 'billing_manager', 'member'],
        ['admin', 'billing_manager', 'member'],
        ['billing_manager', 'billing_manager', 'member'],
        ['owner', 'admin', 'member'],
      ])(
        'membership-removed: child downgrade %s (parent) + %s -> %s (child) records no event when inherited parent role preserves authority',
        async (parentRole, childFrom, childTo) => {
          const { owner, member, organization: parent } = await memberWithRole(parentRole);
          const child = await createOrganization('Inherited Preserved Child', owner.id);
          await db
            .update(organizations)
            .set({ parent_organization_id: parent.id })
            .where(eq(organizations.id, child.id));
          await addUserToOrganization(child.id, member.id, childFrom);

          await expect(updateUserRoleInOrganization(child.id, member.id, childTo)).resolves.toEqual(
            { success: true, updated: 'membership' }
          );

          expect(await roleOf(child.id, member.id)).toBe(childTo);
          await expect(authorityRows(member.id)).resolves.toEqual([]);
        }
      );

      test('membership-removed: authorized child downgrade records no event when locked parent membership preserves authority', async () => {
        const { owner, member, organization: parent } = await memberWithRole('owner');
        const child = await createOrganization('Authorized Inherited Child', owner.id);
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));
        await addUserToOrganization(child.id, member.id, 'billing_manager');

        await expect(
          updateUserRoleInOrganization(child.id, member.id, 'member', {
            authorization: {
              actorId: owner.id,
              check: async () => undefined,
            },
          })
        ).resolves.toEqual({ success: true, updated: 'membership' });

        expect(await roleOf(child.id, member.id)).toBe('member');
        await expect(authorityRows(member.id)).resolves.toEqual([]);
      });

      test('membership-removed: child admin -> member still records demoted when parent only inherits billing_manager', async () => {
        const { owner, member, organization: parent } = await memberWithRole('billing_manager');
        const child = await createOrganization('Partial Inherited Child', owner.id);
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));
        await addUserToOrganization(child.id, member.id, 'admin');

        await expect(updateUserRoleInOrganization(child.id, member.id, 'member')).resolves.toEqual({
          success: true,
          updated: 'membership',
        });

        expect(await roleOf(child.id, member.id)).toBe('member');
        await expect(authorityRows(member.id)).resolves.toEqual([
          {
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: child.id,
              change: 'demoted',
              notify: [owner.id],
            },
          },
        ]);
      });
    });
  });

  describe('inviteUserToOrganization', () => {
    test('rejects an invitation to a deleted organization with its own message', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Deleted Invite Target', owner.id);
      await db
        .update(organizations)
        .set({ deleted_at: sql`now()` })
        .where(eq(organizations.id, organization.id));

      const error = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'missing-target@example.com',
        'member'
      ).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e : null)
      );

      expect(error?.message).toBe('This organization is no longer available');
    });

    test('should create invitation with correct details', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const inviteeEmail = 'invitee@example.com';

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        inviteeEmail,
        'member'
      );

      expect(invitation.id).toBeDefined();
      expect(invitation.organization_id).toBe(organization.id);
      expect(invitation.email).toBe(inviteeEmail);
      expect(invitation.role).toBe('member');
      expect(invitation.invited_by).toBe(owner.id);
      expect(invitation.token).toBeDefined();
      expect(invitation.expires_at).toBeDefined();
      expect(invitation.accepted_at).toBeNull();
      expect(invitation.created_at).toBeDefined();
      expect(invitation.updated_at).toBeDefined();

      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      expect(uuidRegex.test(invitation.token)).toBe(true);
    });

    test.each([
      { change: 'demoted', isAdmin: false },
      { change: 'removed', isAdmin: false },
      { change: 'demoted', isAdmin: true },
    ])(
      'refuses an owner invitation whose inviter was $change after sending it (staff: $isAdmin)',
      async ({ change, isAdmin }) => {
        const owner = await insertTestUser();
        const inviter = await insertTestUser({ is_admin: isAdmin });
        const invitee = await insertTestUser();
        const organization = await createOrganization('Stale Inviter Org', owner.id);
        await addUserToOrganization(organization.id, inviter.id, 'owner');
        const invitation = await inviteUserToOrganization(
          organization.id,
          inviter.id,
          invitee.google_user_email,
          'owner'
        );
        // Written directly, so an earlier cleanup of pending invitations cannot hide the check.
        const membership = and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, inviter.id)
        );
        if (change === 'demoted') {
          await db.update(organization_memberships).set({ role: 'member' }).where(membership);
        } else {
          await db.delete(organization_memberships).where(membership);
        }

        expect(await acceptOrganizationInvite(invitee.id, invitation.token)).toMatchObject({
          success: false,
          error: 'Invitation is no longer valid',
        });
        expect(
          await db.query.organization_memberships.findFirst({
            where: and(
              eq(organization_memberships.organization_id, organization.id),
              eq(organization_memberships.kilo_user_id, invitee.id)
            ),
          })
        ).toBeUndefined();
      }
    );

    test('accepts an owner invitation a Kilo admin sent without a membership', async () => {
      const owner = await insertTestUser();
      const kiloAdmin = await insertTestUser({ is_admin: true });
      const invitee = await insertTestUser();
      const organization = await createOrganization('Staff Invite Org', owner.id);
      const invitation = await inviteUserToOrganization(
        organization.id,
        kiloAdmin.id,
        invitee.google_user_email,
        'owner'
      );

      expect(await acceptOrganizationInvite(invitee.id, invitation.token)).toMatchObject({
        success: true,
      });
    });

    test('persists the raw token with its digest for the rolling release', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Digest Only Org', owner.id);

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'digest-only@example.com',
        'member'
      );

      const stored = await db.query.organization_invitations.findFirst({
        where: eq(organization_invitations.id, invitation.id),
      });
      // Phase 1 dual-writes the raw token so an instance that predates the
      // digest lookup can still accept the invitation.
      expect(stored?.token).toBe(invitation.token);
      expect(stored?.token_hash).toBe(hashOrganizationInviteToken(invitation.token));
      expect(stored?.token_hash).not.toBe(invitation.token);
    });

    test('should create invitation with owner role', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const inviteeEmail = 'newowner@example.com';

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        inviteeEmail,
        'owner'
      );

      expect(invitation.role).toBe('owner');
    });

    test('should set expiration date to 7 days from now', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const inviteeEmail = 'invitee@example.com';

      const beforeInvite = new Date();
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        inviteeEmail,
        'member'
      );
      const afterInvite = new Date();

      const expiresAt = new Date(invitation.expires_at);
      const expectedMinExpiry = new Date(beforeInvite.getTime() + 7 * 24 * 60 * 60 * 1000 - 1000); // 7 days minus 1 second buffer
      const expectedMaxExpiry = new Date(afterInvite.getTime() + 7 * 24 * 60 * 60 * 1000 + 1000); // 7 days plus 1 second buffer

      expect(expiresAt.getTime()).toBeGreaterThan(expectedMinExpiry.getTime());
      expect(expiresAt.getTime()).toBeLessThan(expectedMaxExpiry.getTime());
    });

    test('should allow multiple invitations to same organization', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const invitation1 = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'user1@example.com',
        'member'
      );

      const invitation2 = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'user2@example.com',
        'owner'
      );

      expect(invitation1.id).not.toBe(invitation2.id);
      expect(invitation1.token).not.toBe(invitation2.token);
      expect(invitation1.email).toBe('user1@example.com');
      expect(invitation2.email).toBe('user2@example.com');
      expect(invitation1.role).toBe('member');
      expect(invitation2.role).toBe('owner');
    });

    test('should allow same email to be invited to different organizations', async () => {
      const owner1 = await insertTestUser();
      const owner2 = await insertTestUser();
      const org1 = await createOrganization('Org 1', owner1.id);
      const org2 = await createOrganization('Org 2', owner2.id);
      const inviteeEmail = 'user@example.com';

      const invitation1 = await inviteUserToOrganization(
        org1.id,
        owner1.id,
        inviteeEmail,
        'member'
      );

      const invitation2 = await inviteUserToOrganization(org2.id, owner2.id, inviteeEmail, 'owner');

      expect(invitation1.organization_id).toBe(org1.id);
      expect(invitation2.organization_id).toBe(org2.id);
      expect(invitation1.email).toBe(inviteeEmail);
      expect(invitation2.email).toBe(inviteeEmail);
      expect(invitation1.role).toBe('member');
      expect(invitation2.role).toBe('owner');
    });

    test('should generate unique tokens for each invitation', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const invitation1 = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'user1@example.com',
        'member'
      );

      const invitation2 = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'user2@example.com',
        'member'
      );

      expect(invitation1.token).not.toBe(invitation2.token);

      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      expect(uuidRegex.test(invitation1.token)).toBe(true);
      expect(uuidRegex.test(invitation2.token)).toBe(true);
    });

    test('should handle email addresses with various formats', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const testEmails = [
        'simple@example.com',
        'user.name@example.com',
        'user+tag@example.com',
        'user123@sub.example.com',
        'UPPERCASE@EXAMPLE.COM',
      ];

      for (const email of testEmails) {
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          email,
          'member'
        );

        expect(invitation.email).toBe(email);
      }
    });

    test('should store invitation in database correctly', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const inviteeEmail = 'invitee@example.com';

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        inviteeEmail,
        'member'
      );

      const storedInvitation = await db.query.organization_invitations.findFirst({
        where: eq(organization_invitations.id, invitation.id),
      });

      expect(storedInvitation).toBeTruthy();
      expect(storedInvitation?.organization_id).toBe(organization.id);
      expect(storedInvitation?.email).toBe(inviteeEmail);
      expect(storedInvitation?.role).toBe('member');
      expect(storedInvitation?.invited_by).toBe(owner.id);
      expect(storedInvitation?.token).toBe(invitation.token);
      expect(storedInvitation?.accepted_at).toBeNull();
    });

    test('should allow admin to invite users', async () => {
      const owner = await insertTestUser();
      const admin = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, admin.id, 'owner');

      const invitation = await inviteUserToOrganization(
        organization.id,
        admin.id,
        'newuser@example.com',
        'member'
      );

      expect(invitation.invited_by).toBe(admin.id);
      expect(invitation.organization_id).toBe(organization.id);
    });

    test('should allow member to invite users (if business logic permits)', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, member.id, 'member');

      const invitation = await inviteUserToOrganization(
        organization.id,
        member.id,
        'newuser@example.com',
        'member'
      );

      expect(invitation.invited_by).toBe(member.id);
      expect(invitation.organization_id).toBe(organization.id);
    });

    test('should reject duplicate invitation for same email with pending invitation', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const inviteeEmail = 'duplicate@example.com';

      await inviteUserToOrganization(organization.id, owner.id, inviteeEmail, 'member');

      await expect(
        inviteUserToOrganization(organization.id, owner.id, inviteeEmail, 'member')
      ).rejects.toThrow('User already has a pending invitation');
    });

    test('should reject a pending invitation address written with another case or alias', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await inviteUserToOrganization(
        organization.id,
        owner.id,
        'Duplicate+Invite@Example.com',
        'member'
      );

      await expect(
        inviteUserToOrganization(organization.id, owner.id, 'duplicate@example.com', 'member')
      ).rejects.toThrow('User already has a pending invitation');
    });

    test('should reject invitation for user who is already a member', async () => {
      const owner = await insertTestUser();
      const existingMember = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, existingMember.id, 'member');

      await expect(
        inviteUserToOrganization(
          organization.id,
          owner.id,
          existingMember.google_user_email,
          'member'
        )
      ).rejects.toThrow('User is already a member of this organization');
    });

    test('should reject an invitation for a member whose address differs in case or alias', async () => {
      const owner = await insertTestUser();
      const existingMember = await insertTestUser({
        google_user_email: 'Member@Example.com',
        normalized_email: 'member@example.com',
      });
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, existingMember.id, 'member');

      await expect(
        inviteUserToOrganization(organization.id, owner.id, 'member+alias@example.com', 'member')
      ).rejects.toThrow('User is already a member of this organization');
    });

    test('should reject an alias of a member without a stored normalized email', async () => {
      const owner = await insertTestUser();
      const existingMember = await insertTestUser({
        google_user_email: 'legacy-member@example.com',
        normalized_email: null,
      });
      const organization = await createOrganization('Test Org', owner.id);

      await addUserToOrganization(organization.id, existingMember.id, 'member');

      await expect(
        inviteUserToOrganization(
          organization.id,
          owner.id,
          'legacy-member+alias@example.com',
          'member'
        )
      ).rejects.toThrow('User is already a member of this organization');
    });

    test('should allow inviting same email after previous invitation expired', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);
      const inviteeEmail = 'expired@example.com';

      const firstInvitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        inviteeEmail,
        'member'
      );

      await db
        .update(organization_invitations)
        .set({ expires_at: sql`NOW() - INTERVAL '1 day'` })
        .where(eq(organization_invitations.id, firstInvitation.id));

      const secondInvitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        inviteeEmail,
        'member'
      );

      expect(secondInvitation.email).toBe(inviteeEmail);
      expect(secondInvitation.id).not.toBe(firstInvitation.id);
    });

    test('requires direct SSO authentication for same-domain invitations', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'member@example.com' });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      expect(invitation.authentication_requirement).toBe('workos');
      expect(invitation.sso_source_organization_id).toBe(organization.id);

      for (const authentication of [
        {},
        { provider: 'google', ssoSourceOrganizationId: organization.id },
        { provider: 'workos' },
        { provider: 'workos', ssoSourceOrganizationId: owner.id },
      ]) {
        const result = await acceptOrganizationInvite(invitee.id, invitation.token, authentication);
        expect(result).toEqual({
          success: false,
          error: ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
        });
        expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
      }

      const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(true);
      expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(true);
    });

    test('invites and accepts an IDN same-domain address through the canonical policy', async () => {
      const rawDomain = `idn-${randomUUID()}-münchen.example`;
      const canonicalDomain = normalizeSsoDomain(rawDomain);
      if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: `member@${rawDomain}` });
      const organization = await createOrganization('IDN SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: canonicalDomain,
      });

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      expect(invitation.authentication_requirement).toBe('workos');
      expect(invitation.sso_source_organization_id).toBe(organization.id);

      const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(true);
      expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(true);
    });

    test('requires direct SSO authentication for an invitation on a second claimed domain', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({
        google_user_email: 'second-domain-member@second-multi.example.com',
      });
      const organization = await createOrganization('Multi Domain SSO Org', owner.id);
      await db.insert(organization_sso_domains).values([
        { organization_id: organization.id, domain: 'first-multi.example.com' },
        { organization_id: organization.id, domain: 'second-multi.example.com' },
      ]);

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      expect(invitation.authentication_requirement).toBe('workos');
      expect(invitation.sso_source_organization_id).toBe(organization.id);
    });

    test('a fresh direct SSO invitation restores a removed member', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'removed@example.com' });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      await db.insert(organization_membership_removals).values({
        organization_id: organization.id,
        kilo_user_id: invitee.id,
        removed_by: owner.id,
        previous_role: 'member',
        removed_at: new Date(Date.now() - 10000).toISOString(),
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'admin'
      );
      expect(
        await addSsoUserToOrganization(organization.id, invitee.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
      const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(true);
      const membership = await db.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, invitee.id)
        ),
      });
      expect(membership?.role).toBe('admin');
      const removal = await db.query.organization_membership_removals.findFirst({
        where: and(
          eq(organization_membership_removals.organization_id, organization.id),
          eq(organization_membership_removals.kilo_user_id, invitee.id)
        ),
      });
      expect(removal).toBeUndefined();
    });

    test('rejects ordinary invitations after SSO becomes required', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({
        google_user_email: 'legacy-policy-change@example.com',
      });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      try {
        await db.insert(external_side_effect_outbox).values({
          invitation_id: invitation.id,
          payload: {
            invitationId: invitation.id,
            to: invitee.google_user_email,
            organizationName: organization.name,
            inviterName: 'Owner',
            acceptInviteUrl: 'https://example.com/accept-invite',
          },
          status: 'delivered',
          attempts: 1,
          delivered_at: sql`NOW()`,
        });
        const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
          provider: 'workos',
          ssoSourceOrganizationId: organization.id,
        });
        expect(result).toEqual({ success: false, error: 'Invitation is no longer valid' });
        expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);

        const storedInvitation = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation.id),
        });
        expect(storedInvitation).toBeDefined();
        expect(storedInvitation?.accepted_at).toBeNull();
        expect(new Date(storedInvitation?.expires_at ?? '').getTime()).toBeLessThanOrEqual(
          Date.now()
        );
        const storedOutbox = await db.query.external_side_effect_outbox.findFirst({
          where: eq(external_side_effect_outbox.invitation_id, invitation.id),
        });
        expect(storedOutbox).toMatchObject({ status: 'delivered', last_error: null });

        const retry = await acceptOrganizationInvite(invitee.id, invitation.token, {
          provider: 'workos',
          ssoSourceOrganizationId: organization.id,
        });
        expect(retry).toEqual({ success: false, error: 'Invitation has expired' });

        const replacement = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        expect(replacement.id).not.toBe(invitation.id);
        expect(replacement.authentication_requirement).toBe('workos');
        expect(replacement.sso_source_organization_id).toBe(organization.id);
      } finally {
        await db
          .delete(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, invitation.id));
      }
    });

    test('rejects a direct SSO invitation after the SSO policy changes', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'policy@example.com' });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, organization.id));
      const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(false);
      expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
    });

    test('rejects a direct SSO invitation older than the removal', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'stale@example.com' });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      await db.insert(organization_membership_removals).values({
        organization_id: organization.id,
        kilo_user_id: invitee.id,
        removed_by: owner.id,
        previous_role: 'member',
        removed_at: new Date(Date.now() + 10000).toISOString(),
      });
      expect(
        await addSsoUserToOrganization(organization.id, invitee.id, {
          invitationToken: invitation.token,
        })
      ).toBe(false);
      const unauthenticated = await acceptOrganizationInvite(invitee.id, invitation.token);
      expect(unauthenticated).toEqual({ success: false, error: 'Invitation is no longer valid' });
      const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
        provider: 'workos',
        ssoSourceOrganizationId: organization.id,
      });
      expect(result.success).toBe(false);
      expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
    });

    test.each([
      { relation: 'older than', createdOffsetMs: -1000, status: 'pending', authentication: 'none' },
      {
        relation: 'equal to',
        createdOffsetMs: 0,
        status: 'sending',
        authentication: 'wrong source',
      },
    ] as const)(
      'expires and revokes a direct SSO invitation $relation the removal with $authentication authentication',
      async ({ createdOffsetMs, status, authentication }) => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({
          google_user_email: `stale-outbox-${createdOffsetMs}@example.com`,
        });
        const organization = await createOrganization('Direct SSO Org', owner.id);
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: 'example.com',
        });
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        expect(invitation.authentication_requirement).toBe('workos');

        const removedAt = new Date(Date.now() - 10000);
        await db
          .update(organization_invitations)
          .set({ created_at: new Date(removedAt.getTime() + createdOffsetMs).toISOString() })
          .where(eq(organization_invitations.id, invitation.id));
        const [removal] = await db
          .insert(organization_membership_removals)
          .values({
            organization_id: organization.id,
            kilo_user_id: invitee.id,
            removed_by: owner.id,
            previous_role: 'member',
            removed_at: removedAt.toISOString(),
          })
          .returning();
        const [outbox] = await db
          .insert(external_side_effect_outbox)
          .values({
            invitation_id: invitation.id,
            payload: {
              invitationId: invitation.id,
              to: invitee.google_user_email,
              organizationName: organization.name,
              inviterName: 'Owner',
              acceptInviteUrl: 'https://example.com/accept-invite',
            },
            status,
            attempts: 2,
            claimed_at: status === 'sending' ? sql`NOW()` : null,
            next_attempt_at: sql`NOW() + INTERVAL '1 hour'`,
            last_error: 'previous failure',
          })
          .returning();

        try {
          const result = await acceptOrganizationInvite(
            invitee.id,
            invitation.token,
            authentication === 'wrong source'
              ? { provider: 'workos', ssoSourceOrganizationId: 'another-organization' }
              : {}
          );
          expect(result).toEqual({ success: false, error: 'Invitation is no longer valid' });

          const storedInvitation = await db.query.organization_invitations.findFirst({
            where: eq(organization_invitations.id, invitation.id),
          });
          expect(storedInvitation).toBeDefined();
          expect(storedInvitation?.accepted_at).toBeNull();
          expect(new Date(storedInvitation?.expires_at ?? '').getTime()).toBeLessThanOrEqual(
            Date.now()
          );
          const storedOutbox = await db.query.external_side_effect_outbox.findFirst({
            where: eq(external_side_effect_outbox.id, outbox.id),
          });
          expect(storedOutbox).toMatchObject({
            status: 'failed',
            claimed_at: null,
            next_attempt_at: null,
            last_error: 'revoked',
          });
          const storedRemoval = await db.query.organization_membership_removals.findFirst({
            where: eq(organization_membership_removals.id, removal.id),
          });
          expect(storedRemoval).toEqual(removal);
          expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);

          const freshInvitation = await inviteUserToOrganization(
            organization.id,
            owner.id,
            invitee.google_user_email,
            'member'
          );
          expect(freshInvitation.id).not.toBe(invitation.id);
          expect(freshInvitation.authentication_requirement).toBe('workos');
        } finally {
          await db
            .delete(external_side_effect_outbox)
            .where(eq(external_side_effect_outbox.id, outbox.id));
        }
      }
    );

    test('rolls back invitation expiration when outbox revocation fails', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'rollback-outbox@example.com' });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      await db.insert(organization_membership_removals).values({
        organization_id: organization.id,
        kilo_user_id: invitee.id,
        removed_by: owner.id,
        previous_role: 'member',
        removed_at: sql`NOW() + INTERVAL '1 minute'`,
      });
      const [outbox] = await db
        .insert(external_side_effect_outbox)
        .values({
          invitation_id: invitation.id,
          payload: {
            invitationId: invitation.id,
            to: invitee.google_user_email,
            organizationName: organization.name,
            inviterName: 'Owner',
            acceptInviteUrl: 'https://example.com/accept-invite',
          },
        })
        .returning();
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await db.execute(sql`
          ALTER TABLE ${external_side_effect_outbox}
          ADD CONSTRAINT invite_revocation_test_failure CHECK (status <> 'failed') NOT VALID
        `);
        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result).toEqual({ success: false, error: 'An unexpected error occurred' });
        expect(errorSpy).toHaveBeenCalled();
        expect(
          await db.query.organization_invitations.findFirst({
            where: eq(organization_invitations.id, invitation.id),
          })
        ).toEqual(invitation);
        expect(
          await db.query.external_side_effect_outbox.findFirst({
            where: eq(external_side_effect_outbox.id, outbox.id),
          })
        ).toEqual(outbox);
        expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
      } finally {
        errorSpy.mockRestore();
        await db.execute(sql`
          ALTER TABLE ${external_side_effect_outbox}
          DROP CONSTRAINT IF EXISTS invite_revocation_test_failure
        `);
        await db
          .delete(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.id, outbox.id));
      }
    });

    test('preserves a newer direct SSO invitation and its outbox on authentication mismatch', async () => {
      const owner = await insertTestUser();
      const invitee = await insertTestUser({ google_user_email: 'fresh-outbox@example.com' });
      const organization = await createOrganization('Direct SSO Org', owner.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: 'example.com',
      });
      const [removal] = await db
        .insert(organization_membership_removals)
        .values({
          organization_id: organization.id,
          kilo_user_id: invitee.id,
          removed_by: owner.id,
          previous_role: 'member',
          removed_at: new Date(Date.now() - 10000).toISOString(),
        })
        .returning();
      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        invitee.google_user_email,
        'member'
      );
      expect(invitation.authentication_requirement).toBe('workos');
      const [outbox] = await db
        .insert(external_side_effect_outbox)
        .values({
          invitation_id: invitation.id,
          payload: {
            invitationId: invitation.id,
            to: invitee.google_user_email,
            organizationName: organization.name,
            inviterName: 'Owner',
            acceptInviteUrl: 'https://example.com/accept-invite',
          },
          status: 'sending',
          attempts: 2,
          claimed_at: sql`NOW()`,
          next_attempt_at: sql`NOW() + INTERVAL '1 hour'`,
          last_error: 'previous failure',
        })
        .returning();

      try {
        const result = await acceptOrganizationInvite(invitee.id, invitation.token, {
          provider: 'google',
          ssoSourceOrganizationId: organization.id,
        });
        expect(result).toEqual({
          success: false,
          error: ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
        });
        const storedInvitation = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation.id),
        });
        expect(storedInvitation).toEqual(invitation);
        const storedOutbox = await db.query.external_side_effect_outbox.findFirst({
          where: eq(external_side_effect_outbox.id, outbox.id),
        });
        expect(storedOutbox).toEqual(outbox);
        const storedRemoval = await db.query.organization_membership_removals.findFirst({
          where: eq(organization_membership_removals.id, removal.id),
        });
        expect(storedRemoval).toEqual(removal);
        expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
      } finally {
        await db
          .delete(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.id, outbox.id));
      }
    });

    test('rejects inviting someone who is not a parent organization member', async () => {
      const owner = await insertTestUser();
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      await expect(
        inviteUserToOrganization(child.id, owner.id, 'member@example.com', 'member')
      ).rejects.toThrow(CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER);
    });

    test('invites a parent organization member into a child organization', async () => {
      const owner = await insertTestUser();
      const parentMember = await insertTestUser({
        google_user_email: 'Parent.Member@example.com',
      });
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await addUserToOrganization(parent.id, parentMember.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const invitation = await inviteUserToOrganization(
        child.id,
        owner.id,
        'parent.member@example.com',
        'member'
      );

      expect(invitation.organization_id).toBe(child.id);
      expect(invitation.email).toBe('parent.member@example.com');
    });

    test('matches a parent member by normalized email when the invite uses an alias', async () => {
      const owner = await insertTestUser();
      const parentMember = await insertTestUser({
        google_user_email: 'user@gmail.com',
        normalized_email: 'user@gmail.com',
      });
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await addUserToOrganization(parent.id, parentMember.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const invitation = await inviteUserToOrganization(
        child.id,
        owner.id,
        'user+team@gmail.com',
        'member'
      );

      expect(invitation.email).toBe('user+team@gmail.com');
    });

    test('does not treat a pending parent invitation as parent membership', async () => {
      const owner = await insertTestUser();
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await inviteUserToOrganization(parent.id, owner.id, 'pending-parent@example.com', 'member');

      await expect(
        inviteUserToOrganization(child.id, owner.id, 'pending-parent@example.com', 'member')
      ).rejects.toThrow(CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER);
    });

    test('does not invite a parent organization service account', async () => {
      const owner = await insertTestUser();
      const bot = await insertTestUser({
        is_bot: true,
        google_user_email: 'child-invite-bot@example.com',
      });
      const parent = await createOrganization('Parent Org', owner.id);
      const child = await createOrganization('Child Org', owner.id);
      await addUserToOrganization(parent.id, bot.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      await expect(
        inviteUserToOrganization(child.id, owner.id, bot.google_user_email, 'member')
      ).rejects.toThrow(CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER);
    });
  });

  describe('Integration tests', () => {
    test('should handle multiple organizations per user', async () => {
      const user = await insertTestUser();
      const otherUser1 = await insertTestUser();
      const otherUser2 = await insertTestUser();

      await createOrganization('Own Organization', user.id);

      const otherOrg1 = await createOrganization('Other Org 1', otherUser1.id);
      const otherOrg2 = await createOrganization('Other Org 2', otherUser2.id);

      await addUserToOrganization(otherOrg1.id, user.id, 'owner');
      await addUserToOrganization(otherOrg2.id, user.id, 'member');

      const userOrgs = await getUserOrganizationsWithSeats(user.id);

      expect(userOrgs).toHaveLength(3);

      const roles = userOrgs.map(org => org.role).sort();
      expect(roles).toEqual(['member', 'owner', 'owner']);

      const orgNames = userOrgs.map(org => org.organizationName).sort();
      expect(orgNames).toEqual(['Other Org 1', 'Other Org 2', 'Own Organization']);
    });

    test('should handle invitation and membership workflow', async () => {
      const owner = await insertTestUser();
      const organization = await createOrganization('Test Org', owner.id);

      const invitation = await inviteUserToOrganization(
        organization.id,
        owner.id,
        'newuser@example.com',
        'member'
      );

      expect(invitation.organization_id).toBe(organization.id);
      expect(invitation.email).toBe('newuser@example.com');
      expect(invitation.role).toBe('member');

      const newUser = await insertTestUser({
        google_user_email: 'newuser@example.com',
      });

      await addUserToOrganization(organization.id, newUser.id, invitation.role);

      const newUserOrgs = await getUserOrganizationsWithSeats(newUser.id);
      expect(newUserOrgs).toHaveLength(1);
      expect(newUserOrgs[0].organizationId).toBe(organization.id);
      expect(newUserOrgs[0].role).toBe('member');
    });
    describe('getOrganizationMembers', () => {
      test('should return only active members when no pending invitations exist', async () => {
        const owner = await insertTestUser();
        const member1 = await insertTestUser();
        const member2 = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, member1.id, 'member');
        await addUserToOrganization(organization.id, member2.id, 'owner');

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(3); // owner + 2 members

        expect(result.every(member => member.status === 'active')).toBe(true);

        const roles = result.map(member => member.role).sort();
        expect(roles).toEqual(['member', 'owner', 'owner']);

        expect(result.every(member => member.status === 'active')).toBe(true);
        expect(
          result.every(member => member.status === 'active' && 'id' in member && member.id !== '')
        ).toBe(true);
        expect(
          result.every(
            member => member.status === 'active' && 'name' in member && member.name !== ''
          )
        ).toBe(true);
        expect(result.every(member => member.email !== '')).toBe(true);
        expect(result.every(member => member.inviteDate !== null)).toBe(true);
      });

      test('should return both active members and pending invitations', async () => {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, member.id, 'owner');

        await inviteUserToOrganization(organization.id, owner.id, 'pending1@example.com', 'member');
        await inviteUserToOrganization(organization.id, owner.id, 'pending2@example.com', 'owner');

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(4); // owner + member + 2 invitations

        const activeMembers = result.filter(member => member.status === 'active');
        const pendingInvitations = result.filter(member => member.status === 'invited');

        expect(activeMembers).toHaveLength(2); // owner + member
        expect(pendingInvitations).toHaveLength(2); // 2 invitations

        expect(
          activeMembers.every(
            member => member.status === 'active' && 'id' in member && member.id !== ''
          )
        ).toBe(true);
        expect(
          activeMembers.every(
            member => member.status === 'active' && 'name' in member && member.name !== ''
          )
        ).toBe(true);
        expect(activeMembers.every(member => member.email !== '')).toBe(true);

        expect(pendingInvitations.every(member => member.status === 'invited')).toBe(true);
        expect(pendingInvitations.every(member => member.email !== '')).toBe(true);
        expect(pendingInvitations.every(member => 'inviteToken' in member)).toBe(true);
        expect(pendingInvitations.every(member => 'inviteId' in member)).toBe(true);
        expect(pendingInvitations.every(member => 'inviteUrl' in member)).toBe(true);

        const allRoles = result.map(member => member.role).sort();
        expect(allRoles).toEqual(['member', 'owner', 'owner', 'owner']);
      });

      test('should not include expired invitations', async () => {
        const owner = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await inviteUserToOrganization(organization.id, owner.id, 'valid@example.com', 'member');

        await db.insert(organization_invitations).values({
          organization_id: organization.id,
          email: 'expired@example.com',
          role: 'member',
          invited_by: owner.id,
          token: 'expired-token',
          expires_at: sql`NOW() - INTERVAL '1 day'`, // Expired yesterday
        });

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(2);

        const emails = result.map(member => member.email);
        expect(emails).toContain('valid@example.com');
        expect(emails).not.toContain('expired@example.com');
      });

      test('should not include accepted invitations', async () => {
        const owner = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await inviteUserToOrganization(organization.id, owner.id, 'pending@example.com', 'member');

        await db.insert(organization_invitations).values({
          organization_id: organization.id,
          email: 'accepted@example.com',
          role: 'member',
          invited_by: owner.id,
          token: 'accepted-token',
          expires_at: sql`NOW() + INTERVAL '7 days'`,
          accepted_at: sql`NOW()`, // Already accepted
        });

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(2);

        const emails = result.map(member => member.email);
        expect(emails).toContain('pending@example.com');
        expect(emails).not.toContain('accepted@example.com');
      });

      test('should handle organization with mixed roles correctly', async () => {
        const owner = await insertTestUser();
        const admin = await insertTestUser();
        const member1 = await insertTestUser();
        const member2 = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, admin.id, 'owner');
        await addUserToOrganization(organization.id, member1.id, 'member');
        await addUserToOrganization(organization.id, member2.id, 'member');

        await inviteUserToOrganization(
          organization.id,
          owner.id,
          'pending-owner@example.com',
          'owner'
        );
        await inviteUserToOrganization(
          organization.id,
          owner.id,
          'pending-admin@example.com',
          'owner'
        );
        await inviteUserToOrganization(
          organization.id,
          owner.id,
          'pending-member@example.com',
          'member'
        );

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(7); // 4 active + 3 pending

        const roleCount = result.reduce(
          (acc, member) => {
            acc[member.role] = (acc[member.role] || 0) + 1;
            return acc;
          },
          {} as Record<string, number>
        );

        expect(roleCount.owner).toBe(4); // 2 active + 2 pending
        expect(roleCount.member).toBe(3); // 2 active + 1 pending

        const statusCount = result.reduce(
          (acc, member) => {
            acc[member.status] = (acc[member.status] || 0) + 1;
            return acc;
          },
          {} as Record<string, number>
        );

        expect(statusCount.active).toBe(4);
        expect(statusCount.invited).toBe(3);
      });

      test('should return members sorted consistently', async () => {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, member.id, 'member');
        await inviteUserToOrganization(organization.id, owner.id, 'invited@example.com', 'owner');

        const result1 = await getOrganizationMembers(organization.id);
        const result2 = await getOrganizationMembers(organization.id);

        expect(result1).toHaveLength(3);
        expect(result2).toHaveLength(3);

        expect(result1.map(m => ({ email: m.email, status: m.status }))).toEqual(
          result2.map(m => ({ email: m.email, status: m.status }))
        );

        const activeCount = result1.filter(m => m.status === 'active').length;
        const invitedCount = result1.filter(m => m.status === 'invited').length;

        expect(activeCount).toBe(2);
        expect(invitedCount).toBe(1);

        for (let i = 0; i < activeCount; i++) {
          expect(result1[i].status).toBe('active');
        }
        for (let i = activeCount; i < result1.length; i++) {
          expect(result1[i].status).toBe('invited');
        }
      });

      test('should handle non-existent organization gracefully', async () => {
        const nonExistentOrgId = '00000000-0000-0000-0000-000000000000'; // Valid UUID format

        const result = await getOrganizationMembers(nonExistentOrgId);

        expect(result).toEqual([]);
      });

      test('should include invite date for all members and invitations', async () => {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, member.id, 'member');
        await inviteUserToOrganization(organization.id, owner.id, 'invited@example.com', 'owner');

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(3);

        expect(result.every(member => member.inviteDate !== null)).toBe(true);
        expect(result.every(member => typeof member.inviteDate === 'string')).toBe(true);

        result.forEach(member => {
          expect(() => new Date(member.inviteDate!)).not.toThrow();
          expect(new Date(member.inviteDate!).getTime()).toBeGreaterThan(0);
        });
      });

      test('should handle large number of members and invitations', async () => {
        const owner = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const members = [];
        for (let i = 0; i < 5; i++) {
          const member = await insertTestUser();
          await addUserToOrganization(organization.id, member.id, i % 2 === 0 ? 'member' : 'owner');
          members.push(member);
        }

        for (let i = 0; i < 3; i++) {
          await inviteUserToOrganization(
            organization.id,
            owner.id,
            `invite${i}@example.com`,
            i === 0 ? 'owner' : i === 1 ? 'owner' : 'member'
          );
        }

        const result = await getOrganizationMembers(organization.id);

        expect(result).toHaveLength(9); // owner + 5 members + 3 invitations

        const activeMembers = result.filter(m => m.status === 'active');
        const pendingInvitations = result.filter(m => m.status === 'invited');

        expect(activeMembers).toHaveLength(6); // owner + 5 members
        expect(pendingInvitations).toHaveLength(3); // 3 invitations

        result.forEach(member => {
          expect(member.role).toBeDefined();
          expect(member.status).toBeDefined();
          expect(member.email).toBeDefined();
          expect(member.inviteDate).toBeDefined();

          if (member.status === 'active') {
            expect('id' in member && member.id !== '').toBe(true);
            expect('name' in member && member.name !== '').toBe(true);
          } else if (member.status === 'invited') {
            expect('inviteToken' in member).toBe(true);
            expect('inviteId' in member).toBe(true);
            expect('inviteUrl' in member).toBe(true);
          }
        });
      });
    });
    describe('acceptOrganizationInvite', () => {
      test('accepts an invitation written with a raw token before the digest cutover', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Legacy Invite Org', owner.id);
        const legacyToken = randomUUID();

        await db.insert(organization_invitations).values({
          organization_id: organization.id,
          email: invitee.google_user_email,
          role: 'member',
          invited_by: owner.id,
          token: legacyToken,
          expires_at: sql`NOW() + INTERVAL '7 days'`,
        });

        const result = await acceptOrganizationInvite(invitee.id, legacyToken);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.organizationId).toBe(organization.id);
          expect(result.role).toBe('member');
        }
      });

      test('accepts an invitation after its token rotates and drops the previous link', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const other = await insertTestUser();
        const organization = await createOrganization('Rotated Invite Org', owner.id);
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        // What `resendInvite` does atomically: a new raw token and its digest.
        const rotated = randomUUID();
        await db
          .update(organization_invitations)
          .set({ token: rotated, token_hash: hashOrganizationInviteToken(rotated) })
          .where(eq(organization_invitations.id, invitation.id));

        const stale = await acceptOrganizationInvite(other.id, invitation.token);
        expect(stale).toEqual({ success: false, error: 'Invitation not found' });

        const accepted = await acceptOrganizationInvite(invitee.id, rotated);
        expect(accepted.success).toBe(true);
      });

      test('should accept valid invitation and add user to organization', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.organizationId).toBe(organization.id);
          expect(result.role).toBe('member');
          expect(result.invitation.accepted_at).toBeDefined();
          expect(result.invitation.accepted_at).not.toBeNull();
        }

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs).toHaveLength(1);
        expect(userOrgs[0].organizationId).toBe(organization.id);
        expect(userOrgs[0].role).toBe('member');

        const storedInvitation = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation.id),
        });
        expect(storedInvitation?.accepted_at).toBeDefined();
        expect(storedInvitation?.accepted_at).not.toBeNull();
      });

      test('disables the personal account when the account was created after the invite', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        // Simulate a brand-new account created to accept an already-pending invite.
        await db
          .update(organization_invitations)
          .set({ created_at: sql`NOW() - INTERVAL '1 hour'` })
          .where(eq(organization_invitations.id, invitation.id));

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const updatedInvitee = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, invitee.id),
        });
        expect(updatedInvitee?.personal_account_disabled).toBe(true);
      });

      test('leaves the personal account untouched when the account predates the invite', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        // The invitation is created after the invitee's account, matching an
        // existing user who is later invited to an organization.
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const updatedInvitee = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, invitee.id),
        });
        expect(updatedInvitee?.personal_account_disabled).toBe(false);
      });

      test('skips the customer-source survey when a user joins via invitation', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({ customer_source: null });
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const updatedInvitee = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, invitee.id),
        });
        expect(updatedInvitee?.customer_source).toBe('');
      });

      test('does not overwrite an existing customer-source answer when accepting an invite', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({ customer_source: 'GitHub' });
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const updatedInvitee = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, invitee.id),
        });
        expect(updatedInvitee?.customer_source).toBe('GitHub');
      });

      test('rejects accepting a child invitation when the user is not a parent member', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({
          google_user_email: 'legacy-sso-invite@example.com',
        });
        const parent = await createOrganization('Parent Org', owner.id);
        const child = await createOrganization('Child Org', owner.id);
        const token = 'legacy-child-invitation';
        await db.insert(organization_invitations).values({
          organization_id: child.id,
          email: invitee.google_user_email,
          role: 'member',
          invited_by: owner.id,
          token,
          expires_at: sql`NOW() + INTERVAL '1 day'`,
        });
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));

        const result = await acceptOrganizationInvite(invitee.id, token);

        expect(result).toEqual({
          success: false,
          error: CHILD_ORGANIZATION_ACCEPT_REQUIRES_PARENT_MEMBER,
        });

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs).toHaveLength(0);
      });

      test('accepts a child invitation for a current parent member', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({ google_user_email: 'child-join@example.com' });
        const parent = await createOrganization('Parent Org', owner.id);
        const child = await createOrganization('Child Org', owner.id);
        await addUserToOrganization(parent.id, invitee.id, 'member');
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));

        const invitation = await inviteUserToOrganization(
          child.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result.success).toBe(true);
        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs.map(org => org.organizationId).sort()).toEqual(
          [parent.id, child.id].sort()
        );
      });

      test('rejects a child invitation after the invitee leaves the parent', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({ google_user_email: 'left-parent@example.com' });
        const parent = await createOrganization('Parent Org', owner.id);
        const child = await createOrganization('Child Org', owner.id);
        await addUserToOrganization(parent.id, invitee.id, 'member');
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));
        const invitation = await inviteUserToOrganization(
          child.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, parent.id),
              eq(organization_memberships.kilo_user_id, invitee.id)
            )
          );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result).toEqual({
          success: false,
          error: CHILD_ORGANIZATION_ACCEPT_REQUIRES_PARENT_MEMBER,
        });
      });

      test('rejects a child invitation after the parent organization is deleted', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({ google_user_email: 'deleted-parent@example.com' });
        const parent = await createOrganization('Parent Org', owner.id);
        const child = await createOrganization('Child Org', owner.id);
        await addUserToOrganization(parent.id, invitee.id, 'member');
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));
        const invitation = await inviteUserToOrganization(
          child.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        await markOrganizationAsDeleted(parent.id);

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result).toEqual({
          success: false,
          error: CHILD_ORGANIZATION_ACCEPT_REQUIRES_PARENT_MEMBER,
        });
      });

      test('should accept invitation with owner role', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'owner'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.role).toBe('owner');
        }

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs[0].role).toBe('owner');
      });

      test('should accept invitation with owner role', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'owner'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.role).toBe('owner');
        }

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs[0].role).toBe('owner');
      });

      test('should return error for non-existent invitation token', async () => {
        const user = await insertTestUser();
        const nonExistentToken = 'non-existent-token';

        const result = await acceptOrganizationInvite(user.id, nonExistentToken);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toBe('Invitation not found');
        }
      });

      test('should return error for expired invitation', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const expiredToken = 'expired-token-uuid';
        await db.insert(organization_invitations).values({
          organization_id: organization.id,
          email: invitee.google_user_email,
          role: 'member',
          invited_by: owner.id,
          token: expiredToken,
          expires_at: sql`NOW() - INTERVAL '1 day'`, // Expired yesterday
        });

        const result = await acceptOrganizationInvite(invitee.id, expiredToken);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toBe('Invitation has expired');
        }
      });

      test('should return error for already accepted invitation', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const firstResult = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(firstResult.success).toBe(true);

        const secondResult = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(secondResult.success).toBe(false);
        if (!secondResult.success) {
          expect(secondResult.error).toBe('Invitation has already been accepted');
        }
      });

      test('should reject invitation when accepting user email does not match invite email', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const differentUser = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(differentUser.id, invitation.token);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toBe('Invitation is for a different email address');
        }

        const storedInvitation = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation.id),
        });
        expect(storedInvitation?.accepted_at).toBeNull();

        const unexpectedMembership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, differentUser.id)
          ),
        });
        expect(unexpectedMembership).toBeUndefined();
      });

      test('should accept invitation when normalized user email matches invite email', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser({
          google_user_email: 'johndoe@gmail.com',
          normalized_email: 'johndoe@gmail.com',
        });
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          'John.Doe+team@googlemail.com',
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result.success).toBe(true);
        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs).toHaveLength(1);
        expect(userOrgs[0].organizationId).toBe(organization.id);
      });

      test('should reject invitation for existing members', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, invitee.id, 'owner');

        await expect(
          inviteUserToOrganization(organization.id, owner.id, invitee.google_user_email, 'member')
        ).rejects.toThrow('User is already a member of this organization');

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs).toHaveLength(1);
        expect(userOrgs[0].role).toBe('owner');
      });

      test('should preserve invited_by information when accepting invitation', async () => {
        const owner = await insertTestUser();
        const admin = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, admin.id, 'owner');

        const invitation = await inviteUserToOrganization(
          organization.id,
          admin.id,
          invitee.google_user_email,
          'member'
        );

        await acceptOrganizationInvite(invitee.id, invitation.token);

        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, invitee.id)
          ),
        });

        expect(membership?.invited_by).toBe(admin.id);
      });

      test('should advance the group-policy revision for the accepted membership', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const before = await getOrganizationGroupPolicyContext({
          organizationId: organization.id,
          subject: { type: 'defaultAccess' },
        });
        expect(before.policyRevision).toBe(0);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const after = await getOrganizationGroupPolicyContext({
          organizationId: organization.id,
          subject: { type: 'member', kiloUserId: invitee.id },
        });
        expect(after.policyRevision).toBe(1);
      });

      test('should increment an existing group-policy revision for the accepted membership', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const seededRevision = await db.transaction(tx =>
          bumpOrganizationGroupPolicyRevision(tx, organization.id, owner.id)
        );
        expect(seededRevision).toBe(1);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const after = await getOrganizationGroupPolicyContext({
          organizationId: organization.id,
          subject: { type: 'member', kiloUserId: invitee.id },
        });
        expect(after.policyRevision).toBe(2);
      });

      test('should not advance the group-policy revision when the invitee is already a member', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );
        // Membership arrives after the invitation, so acceptance takes the
        // already-a-member branch and inserts no row.
        await addUserToOrganization(organization.id, invitee.id, 'member');

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        // The already-a-member branch inserts nothing: the membership keeps the
        // row addUserToOrganization created (no invited_by from the invite).
        const memberships = await db
          .select({
            invitedBy: organization_memberships.invited_by,
            role: organization_memberships.role,
          })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, organization.id),
              eq(organization_memberships.kilo_user_id, invitee.id)
            )
          );
        expect(memberships).toEqual([{ invitedBy: null, role: 'member' }]);

        const after = await getOrganizationGroupPolicyContext({
          organizationId: organization.id,
          subject: { type: 'member', kiloUserId: invitee.id },
        });
        expect(after.policyRevision).toBe(1);
      });
      test('does not deadlock concurrent invite acceptance and settings mutation', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Concurrent organization update', owner.id);
        // Create the policy settings row first: its insert holds a key-share lock
        // on the organization row, which would hide the ordering under test.
        await db.transaction(tx =>
          bumpOrganizationGroupPolicyRevision(tx, organization.id, owner.id)
        );
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const { promise: settingsLockHeld, resolve: signalSettingsLockHeld } =
          Promise.withResolvers<number>();
        const { promise: settingsMayProceed, resolve: allowSettingsMutation } =
          Promise.withResolvers<void>();

        const settingsMutation = db.transaction(async tx => {
          await bumpOrganizationGroupPolicyRevision(tx, organization.id, owner.id);
          const backend = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const pid = backend.rows[0]?.pid;
          if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          signalSettingsLockHeld(pid);
          await settingsMayProceed;
          return await mutateOrganizationSettings(organization.id, current => current.settings, tx);
        });

        const holderPid = await settingsLockHeld;
        const acceptance = acceptOrganizationInvite(invitee.id, invitation.token);
        let acceptanceBlocked = false;
        try {
          for (let attempt = 0; attempt < 2000 && !acceptanceBlocked; attempt += 1) {
            const waiting = await db.execute(sql`
              SELECT 1
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND ${holderPid} = ANY(pg_blocking_pids(pid))
            `);
            acceptanceBlocked = waiting.rows.length > 0;
          }
          expect(acceptanceBlocked).toBe(true);
        } finally {
          allowSettingsMutation();
        }

        const [settingsResult, acceptanceResult] = await Promise.all([
          settingsMutation,
          acceptance,
        ]);
        expect(settingsResult).toEqual(organization.settings);
        expect(acceptanceResult.success).toBe(true);
      }, 20000);

      test('waits for a concurrent member removal instead of deadlocking', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Concurrent removal', owner.id);
        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const { promise: removalLockHeld, resolve: signalRemovalLockHeld } =
          Promise.withResolvers<number>();
        const { promise: removalMayProceed, resolve: allowRemoval } = Promise.withResolvers<void>();

        // Member removal holds the membership-mutation lock while it deletes the
        // member's pending invitations.
        const removal = db.transaction(async tx => {
          await lockOrganizationMembershipMutation(tx, organization.id, invitee.id);
          const backend = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const pid = backend.rows[0]?.pid;
          if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          signalRemovalLockHeld(pid);
          await removalMayProceed;
          await tx
            .delete(organization_invitations)
            .where(eq(organization_invitations.id, invitation.id));
        });

        const holderPid = await removalLockHeld;
        const acceptance = acceptOrganizationInvite(invitee.id, invitation.token);
        let acceptanceBlocked = false;
        try {
          for (let attempt = 0; attempt < 2000 && !acceptanceBlocked; attempt += 1) {
            const waiting = await db.execute(sql`
              SELECT 1
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND ${holderPid} = ANY(pg_blocking_pids(pid))
            `);
            acceptanceBlocked = waiting.rows.length > 0;
          }
          expect(acceptanceBlocked).toBe(true);
        } finally {
          allowRemoval();
        }

        await expect(removal).resolves.toBeUndefined();
        await expect(acceptance).resolves.toEqual({
          success: false,
          error: 'Invitation not found',
        });
        expect(await isOrganizationMember(db, organization.id, invitee.id)).toBe(false);
      }, 20000);

      test('should update invitation timestamps correctly', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const beforeAccept = new Date();
        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        const afterAccept = new Date();

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.invitation.accepted_at).not.toBeNull();
          const acceptedAt = new Date(result.invitation.accepted_at!);
          expect(acceptedAt.getTime()).toBeGreaterThanOrEqual(beforeAccept.getTime() - 1000); // 1 second buffer
          expect(acceptedAt.getTime()).toBeLessThanOrEqual(afterAccept.getTime() + 1000); // 1 second buffer

          const updatedAt = new Date(result.invitation.updated_at);
          expect(updatedAt.getTime()).toBeGreaterThanOrEqual(beforeAccept.getTime() - 1000);
          expect(updatedAt.getTime()).toBeLessThanOrEqual(afterAccept.getTime() + 1000);
        }
      });

      test('should work with valid UUID token format', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        expect(uuidRegex.test(invitation.token)).toBe(true);

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.organizationId).toBe(organization.id);
        }
      });

      test('should maintain data consistency during acceptance process', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.organizationId).toBe(organization.id);
          expect(result.role).toBe('member');
        }

        const storedInvitation = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation.id),
        });
        expect(storedInvitation?.accepted_at).not.toBeNull();

        const membership = await db.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, invitee.id)
          ),
        });
        expect(membership).toBeTruthy();
        expect(membership?.role).toBe('member');
      });

      test('should not affect other invitations when accepting one', async () => {
        const owner = await insertTestUser();
        const invitee1 = await insertTestUser();
        const invitee2 = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation1 = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee1.google_user_email,
          'member'
        );

        const invitation2 = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee2.google_user_email,
          'owner'
        );

        await acceptOrganizationInvite(invitee1.id, invitation1.token);

        const storedInvitation1 = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation1.id),
        });
        expect(storedInvitation1?.accepted_at).not.toBeNull();

        const storedInvitation2 = await db.query.organization_invitations.findFirst({
          where: eq(organization_invitations.id, invitation2.id),
        });
        expect(storedInvitation2?.accepted_at).toBeNull();

        const result2 = await acceptOrganizationInvite(invitee2.id, invitation2.token);
        expect(result2.success).toBe(true);
        if (result2.success) {
          expect(result2.role).toBe('owner');
        }
      });

      test('should work in complete invitation workflow', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        let members = await getOrganizationMembers(organization.id);
        const pendingInvitations = members.filter(m => m.status === 'invited');
        expect(pendingInvitations).toHaveLength(1);
        expect(pendingInvitations[0].email).toBe(invitee.google_user_email);

        await acceptOrganizationInvite(invitee.id, invitation.token);

        members = await getOrganizationMembers(organization.id);
        const activeMembers = members.filter(m => m.status === 'active');
        const stillPendingInvitations = members.filter(m => m.status === 'invited');

        expect(activeMembers).toHaveLength(2); // owner + new member
        expect(stillPendingInvitations).toHaveLength(0); // no more pending invitations

        const newMember = activeMembers.find(m => m.email === invitee.google_user_email);
        expect(newMember).toBeDefined();
        expect(newMember?.role).toBe('member');
        expect(newMember?.id).toBe(invitee.id);

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs).toHaveLength(1);
        expect(userOrgs[0].organizationId).toBe(organization.id);
        expect(userOrgs[0].role).toBe('member');
      });

      test('should not set usage limits for member role when accepting invitation (default require_seats: true)', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeUndefined(); // No limit should be set for require_seats orgs
      });

      test('should not set usage limits for owner role when accepting invitation (default require_seats: true)', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'owner'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeUndefined(); // No limit should be set for require_seats orgs
      });

      test('should not set usage limits for owner role when accepting invitation', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'owner'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeUndefined(); // No limit should be set for owners
      });

      test('should reject creating invitation when user is already a member', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await addUserToOrganization(organization.id, invitee.id, 'owner');

        await expect(
          inviteUserToOrganization(organization.id, owner.id, invitee.google_user_email, 'member')
        ).rejects.toThrow('User is already a member of this organization');

        const userOrgs = await getUserOrganizationsWithSeats(invitee.id);
        expect(userOrgs).toHaveLength(1);
        expect(userOrgs[0].role).toBe('owner');

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeUndefined(); // No limit should be set for owners
      });

      test('should not set usage limits for member role when accepting invitation in require_seats organization', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeUndefined(); // No limit should be set for require_seats orgs
      });

      test('should not set usage limits for owner role when accepting invitation in require_seats organization', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'owner'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeUndefined(); // No limit should be set for require_seats orgs
      });

      test.skip('should set usage limits for member role when accepting invitation in non-require_seats organization', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();

        const organization = await db.transaction(async tx => {
          const [org] = await tx
            .insert(organizations)
            .values({ name: 'Test Org', require_seats: false })
            .returning();

          await tx.insert(organization_memberships).values({
            organization_id: org.id,
            kilo_user_id: owner.id,
            role: 'owner',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });

          return org;
        });

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeTruthy();
        expect(fromMicrodollars(userLimit!.microdollar_limit)).toBe(DEFAULT_MEMBER_DAILY_LIMIT_USD);
      });

      test.skip('should set usage limits for owner role when accepting invitation in non-require_seats organization', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();

        const organization = await db.transaction(async tx => {
          const [org] = await tx
            .insert(organizations)
            .values({ name: 'Test Org', require_seats: false })
            .returning();

          await tx.insert(organization_memberships).values({
            organization_id: org.id,
            kilo_user_id: owner.id,
            role: 'owner',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });

          return org;
        });

        const invitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'owner'
        );

        const result = await acceptOrganizationInvite(invitee.id, invitation.token);
        expect(result.success).toBe(true);

        const userLimit = await db.query.organization_user_limits.findFirst({
          where: and(
            eq(organization_user_limits.organization_id, organization.id),
            eq(organization_user_limits.kilo_user_id, invitee.id),
            eq(organization_user_limits.limit_type, 'daily')
          ),
        });

        expect(userLimit).toBeTruthy();
        expect(fromMicrodollars(userLimit!.microdollar_limit)).toBe(DEFAULT_MEMBER_DAILY_LIMIT_USD);
      });
    });

    describe('mutateOrganizationSettings', () => {
      test('rejects an invalid settings object and leaves the stored settings unchanged', async () => {
        const owner = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        await expect(
          mutateOrganizationSettings(organization.id, () => ({
            // @ts-expect-error testing runtime validation with an unsupported data_collection value
            data_collection: 'maybe',
          }))
        ).rejects.toThrow();

        const [stored] = await db
          .select({ settings: organizations.settings })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(stored?.settings).toEqual(organization.settings);
      });

      test('enabling code indexing merges against the committed settings row', async () => {
        // The managed-indexing enablement script writes code_indexing_enabled
        // through mutateOrganizationSettings after loading its organization
        // list. Replica of the script's mutation: a concurrent writer holds the
        // organization row, commits an unrelated settings field, and only then
        // lets the enablement write proceed. With the old unlocked whole-object
        // UPDATE this interleaving reverted the concurrent field.
        const owner = await insertTestUser();
        const organization = await createOrganization('Managed indexing org', owner.id);

        // Start from a row without the flag, as the script's select expects.
        const settingsWithoutIndexing: OrganizationSettings = {
          ...organization.settings,
          code_indexing_enabled: false,
        };
        await db
          .update(organizations)
          .set({ settings: settingsWithoutIndexing })
          .where(eq(organizations.id, organization.id));

        const { promise: writerLockHeld, resolve: signalWriterLockHeld } =
          Promise.withResolvers<number>();
        const { promise: enablementMayProceed, resolve: allowEnablement } =
          Promise.withResolvers<void>();
        const otherWriter = db.transaction(async tx => {
          const [current] = await tx
            .select({ settings: organizations.settings })
            .from(organizations)
            .where(eq(organizations.id, organization.id))
            .for('update');
          const backend = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const pid = backend.rows[0]?.pid;
          if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          signalWriterLockHeld(pid);
          await tx
            .update(organizations)
            .set({
              settings: {
                ...current!.settings,
                enkrypt: {
                  input_guardrail: { enabled: true, group_id: 'guardrail-group' },
                },
              },
            })
            .where(eq(organizations.id, organization.id));
          await enablementMayProceed;
        });

        const holderPid = await writerLockHeld;
        const enableIndexing = mutateOrganizationSettings(organization.id, current => {
          if (current.settings.code_indexing_enabled === true) {
            return current.settings;
          }
          return { ...current.settings, code_indexing_enabled: true };
        });
        // The enablement write must be waiting on the row the other writer
        // holds before that writer releases it.
        let enablementBlocked = false;
        try {
          await waitForRowLockWaiter(async () => {
            const waiting = await db.execute(sql`
              SELECT 1
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND ${holderPid} = ANY(pg_blocking_pids(pid))
            `);
            enablementBlocked = waiting.rows.length > 0;
            return enablementBlocked;
          });
        } finally {
          // Unblock either way so a failure does not hang the worker.
          allowEnablement();
          await Promise.all([enableIndexing, otherWriter]);
        }
        expect(enablementBlocked).toBe(true);

        const [stored] = await db
          .select({ settings: organizations.settings })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(stored?.settings.code_indexing_enabled).toBe(true);
        expect(stored?.settings.enkrypt?.input_guardrail).toEqual({
          enabled: true,
          group_id: 'guardrail-group',
        });
      }, 20000);

      test('persists only the keys the settings schema declares', async () => {
        const owner = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const updated = await mutateOrganizationSettings(organization.id, () => ({
          data_collection: 'deny',
          // The callback return union suppresses excess-property checking; the
          // runtime parse still drops undeclared keys.
          unknown_setting: true,
        }));

        expect(updated).toEqual({ data_collection: 'deny' });

        const [stored] = await db
          .select({ settings: organizations.settings })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(stored?.settings).toEqual({ data_collection: 'deny' });
      });
    });
  });
});
