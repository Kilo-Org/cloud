import { describe, test, expect, afterEach } from '@jest/globals';
import { after } from 'next/server';
import { sendBalanceAlertEmail } from '@kilocode/web-shared/lib/email';
import { dispatchLowBalancePush } from '@kilocode/web-shared/lib/notifications-worker-client';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  organizations,
  organization_memberships,
  organization_sso_domains,
  organization_user_limits,
  organization_seats_purchases,
  organization_user_usage,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { and, eq, sql } from 'drizzle-orm';
import {
  findOrganizationMemberBalanceRow,
  findOrganizationMemberRole,
} from '@kilocode/worker-utils/account-access';
import {
  createOrganization,
  addUserToOrganization,
  getOrganizationMembers,
  markOrganizationAsDeleted,
} from './organizations';
import {
  getBalanceForOrganizationUser,
  getProfileBalance,
  ingestOrganizationTokenUsage,
  mutateOrganizationUsage,
  scheduleOrganizationLowBalanceAlert,
  updateOrganizationUserLimit,
  insertOrganizationUserLimitIfAbsent,
} from './organization-usage';
import { createOrganizationUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendBalanceAlertEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@kilocode/web-shared/lib/notifications-worker-client', () => ({
  dispatchLowBalancePush: jest.fn().mockResolvedValue(undefined),
  dispatchSecurityFindingPush: jest.fn().mockResolvedValue(undefined),
}));

// Mock next/server's after function which requires request context.
// Track async after bodies on the mock so tests can drain email+push work.
jest.mock('next/server', () => {
  const pending: Promise<unknown>[] = [];
  const afterMock = jest.fn((fn: () => void | Promise<void>) => {
    const result = fn();
    if (result != null && typeof (result as Promise<unknown>).then === 'function') {
      pending.push(Promise.resolve(result));
    }
  });
  return {
    ...jest.requireActual('next/server'),
    after: Object.assign(afterMock, { pending }),
  };
});

async function drainAfterCallbacks(): Promise<void> {
  const mock = after as typeof after & { pending: Promise<unknown>[] };
  const batch = mock.pending.splice(0);
  await Promise.all(batch);
}

describe('Organization Usage Functions', () => {
  afterEach(async () => {
    jest.clearAllMocks();
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  describe('ensureUserHasAvailableUsage (legacy getUsdBalanceForOrganization behavior)', () => {
    test('should return balance for organization member', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 50000, {
        model_deny_list: ['fizz', 'buzz'],
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id);

      expect(result.balance).toBe(0.05); // 50000 microdollars = 0.05 USD
      expect(result.settings?.model_deny_list).toEqual(['fizz', 'buzz']);
    });

    test('should return balance for regular member', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createTestOrganization('Test Org', owner.id, 25000);

      await addUserToOrganization(organization.id, member.id, 'member');

      const result = await getBalanceForOrganizationUser(organization.id, member.id);

      expect(result.balance).toBe(0.025); // 25000 microdollars = 0.025 USD
    });

    test('should return 0 balance for non-member', async () => {
      const owner = await insertTestUser();
      const nonMember = await insertTestUser();
      const organization = await createTestOrganization('Test Org', owner.id, 100000);

      const result = await getBalanceForOrganizationUser(organization.id, nonMember.id);

      expect(result.balance).toBe(0);
    });

    test('resolves a role and a balance row only for an organization that is still live', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 100000);

      await expect(findOrganizationMemberRole(db, organization.id, user.id)).resolves.toBe('owner');
      await expect(
        findOrganizationMemberBalanceRow(db, organization.id, user.id)
      ).resolves.not.toBeNull();

      await markOrganizationAsDeleted(organization.id);

      await expect(findOrganizationMemberRole(db, organization.id, user.id)).resolves.toBeNull();
      await expect(
        findOrganizationMemberBalanceRow(db, organization.id, user.id)
      ).resolves.toBeNull();
    });

    test('returns no balance for an organization that is no longer live', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 100000);

      await expect(getBalanceForOrganizationUser(organization.id, user.id)).resolves.toMatchObject({
        balance: 0.1,
      });

      await markOrganizationAsDeleted(organization.id);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);

      expect(result.balance).toBe(0);
      expect(result.settings).toEqual({});
    });

    test('should return 0 balance for billing_manager role', async () => {
      const owner = await insertTestUser();
      const billingManager = await insertTestUser();
      const organization = await createTestOrganization('Test Org', owner.id, 100000);

      await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');

      const result = await getBalanceForOrganizationUser(organization.id, billingManager.id);

      expect(result.balance).toBe(0);
      expect(result.settings).toEqual({});
    });

    test('should return 0 balance for non-existent organization', async () => {
      const user = await insertTestUser();
      const nonExistentOrgId = '00000000-0000-0000-0000-000000000000';

      const result = await getBalanceForOrganizationUser(nonExistentOrgId, user.id);

      expect(result.balance).toBe(0);
    });

    test('should return 0 balance when organization has zero balance', async () => {
      const user = await insertTestUser();
      const organization = await createOrganization('Test Org', user.id);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);

      expect(result.balance).toBe(0);
    });

    test('should return correct balance when organization has negative balance', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, -15000);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);

      expect(result.balance).toBe(-0.015); // -15000 microdollars = -0.015 USD
    });

    test('should handle multiple organizations correctly', async () => {
      const user = await insertTestUser();
      const org1 = await createTestOrganization('Org 1', user.id, 10000);
      const org2 = await createTestOrganization('Org 2', user.id, 20000);

      const result1 = await getBalanceForOrganizationUser(org1.id, user.id);
      const result2 = await getBalanceForOrganizationUser(org2.id, user.id);

      expect(result1.balance).toBe(0.01); // 10000 microdollars = 0.01 USD
      expect(result2.balance).toBe(0.02); // 20000 microdollars = 0.02 USD
    });
  });

  describe('credit expiry cut-off', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    // Due half an hour before the cut-off's starting point, so the outcome depends only on
    // the jitter the caller injects.
    const expiry = new Date(now.getTime() - 30 * 60 * 1000);

    async function createOrganizationWithDueCredit() {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Expiry Cut-off Org', owner.id, 1_000_000);
      await db
        .update(organizations)
        .set({ next_credit_expiration_at: expiry.toISOString() })
        .where(eq(organizations.id, organization.id));
      await db.insert(credit_transactions).values({
        kilo_user_id: owner.id,
        organization_id: organization.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        expiry_date: expiry.toISOString(),
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Expiring org credits',
      });
      return { owner, organization };
    }

    async function readExpirationState(organizationId: string) {
      const [row] = await db
        .select({
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_balance: organizations.microdollars_balance,
          next_credit_expiration_at: organizations.next_credit_expiration_at,
        })
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      const expired = await db
        .select({ amount_microdollars: credit_transactions.amount_microdollars })
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, organizationId),
            eq(credit_transactions.credit_category, 'credits_expired')
          )
        );
      return {
        ...row,
        next_credit_expiration_at: row.next_credit_expiration_at
          ? new Date(row.next_credit_expiration_at).toISOString()
          : null,
        expired,
      };
    }

    test('processes a credit that expired before the cut-off and reports the reduced balance', async () => {
      const { owner, organization } = await createOrganizationWithDueCredit();

      const result = await getBalanceForOrganizationUser(organization.id, owner.id, { now });
      await drainAfterCallbacks();

      expect(result.balance).toBe(0);
      expect(await readExpirationState(organization.id)).toEqual({
        total_microdollars_acquired: 0,
        microdollars_balance: 0,
        next_credit_expiration_at: null,
        expired: [{ amount_microdollars: -1_000_000 }],
      });
    });

    test('keeps a credit that expires after the cut-off and reports the unchanged balance', async () => {
      const { owner, organization } = await createOrganizationWithDueCredit();

      const result = await getBalanceForOrganizationUser(organization.id, owner.id, {
        now,
        expiryJitterHours: 1,
      });
      await drainAfterCallbacks();

      expect(result.balance).toBe(1);
      expect(await readExpirationState(organization.id)).toEqual({
        total_microdollars_acquired: 1_000_000,
        microdollars_balance: 1_000_000,
        next_credit_expiration_at: expiry.toISOString(),
        expired: [],
      });
    });
  });

  describe('ingestOrganizationTokenUsage', () => {
    test('should deduct cost from organization balance for member', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 50000);

      const usage = await createOrganizationUsage(5000, user.id, organization.id);
      await ingestOrganizationTokenUsage(usage);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);
      expect(result.balance).toBe(0.045); // 45000 microdollars = 0.045 USD (50000 - 5000)
    });

    test('should handle zero cost usage', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 40000);

      const usage = await createOrganizationUsage(0, user.id, organization.id);
      await ingestOrganizationTokenUsage(usage);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);
      expect(result.balance).toBe(0.04); // 40000 microdollars = 0.04 USD (unchanged)
    });

    test('separates low-balance mutation from exactly-once post-commit scheduling', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Balance Alert Org', user.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: ['billing@example.com'],
      });
      const usage = await createOrganizationUsage(20_000, user.id, organization.id);

      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      expect(result).toEqual({
        crossedMinimumBalance: true,
        recipients: ['billing@example.com'],
        minimumBalanceMicrodollars: 40_000,
      });
      expect(jest.mocked(after)).not.toHaveBeenCalled();
      expect(jest.mocked(sendBalanceAlertEmail)).not.toHaveBeenCalled();

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(after)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledWith({
        organizationId: organization.id,
        minimum_balance: 0.04,
        to: ['billing@example.com'],
      });
    });

    test('dispatches low-balance push for configured email matching an org member', async () => {
      const user = await insertTestUser({ google_user_email: 'member-push@example.com' });
      const organization = await createTestOrganization('Push Alert Org', user.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: [user.google_user_email],
      });
      const usage = await createOrganizationUsage(20_000, user.id, organization.id);
      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(dispatchLowBalancePush)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(dispatchLowBalancePush)).toHaveBeenCalledWith({
        recipientUserIds: [user.id],
        organizationId: organization.id,
        organizationName: 'Push Alert Org',
        minimumBalanceUsd: 0.04,
      });
      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledTimes(1);
    });

    test('does not dispatch low-balance push for unmatched alert email', async () => {
      const user = await insertTestUser({ google_user_email: 'owner-unmatched@example.com' });
      const organization = await createTestOrganization('Unmatched Email Org', user.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: ['nobody-on-kilo@example.com'],
      });
      const usage = await createOrganizationUsage(20_000, user.id, organization.id);
      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(dispatchLowBalancePush)).not.toHaveBeenCalled();
    });

    test('does not dispatch low-balance push when matching user is not an org member', async () => {
      const owner = await insertTestUser({ google_user_email: 'owner-nonmember@example.com' });
      const nonMember = await insertTestUser({
        google_user_email: 'non-member-alert@example.com',
      });
      const organization = await createTestOrganization('Nonmember Push Org', owner.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: [nonMember.google_user_email],
      });
      const usage = await createOrganizationUsage(20_000, owner.id, organization.id);
      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(dispatchLowBalancePush)).not.toHaveBeenCalled();
    });

    test('skips low-balance push when org row is missing but still sends email', async () => {
      const user = await insertTestUser({ google_user_email: 'missing-org-push@example.com' });
      const organization = await createTestOrganization('Soon Deleted Org', user.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: [user.google_user_email],
      });
      const result = {
        crossedMinimumBalance: true as const,
        recipients: [user.google_user_email],
        minimumBalanceMicrodollars: 40_000,
      };
      await db.delete(organizations).where(eq(organizations.id, organization.id));

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledWith({
        organizationId: organization.id,
        minimum_balance: 0.04,
        to: [user.google_user_email],
      });
      expect(jest.mocked(dispatchLowBalancePush)).not.toHaveBeenCalled();
    });

    test('does not call low-balance push client when recipients resolve to zero users', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Empty Recipients Org', user.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: [],
      });
      // Force a crossing result with empty recipients (email no-ops; push must skip).
      const result = {
        crossedMinimumBalance: true as const,
        recipients: [] as string[],
        minimumBalanceMicrodollars: 40_000,
      };

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(after)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(sendBalanceAlertEmail)).toHaveBeenCalledTimes(1);
      expect(jest.mocked(dispatchLowBalancePush)).not.toHaveBeenCalled();
    });

    test('does not report low-balance crossing when usage stays above threshold', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Balance Alert Org', user.id, 50_000, {
        minimum_balance: 0.04,
        minimum_balance_alert_email: ['billing@example.com'],
      });
      const usage = await createOrganizationUsage(5_000, user.id, organization.id);

      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      expect(result).toEqual({
        crossedMinimumBalance: false,
        recipients: [],
        minimumBalanceMicrodollars: 40_000,
      });

      scheduleOrganizationLowBalanceAlert(organization.id, result);
      await drainAfterCallbacks();

      expect(jest.mocked(after)).not.toHaveBeenCalled();
      expect(jest.mocked(sendBalanceAlertEmail)).not.toHaveBeenCalled();
      expect(jest.mocked(dispatchLowBalancePush)).not.toHaveBeenCalled();
    });

    test('returns no organization balance alert result for missing organization', async () => {
      const user = await insertTestUser();
      const missingOrganizationId = '00000000-0000-0000-0000-000000000000';
      await db.insert(organization_memberships).values({
        organization_id: missingOrganizationId,
        kilo_user_id: user.id,
        role: 'member',
      });
      const usage = await createOrganizationUsage(5_000, user.id, missingOrganizationId);

      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      expect(result).toEqual({
        crossedMinimumBalance: false,
        recipients: [],
        minimumBalanceMicrodollars: null,
      });

      const usageRows = await db
        .select({ id: organization_user_usage.id })
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, missingOrganizationId));

      expect(usageRows).toEqual([]);
    });

    test('charges a soft-deleted organization without recording per-user usage', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Soft Deleted Org', user.id, 50_000);
      const usage = await createOrganizationUsage(5_000, user.id, organization.id);

      await markOrganizationAsDeleted(organization.id);

      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      expect(result).toMatchObject({
        crossedMinimumBalance: false,
        minimumBalanceMicrodollars: null,
      });

      const [organizationRow] = await db
        .select({
          microdollars_used: organizations.microdollars_used,
          microdollars_balance: organizations.microdollars_balance,
        })
        .from(organizations)
        .where(eq(organizations.id, organization.id));

      expect(organizationRow).toEqual({
        microdollars_used: 5_000,
        microdollars_balance: 45_000,
      });

      const usageRows = await db
        .select({ id: organization_user_usage.id })
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, organization.id));

      expect(usageRows).toEqual([]);
    });

    test('charges an organization for a non-member without recording per-user usage', async () => {
      const owner = await insertTestUser();
      const nonMember = await insertTestUser();
      const organization = await createTestOrganization('Non-member Charge Org', owner.id, 50_000);
      const usage = await createOrganizationUsage(5_000, nonMember.id, organization.id);

      const result = await db.transaction(tx => mutateOrganizationUsage(tx, usage));

      expect(result).toMatchObject({
        crossedMinimumBalance: false,
        minimumBalanceMicrodollars: null,
      });

      const [organizationRow] = await db
        .select({
          microdollars_used: organizations.microdollars_used,
          microdollars_balance: organizations.microdollars_balance,
        })
        .from(organizations)
        .where(eq(organizations.id, organization.id));

      expect(organizationRow).toEqual({
        microdollars_used: 5_000,
        microdollars_balance: 45_000,
      });

      const usageRows = await db
        .select({ id: organization_user_usage.id })
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, organization.id));

      expect(usageRows).toEqual([]);
    });

    test('returns an independent empty result for each call', async () => {
      const kiloUserId = '00000000-0000-0000-0000-000000000000';
      const createdAt = new Date().toISOString();

      const first = await db.transaction(tx =>
        mutateOrganizationUsage(tx, {
          kilo_user_id: kiloUserId,
          organization_id: null,
          cost: 5_000,
          created_at: createdAt,
        })
      );
      const second = await db.transaction(tx =>
        mutateOrganizationUsage(tx, {
          kilo_user_id: kiloUserId,
          organization_id: null,
          cost: 5_000,
          created_at: createdAt,
        })
      );

      expect(first).not.toBe(second);
      expect(first).toEqual({
        crossedMinimumBalance: false,
        recipients: [],
        minimumBalanceMicrodollars: null,
      });

      first.recipients.push('billing@example.com');

      expect(second).toEqual({
        crossedMinimumBalance: false,
        recipients: [],
        minimumBalanceMicrodollars: null,
      });
    });

    test('increments organization user usage for same daily bucket', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('User Usage Org', user.id, 50_000);
      const firstUsage = await createOrganizationUsage(5_000, user.id, organization.id);
      const secondUsage = await createOrganizationUsage(7_000, user.id, organization.id);

      await db.transaction(tx => mutateOrganizationUsage(tx, firstUsage));
      await db.transaction(tx => mutateOrganizationUsage(tx, secondUsage));

      const usageRows = await db
        .select({ microdollar_usage: organization_user_usage.microdollar_usage })
        .from(organization_user_usage)
        .where(
          and(
            eq(organization_user_usage.organization_id, organization.id),
            eq(organization_user_usage.kilo_user_id, user.id),
            eq(organization_user_usage.limit_type, 'daily')
          )
        );

      expect(usageRows).toHaveLength(1);
      expect(usageRows[0]?.microdollar_usage).toBe(12_000);
    });

    test('should handle large cost usage', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 1000000);

      const usage = await createOrganizationUsage(500000, user.id, organization.id);
      await ingestOrganizationTokenUsage(usage);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);
      expect(result.balance).toBe(0.5); // 500000 microdollars = 0.5 USD (1000000 - 500000)
    });

    test('should allow balance to go negative', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 5000);

      const usage = await createOrganizationUsage(10000, user.id, organization.id);
      await ingestOrganizationTokenUsage(usage);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);
      expect(result.balance).toBe(-0.005); // -5000 microdollars = -0.005 USD (5000 - 10000)
    });

    test('should handle multiple sequential usage ingestions', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 100000);

      const usage1Record = await createOrganizationUsage(10000, user.id, organization.id);
      const usage2Record = await createOrganizationUsage(15000, user.id, organization.id);
      const usage3Record = await createOrganizationUsage(5000, user.id, organization.id);
      await ingestOrganizationTokenUsage(usage1Record);
      await ingestOrganizationTokenUsage(usage2Record);
      await ingestOrganizationTokenUsage(usage3Record);

      const result = await getBalanceForOrganizationUser(organization.id, user.id);
      expect(result.balance).toBe(0.07); // 70000 microdollars = 0.07 USD (100000 - 10000 - 15000 - 5000)
    });

    test('should handle usage from different members of same organization', async () => {
      const owner = await insertTestUser();
      const member1 = await insertTestUser();
      const member2 = await insertTestUser();
      const organization = await createTestOrganization('Test Org', owner.id, 80000);

      await addUserToOrganization(organization.id, member1.id, 'member');
      await addUserToOrganization(organization.id, member2.id, 'owner');

      const ownerUsageRecord = await createOrganizationUsage(10000, owner.id, organization.id);
      await ingestOrganizationTokenUsage(ownerUsageRecord);
      const member1UsageRecord = await createOrganizationUsage(12000, member1.id, organization.id);
      await ingestOrganizationTokenUsage(member1UsageRecord);
      const member2UsageRecord = await createOrganizationUsage(8000, member2.id, organization.id);
      await ingestOrganizationTokenUsage(member2UsageRecord);

      const result = await getBalanceForOrganizationUser(organization.id, owner.id);
      expect(result.balance).toBe(0.05); // 50000 microdollars = 0.05 USD (80000 - 10000 - 12000 - 8000)
    });

    test('should not affect other organizations', async () => {
      const user = await insertTestUser();
      const org1 = await createTestOrganization('Org 1', user.id, 50000);
      const org2 = await createTestOrganization('Org 2', user.id, 60000);

      const usage = await createOrganizationUsage(10000, user.id, org1.id);
      await ingestOrganizationTokenUsage(usage);

      const result1 = await getBalanceForOrganizationUser(org1.id, user.id);
      expect(result1.balance).toBe(0.04); // 40000 microdollars = 0.04 USD (50000 - 10000)

      const result2 = await getBalanceForOrganizationUser(org2.id, user.id);
      expect(result2.balance).toBe(0.06); // 60000 microdollars = 0.06 USD (unchanged)
    });

    test('should handle non-existent organization gracefully', async () => {
      const user = await insertTestUser();
      const nonExistentOrgId = '00000000-0000-0000-0000-000000000000';

      const usage = await createOrganizationUsage(5000, user.id, nonExistentOrgId);
      await ingestOrganizationTokenUsage(usage);
    });

    test('should update organization updated_at timestamp', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 30000);

      const [orgBefore] = await db
        .select({ updated_at: organizations.updated_at })
        .from(organizations)
        .where(eq(organizations.id, organization.id));

      // Wait a bit to ensure timestamp difference
      await new Promise(resolve => setTimeout(resolve, 10));

      const usage = await createOrganizationUsage(5000, user.id, organization.id);
      await ingestOrganizationTokenUsage(usage);

      const [orgAfter] = await db
        .select({ updated_at: organizations.updated_at })
        .from(organizations)
        .where(eq(organizations.id, organization.id));

      expect(new Date(orgAfter.updated_at).getTime()).toBeGreaterThan(
        new Date(orgBefore.updated_at).getTime()
      );
    });

    test('should handle concurrent usage ingestion without race conditions', async () => {
      const user = await insertTestUser();
      const initialBalance = 1000000; // 1M microdollars
      const organization = await createTestOrganization(
        'Concurrent Test Org',
        user.id,
        initialBalance
      );

      const costPerUsage = 5000; // 5k microdollars each
      const numberOfUsages = 20;
      const expectedTotalCost = costPerUsage * numberOfUsages; // 100k total

      const usagePromises = Array.from({ length: numberOfUsages }, async () => {
        const usage = await createOrganizationUsage(costPerUsage, user.id, organization.id);
        return ingestOrganizationTokenUsage(usage);
      });

      await Promise.all(usagePromises);

      const finalBalance = await getBalanceForOrganizationUser(organization.id, user.id);
      const expectedFinalBalance = initialBalance - expectedTotalCost;

      expect(finalBalance.balance).toBe(expectedFinalBalance / 1000000); // Convert to USD
      expect(finalBalance.balance).toBe(0.9); // 900000 microdollars = 0.9 USD (1000000 - 100000)
    });
  });

  describe('ensureUserHasAvailableUsage', () => {
    test('should return organization balance when no limit is set', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 100000);

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.1); // 100000 microdollars = 0.1 USD (organization balance)
    });

    test('should return remaining allowance when limit exists but no usage recorded', async () => {
      const user = await insertTestUser();

      const organization = await createTestOrganization('Test Org', user.id, 100000, {}, false);

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.05); // 50000 microdollars = 0.05 USD (full limit available)
    });

    test('should return remaining allowance when usage is below limit', async () => {
      const user = await insertTestUser();

      const organization = await createOrganization('Test Org', user.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 100000,
        })
        .where(eq(organizations.id, organization.id));

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 30000, // $0.03 usage
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.02); // 20000 microdollars = 0.02 USD (50000 - 30000)
    });

    test('should return zero when usage equals limit', async () => {
      const user = await insertTestUser();

      const organization = await createOrganization('Test Org', user.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 100000,
        })
        .where(eq(organizations.id, organization.id));

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 50000, // $0.05 usage (equal to limit)
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0); // 0 microdollars = 0 USD (50000 - 50000)
    });

    test('should return negative balance when usage exceeds limit', async () => {
      const user = await insertTestUser();

      const organization = await createOrganization('Test Org', user.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 100000,
        })
        .where(eq(organizations.id, organization.id));

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 75000, // $0.075 usage (exceeds limit)
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(-0.025); // -25000 microdollars = -0.025 USD (50000 - 75000)
      expect(result.balanceLimitedByUserAllowance).toBe(true);
    });

    test('marks the block as allowance-limited when the allowance is exhausted even if the org balance is lower', async () => {
      const user = await insertTestUser();

      const organization = await createOrganization('Test Org', user.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 0,
          microdollars_used: 5_000_000,
        })
        .where(eq(organizations.id, organization.id));

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 60000, // $0.06 usage (exceeds limit)
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      // The org balance is the lower bound (-$5), but the member allowance is
      // also exhausted, so an org top-up cannot clear the member block.
      expect(result.balance).toBe(-5);
      expect(result.balanceLimitedByUserAllowance).toBe(true);
    });

    test('does not mark the block as allowance-limited while the member still has allowance', async () => {
      const user = await insertTestUser();

      const organization = await createOrganization('Test Org', user.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 0,
          microdollars_used: 10_000,
        })
        .where(eq(organizations.id, organization.id));

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 10000, // $0.01 usage (allowance remains)
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      // The org balance is the lower bound, so a top-up can clear the block.
      expect(result.balance).toBe(-0.01);
      expect(result.balanceLimitedByUserAllowance).toBe(false);
    });

    test("should only check today's usage, not previous days", async () => {
      const user = await insertTestUser();

      const organization = await createOrganization('Test Org', user.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 100000,
        })
        .where(eq(organizations.id, organization.id));

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - INTERVAL '1 day'`, // Yesterday
        limit_type: 'daily',
        microdollar_usage: 100000, // $0.10 usage (exceeds limit, but from yesterday)
      });

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 10000, // $0.01 usage (below limit)
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.04); // 40000 microdollars = 0.04 USD (50000 - 10000)
    });

    test('should handle different users in same organization separately', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      const organization = await createOrganization('Test Org', user1.id);
      await db
        .update(organizations)
        .set({
          require_seats: false,
          total_microdollars_acquired: 200000,
        })
        .where(eq(organizations.id, organization.id));

      await addUserToOrganization(organization.id, user2.id, 'member');

      await updateOrganizationUserLimit(organization.id, user1.id, 0.05); // $0.05 limit
      await updateOrganizationUserLimit(organization.id, user2.id, 0.03); // $0.03 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user1.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 60000, // $0.06 usage (exceeds user1's limit)
      });

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user2.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 20000, // $0.02 usage (below user2's limit)
      });

      const result1 = await getBalanceForOrganizationUser(organization.id, user1.id, {
        limitType: 'daily',
      });
      const result2 = await getBalanceForOrganizationUser(organization.id, user2.id, {
        limitType: 'daily',
      });

      expect(result1.balance).toBe(-0.01); // -10000 microdollars = -0.01 USD (50000 - 60000)
      expect(result2.balance).toBe(0.01); // 10000 microdollars = 0.01 USD (30000 - 20000)
    });

    test('should handle different organizations separately', async () => {
      const user = await insertTestUser();

      const org1 = await createTestOrganization('Org 1', user.id, 100000, {}, false);
      const org2 = await createTestOrganization('Org 2', user.id, 200000, {}, false);

      await updateOrganizationUserLimit(org1.id, user.id, 0.05); // $0.05 limit
      await updateOrganizationUserLimit(org2.id, user.id, 0.03); // $0.03 limit

      await db.insert(organization_user_usage).values({
        organization_id: org1.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 60000, // $0.06 usage (exceeds org1's limit)
      });

      await db.insert(organization_user_usage).values({
        organization_id: org2.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 20000, // $0.02 usage (below org2's limit)
      });

      const result1 = await getBalanceForOrganizationUser(org1.id, user.id, { limitType: 'daily' });
      const result2 = await getBalanceForOrganizationUser(org2.id, user.id, { limitType: 'daily' });

      expect(result1.balance).toBe(-0.01); // -10000 microdollars = -0.01 USD (50000 - 60000)
      expect(result2.balance).toBe(0.01); // 10000 microdollars = 0.01 USD (30000 - 20000)
    });

    test('should handle zero usage correctly', async () => {
      const user = await insertTestUser();

      const organization = await createTestOrganization('Test Org', user.id, 100000, {}, false);

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 0, // Zero usage
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.05); // 50000 microdollars = 0.05 USD (50000 - 0)
    });

    test('should handle zero limit correctly', async () => {
      const user = await insertTestUser();

      const organization = await createTestOrganization('Test Org', user.id, 100000, {}, false);

      await updateOrganizationUserLimit(organization.id, user.id, 0);

      const members = await getOrganizationMembers(organization.id);
      const userMember = members.find(m => m.status === 'active' && m.id === user.id);
      expect(userMember).toBeDefined();
      expect(userMember!.dailyUsageLimitUsd).toBe(0); // Should be exactly 0, not null

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 1, // 1 microdollar usage
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(-0.000001); // -1 microdollar = -0.000001 USD (0 - 1)
    });

    test('should return a real zero daily usage as 0, not null', async () => {
      const owner = await insertTestUser();
      const zeroUsageMember = await insertTestUser();
      const noUsageRowMember = await insertTestUser();

      const organization = await createTestOrganization('Test Org', owner.id, 100000, {}, false);
      await addUserToOrganization(organization.id, zeroUsageMember.id, 'member');
      await addUserToOrganization(organization.id, noUsageRowMember.id, 'member');

      await updateOrganizationUserLimit(organization.id, zeroUsageMember.id, 5); // $5.00 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: zeroUsageMember.id,
        usage_date: sql`CURRENT_DATE`, // Today
        limit_type: 'daily',
        microdollar_usage: 0, // Row exists, nothing spent
      });

      const members = await getOrganizationMembers(organization.id);
      const zeroUsage = members.find(m => m.status === 'active' && m.id === zeroUsageMember.id);
      const noUsageRow = members.find(m => m.status === 'active' && m.id === noUsageRowMember.id);

      // A row with exactly 0 must reach the consumer as 0 so it can render
      // "$0.00 / $5.00"; only a missing row is unknown.
      expect(zeroUsage?.dailyUsageLimitUsd).toBe(5);
      expect(zeroUsage?.currentDailyUsageUsd).toBe(0);
      expect(noUsageRow?.currentDailyUsageUsd).toBeNull();
    });

    test('should handle null limit (unlimited) correctly', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 100000);

      await updateOrganizationUserLimit(organization.id, user.id, null);

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 50000, // $0.05 usage
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.1); // 100000 microdollars = 0.1 USD (organization balance)
    });

    test('should distinguish between zero limit and unlimited (null) limit', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      const organization = await createTestOrganization('Test Org', user1.id, 100000, {}, false);

      await addUserToOrganization(organization.id, user2.id, 'member');

      await updateOrganizationUserLimit(organization.id, user1.id, 0);

      await updateOrganizationUserLimit(organization.id, user2.id, null);

      const members = await getOrganizationMembers(organization.id);
      const user1Member = members.find(m => m.status === 'active' && m.id === user1.id);
      const user2Member = members.find(m => m.status === 'active' && m.id === user2.id);

      expect(user1Member).toBeDefined();
      expect(user2Member).toBeDefined();
      expect(user1Member!.dailyUsageLimitUsd).toBe(0); // Should be exactly 0
      expect(user2Member!.dailyUsageLimitUsd).toBe(null); // Should be null (unlimited)

      const result1 = await getBalanceForOrganizationUser(organization.id, user1.id, {
        limitType: 'daily',
      });
      const result2 = await getBalanceForOrganizationUser(organization.id, user2.id, {
        limitType: 'daily',
      });

      expect(result1.balance).toBe(0); // Zero limit = 0 balance
      expect(result2.balance).toBe(0.1); // Unlimited = organization balance (100000 microdollars = 0.1 USD)
    });

    test('should reject limits above $2000', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 0);

      await expect(updateOrganizationUserLimit(organization.id, user.id, 2001)).rejects.toThrow(
        'Daily usage limit must be between $0 and $2000'
      );

      await expect(updateOrganizationUserLimit(organization.id, user.id, -1)).rejects.toThrow(
        'Daily usage limit must be between $0 and $2000'
      );

      await expect(
        updateOrganizationUserLimit(organization.id, user.id, 2000)
      ).resolves.not.toThrow();

      const members = await getOrganizationMembers(organization.id);
      const userMember = members.find(m => m.status === 'active' && m.id === user.id);
      expect(userMember).toBeDefined();
      expect(userMember!.dailyUsageLimitUsd).toBe(2000);
    });

    test('should return 0 balance for non-member', async () => {
      const owner = await insertTestUser();
      const nonMember = await insertTestUser();
      const organization = await createTestOrganization('Test Org', owner.id, 100000);

      const result = await getBalanceForOrganizationUser(organization.id, nonMember.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0);
    });

    test('should return 0 balance for non-existent organization', async () => {
      const user = await insertTestUser();
      const nonExistentOrgId = '00000000-0000-0000-0000-000000000000';

      const result = await getBalanceForOrganizationUser(nonExistentOrgId, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0);
    });

    test('should cap user balance at organization balance when limit exceeds org balance', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 20000); // $0.02

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit (exceeds org balance)

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(0.02); // 20000 microdollars = 0.02 USD (org balance, not 0.05 limit)
    });

    test('should cap user balance at organization balance when remaining allowance exceeds org balance', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, 15000); // $0.015

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 10000, // $0.01 usage
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      // Remaining allowance would be $0.04 (50000 - 10000), but org only has $0.015
      expect(result.balance).toBe(0.015); // 15000 microdollars = 0.015 USD (org balance, not 0.04 allowance)
    });

    test('should return negative balance when organization balance is negative', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Test Org', user.id, -10000); // -$0.01

      await updateOrganizationUserLimit(organization.id, user.id, 0.05); // $0.05 limit

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      expect(result.balance).toBe(-0.01); // -10000 microdollars = -0.01 USD
    });

    test('should return user allowance when it is less than organization balance', async () => {
      const user = await insertTestUser();

      const organization = await createTestOrganization('Test Org', user.id, 100000, {}, false);

      await updateOrganizationUserLimit(organization.id, user.id, 0.02); // $0.02 limit

      await db.insert(organization_user_usage).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        usage_date: sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`, // Today
        limit_type: 'daily',
        microdollar_usage: 5000, // $0.005 usage
      });

      const result = await getBalanceForOrganizationUser(organization.id, user.id, {
        limitType: 'daily',
      });

      // Remaining allowance is $0.015 (20000 - 5000), org has $0.10
      expect(result.balance).toBe(0.015); // 15000 microdollars = 0.015 USD (allowance < org balance)
    });
  });
});

describe('microdollars_used tracking', () => {
  test('should initialize new organization with microdollars_used = 0', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Test Org', user.id, 50000);

    const [org] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(0);
  });

  test('should increment microdollars_used when ingesting usage', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Test Org', user.id, 50000);

    const usage = await createOrganizationUsage(5000, user.id, organization.id);
    await ingestOrganizationTokenUsage(usage);

    const [org] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(5000);
  });

  test('should accumulate microdollars_used from multiple usage ingestions', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Test Org', user.id, 100000);

    const usage1 = await createOrganizationUsage(10000, user.id, organization.id);
    const usage2 = await createOrganizationUsage(15000, user.id, organization.id);
    const usage3 = await createOrganizationUsage(5000, user.id, organization.id);

    await ingestOrganizationTokenUsage(usage1);
    await ingestOrganizationTokenUsage(usage2);
    await ingestOrganizationTokenUsage(usage3);

    const [org] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(30000); // 10000 + 15000 + 5000
  });

  test('should accumulate usage from different members of same organization', async () => {
    const owner = await insertTestUser();
    const member1 = await insertTestUser();
    const member2 = await insertTestUser();
    const organization = await createTestOrganization('Test Org', owner.id, 80000);

    await addUserToOrganization(organization.id, member1.id, 'member');
    await addUserToOrganization(organization.id, member2.id, 'owner');

    const ownerUsage = await createOrganizationUsage(10000, owner.id, organization.id);
    const member1Usage = await createOrganizationUsage(12000, member1.id, organization.id);
    const member2Usage = await createOrganizationUsage(8000, member2.id, organization.id);

    await ingestOrganizationTokenUsage(ownerUsage);
    await ingestOrganizationTokenUsage(member1Usage);
    await ingestOrganizationTokenUsage(member2Usage);

    const [org] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(30000); // 10000 + 12000 + 8000
  });

  test('should track usage separately for different organizations', async () => {
    const user = await insertTestUser();
    const org1 = await createTestOrganization('Org 1', user.id, 50000);
    const org2 = await createTestOrganization('Org 2', user.id, 60000);

    const org1Usage = await createOrganizationUsage(10000, user.id, org1.id);
    const org2Usage = await createOrganizationUsage(15000, user.id, org2.id);

    await ingestOrganizationTokenUsage(org1Usage);
    await ingestOrganizationTokenUsage(org2Usage);

    const [org1Result] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, org1.id));

    const [org2Result] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, org2.id));

    expect(org1Result.microdollars_used).toBe(10000);
    expect(org2Result.microdollars_used).toBe(15000);
  });

  test('should handle zero cost usage without changing microdollars_used', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Test Org', user.id, 40000);

    const usage = await createOrganizationUsage(0, user.id, organization.id);
    await ingestOrganizationTokenUsage(usage);

    const [org] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(0);
  });

  test('should handle large cost usage correctly', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Test Org', user.id, 1000000);

    const usage = await createOrganizationUsage(500000, user.id, organization.id);
    await ingestOrganizationTokenUsage(usage);

    const [org] = await db
      .select({ microdollars_used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(500000);
  });

  test('should update microdollars_used correctly', async () => {
    const user = await insertTestUser();
    const initialBalance = 100000;
    const organization = await createTestOrganization('Test Org', user.id, initialBalance);

    const usageCost = 25000;
    const usage = await createOrganizationUsage(usageCost, user.id, organization.id);
    await ingestOrganizationTokenUsage(usage);

    const [org] = await db
      .select({
        total_microdollars_acquired: organizations.total_microdollars_acquired,
        microdollars_used: organizations.microdollars_used,
      })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.total_microdollars_acquired - org.microdollars_used).toBe(
      initialBalance - usageCost
    ); // 75000
    expect(org.microdollars_used).toBe(usageCost); // 25000
  });

  test('should handle concurrent usage ingestion without race conditions for microdollars_used', async () => {
    const user = await insertTestUser();
    const initialBalance = 1000000; // 1M microdollars
    const organization = await createTestOrganization(
      'Concurrent Test Org',
      user.id,
      initialBalance
    );

    const costPerUsage = 5000; // 5k microdollars each
    const numberOfUsages = 20;
    const expectedTotalUsed = costPerUsage * numberOfUsages; // 100k total

    const usagePromises = Array.from({ length: numberOfUsages }, async () => {
      const usage = await createOrganizationUsage(costPerUsage, user.id, organization.id);
      return ingestOrganizationTokenUsage(usage);
    });

    await Promise.all(usagePromises);

    const [org] = await db
      .select({
        total_microdollars_acquired: organizations.total_microdollars_acquired,
        microdollars_used: organizations.microdollars_used,
      })
      .from(organizations)
      .where(eq(organizations.id, organization.id));

    expect(org.microdollars_used).toBe(expectedTotalUsed); // 100000
    expect(org.total_microdollars_acquired - org.microdollars_used).toBe(
      initialBalance - expectedTotalUsed
    ); // 900000
  });

  test('should handle non-existent organization gracefully for microdollars_used', async () => {
    const user = await insertTestUser();
    const nonExistentOrgId = '00000000-0000-0000-0000-000000000000';

    const usage = await createOrganizationUsage(5000, user.id, nonExistentOrgId);
    await expect(ingestOrganizationTokenUsage(usage)).resolves.not.toThrow();

    const nonExistentOrg = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, nonExistentOrgId));
    expect(nonExistentOrg.length).toBe(0);
  });

  describe('bouncer organization payer', () => {
    const PARENT_CREATED_AT = '2025-08-01T00:00:00.000Z';

    // A parent with one child: the child holds 5000 microdollars and has spent 1500 of its own,
    // the parent holds 100000 and has spent 30000 across the family. The child has no seats, so a
    // member allowance applies.
    async function familyChild() {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const parent = await createTestOrganization('Parent Org', owner.id, 100_000);
      const child = await createTestOrganization('Child Org', owner.id, 5_000, undefined, false);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await db
        .update(organizations)
        .set({ created_at: PARENT_CREATED_AT, microdollars_used: 30_000 })
        .where(eq(organizations.id, parent.id));
      await db
        .update(organizations)
        .set({ microdollars_used: 1_500 })
        .where(eq(organizations.id, child.id));
      await addUserToOrganization(child.id, member.id, 'member');
      return { member, parent, child };
    }

    const TRIAL_ENDED = '2025-01-01T00:00:00.000Z';
    const TRIAL_RUNNING = '2999-01-01T00:00:00.000Z';

    // A child whose parent's trial end, paid purchases and SSO domain decide the family's trust.
    async function familyChildOfParent(facts: {
      freeTrialEndAt: string | null;
      createdAt?: string;
      paidMicrodollars?: number;
      paidSeat?: { amountUsd: number; status: 'active' | 'trialing' | 'incomplete' };
      ssoDomain?: string;
    }) {
      const owner = await insertTestUser(
        facts.ssoDomain
          ? { google_user_email: `owner-${crypto.randomUUID()}@${facts.ssoDomain}` }
          : undefined
      );
      const member = await insertTestUser(
        facts.ssoDomain
          ? { google_user_email: `member-${crypto.randomUUID()}@${facts.ssoDomain}` }
          : undefined
      );
      const parent = await createTestOrganization('Parent Org', owner.id, 100_000);
      const child = await createTestOrganization('Child Org', owner.id, 5_000, undefined, false);
      await db
        .update(organizations)
        .set({
          free_trial_end_at: facts.freeTrialEndAt,
          ...(facts.createdAt ? { created_at: facts.createdAt } : {}),
        })
        .where(eq(organizations.id, parent.id));
      if (facts.ssoDomain) {
        await db.insert(organization_sso_domains).values({
          organization_id: parent.id,
          domain: facts.ssoDomain,
        });
      }
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      if (facts.paidMicrodollars) {
        await db.insert(credit_transactions).values({
          kilo_user_id: owner.id,
          organization_id: parent.id,
          amount_microdollars: facts.paidMicrodollars,
          is_free: false,
          description: 'Organization top-up',
        });
      }
      if (facts.paidSeat) {
        await db.insert(organization_seats_purchases).values({
          organization_id: parent.id,
          subscription_stripe_id: `sub_${crypto.randomUUID()}`,
          seat_count: 3,
          amount_usd: facts.paidSeat.amountUsd,
          subscription_status: facts.paidSeat.status,
          starts_at: TRIAL_ENDED,
          expires_at: TRIAL_RUNNING,
        });
      }
      await addUserToOrganization(child.id, member.id, 'member');
      return { member, parent, child };
    }

    test('trusts a sub-organization of a parent that paid for credits', async () => {
      const { member, parent, child } = await familyChildOfParent({
        freeTrialEndAt: TRIAL_ENDED,
        paidMicrodollars: 100_000,
      });

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer).toMatchObject({
        rootOrganizationId: parent.id,
        trustedOrganization: true,
      });
    });

    test('trusts a sub-organization of a parent that paid for seats', async () => {
      const { member, child } = await familyChildOfParent({
        freeTrialEndAt: TRIAL_ENDED,
        paidSeat: { amountUsd: 180, status: 'active' },
      });

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer?.trustedOrganization).toBe(true);
    });

    test('trusts a parent that bought seats during its trial', async () => {
      const { member, child } = await familyChildOfParent({
        freeTrialEndAt: TRIAL_RUNNING,
        paidSeat: { amountUsd: 180, status: 'trialing' },
      });

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer?.trustedOrganization).toBe(true);
    });

    test.each([
      ['no charge', { amountUsd: 0, status: 'active' }],
      ['an unpaid subscription', { amountUsd: 180, status: 'incomplete' }],
    ] as const)('does not count a seat row with %s as payment', async (_name, paidSeat) => {
      const { member, child } = await familyChildOfParent({
        freeTrialEndAt: TRIAL_ENDED,
        paidSeat: { ...paidSeat },
      });

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer?.trustedOrganization).toBe(false);
    });

    test('reads an unset trial end as the standard trial length from creation', async () => {
      const expired = await familyChildOfParent({
        freeTrialEndAt: null,
        createdAt: TRIAL_ENDED,
        paidMicrodollars: 100_000,
      });
      const running = await familyChildOfParent({
        freeTrialEndAt: null,
        createdAt: new Date().toISOString(),
        paidMicrodollars: 100_000,
      });

      const expiredResult = await getBalanceForOrganizationUser(
        expired.child.id,
        expired.member.id
      );
      const runningResult = await getBalanceForOrganizationUser(
        running.child.id,
        running.member.id
      );

      expect(expiredResult.payer?.bouncer?.trustedOrganization).toBe(true);
      expect(runningResult.payer?.bouncer?.trustedOrganization).toBe(false);
    });

    test('trusts a parent that proved its domain with SSO without paid purchases', async () => {
      const { member, child } = await familyChildOfParent({
        freeTrialEndAt: TRIAL_ENDED,
        ssoDomain: `parent-${crypto.randomUUID()}.example.com`,
      });

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer?.trustedOrganization).toBe(true);
    });

    test('does not trust a parent whose legacy sso_domain has no canonical row', async () => {
      const { member, parent, child } = await familyChildOfParent({
        freeTrialEndAt: TRIAL_ENDED,
      });
      await db
        .update(organizations)
        .set({ sso_domain: 'stale-parent.example.com' })
        .where(eq(organizations.id, parent.id));

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer).toMatchObject({
        rootOrganizationId: parent.id,
        trustedOrganization: false,
      });
    });

    test.each([
      [
        'a paid parent still in its trial',
        { freeTrialEndAt: TRIAL_RUNNING, paidMicrodollars: 100_000 },
      ],
      ['a parent that has never paid and has no SSO domain', { freeTrialEndAt: TRIAL_ENDED }],
    ] as const)('does not trust a sub-organization of %s', async (_name, facts) => {
      const { member, parent, child } = await familyChildOfParent(facts);

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer).toMatchObject({
        rootOrganizationId: parent.id,
        trustedOrganization: false,
      });
    });

    test('reports a child organization as its parent with the family totals', async () => {
      const { member, parent, child } = await familyChild();

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.payer?.bouncer).toMatchObject({
        rootOrganizationId: parent.id,
        microdollarsUsed: 31_500,
        totalMicrodollarsAcquired: 105_000,
      });
      expect(new Date(result.payer?.bouncer?.createdAt ?? 0).toISOString()).toBe(PARENT_CREATED_AT);
      // The top-level facts stay the child's own.
      expect(result.payer).toMatchObject({
        microdollarsUsed: 1_500,
        totalMicrodollarsAcquired: 5_000,
      });
    });

    test('keeps a child member on the child organization balance', async () => {
      const { member, child } = await familyChild();

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.balance).toBe(0.0035);
      expect(result.payer?.bouncer?.microdollarsUsed).toBe(31_500);
    });

    test('keeps the child organization own balance when the parent is funded', async () => {
      const { member, child } = await familyChild();
      await db
        .update(organizations)
        .set({ microdollars_used: 0, total_microdollars_acquired: 0 })
        .where(eq(organizations.id, child.id));

      const result = await getBalanceForOrganizationUser(child.id, member.id);
      const payer = result.payer;
      const ownBalance = payer ? payer.totalMicrodollarsAcquired - payer.microdollarsUsed : null;

      expect(ownBalance).toBe(0);
      expect(payer?.bouncer?.totalMicrodollarsAcquired).toBe(100_000);
    });

    test('keeps the child member allowance as the admission limit', async () => {
      const { member, child } = await familyChild();
      await updateOrganizationUserLimit(child.id, member.id, 0.002);

      const result = await getBalanceForOrganizationUser(child.id, member.id);

      expect(result.balance).toBe(0.002);
      expect(result.balanceLimitedByUserAllowance).toBe(false);
    });

    test('reports a standalone organization as its own payer', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Standalone Org', owner.id, 40_000);
      await db
        .update(organizations)
        .set({ created_at: PARENT_CREATED_AT })
        .where(eq(organizations.id, organization.id));

      const result = await getBalanceForOrganizationUser(organization.id, owner.id);

      expect(result.payer?.bouncer).toMatchObject({
        rootOrganizationId: organization.id,
        microdollarsUsed: 0,
        totalMicrodollarsAcquired: 40_000,
      });
      expect(result.payer).toMatchObject({
        microdollarsUsed: 0,
        totalMicrodollarsAcquired: 40_000,
      });
    });

    test('sums every child organization into the parent payer', async () => {
      const owner = await insertTestUser();
      const parent = await createTestOrganization('Parent Org', owner.id, 10_000);
      const childOne = await createTestOrganization('Child One', owner.id, 2_000);
      const childTwo = await createTestOrganization('Child Two', owner.id, 3_000);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id, microdollars_used: 4_000 })
        .where(eq(organizations.id, childOne.id));
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id, microdollars_used: 500 })
        .where(eq(organizations.id, childTwo.id));
      await db
        .update(organizations)
        .set({ created_at: PARENT_CREATED_AT, microdollars_used: 1_000 })
        .where(eq(organizations.id, parent.id));

      const result = await getBalanceForOrganizationUser(parent.id, owner.id);

      expect(result.payer?.bouncer).toMatchObject({
        rootOrganizationId: parent.id,
        microdollarsUsed: 5_500,
        totalMicrodollarsAcquired: 15_000,
      });
      expect(result.balance).toBe(0.009);
    });
  });

  describe('insertOrganizationUserLimitIfAbsent', () => {
    test('inserts once and preserves the established cap, even under concurrent calls', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Atomic cap Org', owner.id, 0);
      const user = await insertTestUser();
      const limitOf = async () =>
        db
          .select({ microdollar_limit: organization_user_limits.microdollar_limit })
          .from(organization_user_limits)
          .where(
            and(
              eq(organization_user_limits.organization_id, organization.id),
              eq(organization_user_limits.kilo_user_id, user.id),
              eq(organization_user_limits.limit_type, 'daily')
            )
          );

      const raced = await Promise.all([
        insertOrganizationUserLimitIfAbsent(organization.id, user.id, 25),
        insertOrganizationUserLimitIfAbsent(organization.id, user.id, 99),
      ]);
      expect(raced.filter(Boolean)).toHaveLength(1);
      const [winner] = await limitOf();
      expect([25_000_000, 99_000_000]).toContain(winner?.microdollar_limit);

      await expect(insertOrganizationUserLimitIfAbsent(organization.id, user.id, 7)).resolves.toBe(
        false
      );
      expect(await limitOf()).toEqual([winner]);
      await expect(
        insertOrganizationUserLimitIfAbsent(organization.id, user.id, 2001)
      ).rejects.toThrow('Daily usage limit must be between $0 and $2000');
    });
  });

  describe('getProfileBalance', () => {
    test('forwards now and expiryJitterHours on the personal balance path', async () => {
      const expiresAt = '2026-06-01T12:00:00.000Z';
      const user = await insertTestUser({
        total_microdollars_acquired: 5_000_000,
        microdollars_used: 0,
        next_credit_expiration_at: expiresAt,
      });
      await db.insert(credit_transactions).values({
        kilo_user_id: user.id,
        organization_id: null,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: expiresAt,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'expiring personal promo',
        created_at: '2026-05-01T00:00:00.000Z',
      });

      const now = new Date('2026-06-01T13:00:00.000Z');
      const withJitter = await getProfileBalance(undefined, user, {
        now,
        expiryJitterHours: 2,
      });
      expect(withJitter).toBe(5);

      const withoutJitter = await getProfileBalance(undefined, user, {
        now,
        expiryJitterHours: 0,
      });
      expect(withoutJitter).toBe(0);
    });
  });
});
