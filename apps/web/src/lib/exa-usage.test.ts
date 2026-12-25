import { describe, test, expect, afterEach } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  exa_monthly_usage,
  exa_usage_log,
  kilo_pass_org_agreements,
  kilo_pass_org_allocation_plan_rows,
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_qualifying_spend_events,
  kilocode_users,
  organization_memberships,
  organization_user_usage,
  organizations,
} from '@kilocode/db/schema';
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  getExaMonthlyUsage,
  getExaFreeAllowanceMicrodollars,
  recordExaUsage,
  recordExaUsageBatch,
} from './exa-usage';
import { EXA_MONTHLY_ALLOWANCE_MICRODOLLARS } from '@kilocode/web-shared/lib/constants';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { activatePaidAgreement, createPendingAgreement } from './kilo-pass-org/service';
import * as organizationUsageScheduling from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { ExaUsageRecord } from '@kilocode/usage-contracts';

jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-usage'
  ),
  scheduleOrganizationLowBalanceAlert: jest.fn(),
}));

function usageIdentity() {
  return { id: crypto.randomUUID(), occurredAt: new Date().toISOString() };
}

// Mock next/server's after function which requires request context
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn((fn: () => Promise<void>) => {
    void fn();
  }),
}));

// Suppress Sentry in tests
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

// sentryLogger is console-silent in automated tests; capture its calls for the rejection assertions.
// Keep every other export real, so a success-path log cannot fail with a missing-function error.
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/utils.server'),
  sentryLogger: jest.fn(() => jest.fn()),
}));
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
const mockedSentryLogger = jest.mocked(sentryLogger);

describe('Exa Usage Tracking', () => {
  const passFixtureOrganizationIds: string[] = [];
  const passFixtureAgreementIds: string[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    mockedSentryLogger.mockClear();
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(exa_monthly_usage);

    const organizationIds = passFixtureOrganizationIds.splice(0);
    const agreementIds = passFixtureAgreementIds.splice(0);
    if (organizationIds.length === 0) return;

    await db
      .delete(kilo_pass_org_qualifying_spend_events)
      .where(
        inArray(
          kilo_pass_org_qualifying_spend_events.allocation_container_organization_id,
          organizationIds
        )
      );
    await db
      .delete(kilo_pass_org_issuance_snapshots)
      .where(
        inArray(
          kilo_pass_org_issuance_snapshots.allocation_container_organization_id,
          organizationIds
        )
      );
    await db
      .delete(kilo_pass_org_audit_records)
      .where(inArray(kilo_pass_org_audit_records.agreement_id, agreementIds));
    await db
      .delete(kilo_pass_org_allocation_plan_rows)
      .where(
        inArray(
          kilo_pass_org_allocation_plan_rows.allocation_container_organization_id,
          organizationIds
        )
      );
    await db
      .delete(kilo_pass_org_agreements)
      .where(inArray(kilo_pass_org_agreements.parent_organization_id, organizationIds));
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.organization_id, organizationIds));
    await db.delete(exa_usage_log).where(inArray(exa_usage_log.organization_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
  });

  describe('getExaFreeAllowanceMicrodollars', () => {
    test('returns the global constant for any user', async () => {
      const user = await insertTestUser();
      expect(getExaFreeAllowanceMicrodollars(new Date(), user)).toBe(
        EXA_MONTHLY_ALLOWANCE_MICRODOLLARS
      );
    });
  });

  describe('getExaMonthlyUsage', () => {
    test('returns zero usage and null freeAllowance when no row exists', async () => {
      const user = await insertTestUser();
      const result = await getExaMonthlyUsage(user.id);
      expect(result).toEqual({ usage: 0, freeAllowance: null });
    });

    test('derives usage from the ledger even when the monthly counter drifted', async () => {
      const user = await insertTestUser();

      await db.insert(exa_monthly_usage).values({
        kilo_user_id: user.id,
        month: sql`date_trunc('month', now())::date`.mapWith(String),
        total_cost_microdollars: 1_000_000,
        total_charged_microdollars: 0,
        request_count: 10,
        free_allowance_microdollars: 10_000_000,
      });
      await db.insert(exa_usage_log).values([
        {
          ...usageIdentity(),
          kilo_user_id: user.id,
          path: '/search',
          cost_microdollars: 2_000_000,
        },
        {
          ...usageIdentity(),
          kilo_user_id: user.id,
          organization_id: crypto.randomUUID(),
          path: '/contents',
          cost_microdollars: 3_000_000,
        },
      ]);

      const result = await getExaMonthlyUsage(user.id);
      expect(result).toEqual({ usage: 5_000_000, freeAllowance: 10_000_000 });
    });

    test('excludes ledger rows outside the current UTC month', async () => {
      const user = await insertTestUser();

      await db.insert(exa_monthly_usage).values({
        kilo_user_id: user.id,
        month: sql`(date_trunc('month', now()) - interval '1 month')::date`.mapWith(String),
        total_cost_microdollars: 9_000_000,
        total_charged_microdollars: 0,
        request_count: 50,
        free_allowance_microdollars: 10_000_000,
      });
      const now = new Date();
      const startOfCurrentMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      await db.insert(exa_usage_log).values({
        ...usageIdentity(),
        kilo_user_id: user.id,
        path: '/search',
        cost_microdollars: 1_000_000,
        created_at: startOfCurrentMonth.toISOString(),
      });

      // The current partition only covers upcoming months, so create isolated
      // partitions for the earlier-month and far-future rows and drop them afterwards.
      const pastPartition = 'exa_usage_log_2000_01';
      const futurePartition = 'exa_usage_log_2099_01';
      await db.execute(sql.raw(`DROP TABLE IF EXISTS "public"."${pastPartition}"`));
      await db.execute(sql.raw(`DROP TABLE IF EXISTS "public"."${futurePartition}"`));
      await db.execute(
        sql.raw(
          `CREATE TABLE "public"."${pastPartition}" PARTITION OF "public"."exa_usage_log" FOR VALUES FROM ('2000-01-01') TO ('2000-02-01')`
        )
      );
      await db.execute(
        sql.raw(
          `CREATE TABLE "public"."${futurePartition}" PARTITION OF "public"."exa_usage_log" FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')`
        )
      );
      try {
        await db.insert(exa_usage_log).values([
          {
            ...usageIdentity(),
            kilo_user_id: user.id,
            path: '/earlier-month',
            cost_microdollars: 7_000_000,
            created_at: '2000-01-01T00:00:00.000Z',
          },
          {
            ...usageIdentity(),
            kilo_user_id: user.id,
            path: '/contents',
            cost_microdollars: 9_000_000,
            created_at: '2099-01-01T00:00:00.000Z',
          },
        ]);

        const result = await getExaMonthlyUsage(user.id);
        expect(result).toEqual({ usage: 1_000_000, freeAllowance: null });
      } finally {
        await db.execute(sql.raw(`DROP TABLE IF EXISTS "public"."${pastPartition}"`));
        await db.execute(sql.raw(`DROP TABLE IF EXISTS "public"."${futurePartition}"`));
      }
    });
  });

  describe('recordExaUsage', () => {
    test('creates a counter row on first request with free allowance', async () => {
      const user = await insertTestUser();

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 7000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const rows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));

      expect(rows).toHaveLength(1);
      expect(rows[0].total_cost_microdollars).toBe(7000);
      expect(rows[0].total_charged_microdollars).toBe(0);
      expect(rows[0].request_count).toBe(1);
      expect(rows[0].free_allowance_microdollars).toBe(10_000_000);
    });

    test('records with a caller deadline', async () => {
      const user = await insertTestUser();

      await expect(
        recordExaUsage(
          {
            ...usageIdentity(),
            userId: user.id,
            organizationId: null,
            path: '/search',
            costMicrodollars: 7000,
            chargedToBalance: false,
            freeAllowanceMicrodollars: 10_000_000,
          },
          { deadlineMs: 5_000 }
        )
      ).resolves.toBe('recorded');
    });

    describe('transaction-local timeouts', () => {
      function captureTimeoutStatements() {
        const dialect = new PgDialect();
        const executed: string[] = [];
        const tx = {
          execute: async (query: SQL) => {
            executed.push(dialect.sqlToQuery(query).sql);
            return [];
          },
          select: () => {
            throw new Error('stop-after-timeouts');
          },
        };
        const fromDb = {
          transaction: async (fn: (transaction: typeof tx) => Promise<unknown>) => fn(tx),
        } as unknown as typeof db;
        return { executed, fromDb };
      }

      const input: ExaUsageRecord = {
        id: '00000000-0000-0000-0000-000000000001',
        occurredAt: '2026-01-01T00:00:00.000Z',
        userId: 'user-1',
        organizationId: null,
        path: '/search',
        costMicrodollars: 7000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      };

      test('sets all timeouts in a single statement', async () => {
        const { executed, fromDb } = captureTimeoutStatements();

        await expect(recordExaUsage(input, { deadlineMs: 300_000, fromDb })).rejects.toThrow(
          'stop-after-timeouts'
        );

        expect(executed).toEqual([
          "SET LOCAL lock_timeout = '120000'; SET LOCAL statement_timeout = '120000'; SET LOCAL idle_in_transaction_session_timeout = '60000'",
        ]);
      });

      test('clamps the budget to the documented lower bound', async () => {
        const { executed, fromDb } = captureTimeoutStatements();

        await expect(recordExaUsage(input, { deadlineMs: 100, fromDb })).rejects.toThrow(
          'stop-after-timeouts'
        );

        expect(executed).toEqual([
          "SET LOCAL lock_timeout = '1000'; SET LOCAL statement_timeout = '1000'; SET LOCAL idle_in_transaction_session_timeout = '1000'",
        ]);
      });

      test('executes no timeout statements without a deadline', async () => {
        const { executed, fromDb } = captureTimeoutStatements();

        await expect(recordExaUsage(input, { fromDb })).rejects.toThrow('stop-after-timeouts');

        expect(executed).toEqual([]);
      });
    });

    test('increments existing counter on subsequent requests', async () => {
      const user = await insertTestUser();

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 3000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/contents',
        costMicrodollars: 5000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const rows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));

      expect(rows).toHaveLength(1);
      expect(rows[0].total_cost_microdollars).toBe(8000);
      expect(rows[0].request_count).toBe(2);
    });

    test('locks in free allowance from first request of the month', async () => {
      const user = await insertTestUser();

      // First request sets the allowance to 10M
      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 1000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      // Second request passes a different allowance (simulating a mid-month change)
      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 2000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 20_000_000,
      });

      const rows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));

      expect(rows).toHaveLength(1);
      // Allowance should stay at the first-request value (10M), not the second (20M)
      expect(rows[0].free_allowance_microdollars).toBe(10_000_000);
      expect(rows[0].total_cost_microdollars).toBe(3000);
    });

    test('tracks charged amount separately when chargedToBalance is true', async () => {
      const user = await insertTestUser();

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 5000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 3000,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const rows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));

      expect(rows[0].total_cost_microdollars).toBe(8000);
      expect(rows[0].total_charged_microdollars).toBe(3000);
    });

    test('deducts from personal balance when chargedToBalance is true and no org', async () => {
      const user = await insertTestUser({
        microdollars_used: 0,
        total_microdollars_acquired: 100_000_000,
      });

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 7000,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const [updated] = await db
        .select({ microdollars_used: kilocode_users.microdollars_used })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));

      expect(updated.microdollars_used).toBe(7000);
    });

    test('charges organization and tracks member usage', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Exa usage organization', user.id, 50_000);

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: organization.id,
        path: '/contents',
        costMicrodollars: 9000,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(chargedOrganization.microdollars_used).toBe(9000);

      const [memberUsage] = await db
        .select()
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, organization.id));
      expect(memberUsage).toMatchObject({
        kilo_user_id: user.id,
        microdollar_usage: 9000,
      });
    });

    test('rejects a record naming an unknown user and writes no rows', async () => {
      const missingUserId = `missing-exa-user-${crypto.randomUUID()}`;
      const identity = usageIdentity();

      await expect(
        recordExaUsage({
          ...identity,
          userId: missingUserId,
          organizationId: null,
          path: '/search',
          costMicrodollars: 1000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        })
      ).resolves.toBe('rejected');

      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.kilo_user_id, missingUserId));
      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, missingUserId));
      expect(sourceRows).toHaveLength(0);
      expect(monthlyRows).toHaveLength(0);
      expect(mockedSentryLogger).toHaveBeenCalledTimes(1);
      expect(mockedSentryLogger.mock.results[0].value).toHaveBeenCalledWith(
        'usage record rejected: payer could not be resolved',
        { usage_id: identity.id, reason: 'user_not_found' }
      );
    });

    test('rejects the same unresolvable record on every submission and writes no rows', async () => {
      const missingUserId = `missing-exa-user-${crypto.randomUUID()}`;
      const input: ExaUsageRecord = {
        ...usageIdentity(),
        userId: missingUserId,
        organizationId: null,
        path: '/search',
        costMicrodollars: 1000,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      };

      await expect(recordExaUsage(input)).resolves.toBe('rejected');
      await expect(recordExaUsage(input)).resolves.toBe('rejected');

      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.kilo_user_id, missingUserId));
      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, missingUserId));
      expect(sourceRows).toHaveLength(0);
      expect(monthlyRows).toHaveLength(0);
      expect(mockedSentryLogger).toHaveBeenCalledTimes(2);
    });

    test('rejects an organization record for a user outside that organization', async () => {
      const user = await insertTestUser({
        microdollars_used: 0,
        total_microdollars_acquired: 100_000_000,
      });
      const otherOwner = await insertTestUser();
      const otherOrganization = await createTestOrganization(
        `exa-non-member-${crypto.randomUUID()}`,
        otherOwner.id,
        50_000
      );
      passFixtureOrganizationIds.push(otherOrganization.id);
      const identity = usageIdentity();

      await expect(
        recordExaUsage({
          ...identity,
          userId: user.id,
          organizationId: otherOrganization.id,
          path: '/contents',
          costMicrodollars: 9000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        })
      ).resolves.toBe('rejected');

      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.kilo_user_id, user.id));
      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));
      const memberUsageRows = await db
        .select()
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, otherOrganization.id));
      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, otherOrganization.id));

      expect(sourceRows).toHaveLength(0);
      expect(monthlyRows).toHaveLength(0);
      expect(memberUsageRows).toHaveLength(0);
      expect(chargedOrganization.microdollars_used).toBe(0);
      expect(mockedSentryLogger).toHaveBeenCalledTimes(1);
      expect(mockedSentryLogger.mock.results[0].value).toHaveBeenCalledWith(
        'usage record rejected: payer could not be resolved',
        { usage_id: identity.id, reason: 'organization_membership_missing' }
      );
    });

    test('charges an organization the user reaches only through a parent-organization role', async () => {
      const user = await insertTestUser({
        microdollars_used: 0,
        total_microdollars_acquired: 100_000_000,
      });
      const parent = await createTestOrganization(
        `exa-parent-${crypto.randomUUID()}`,
        user.id,
        50_000
      );
      passFixtureOrganizationIds.push(parent.id);
      const [child] = await db
        .insert(organizations)
        .values({
          name: `exa-child-${crypto.randomUUID()}`,
          parent_organization_id: parent.id,
          total_microdollars_acquired: 50_000,
          microdollars_balance: 50_000,
        })
        .returning();
      passFixtureOrganizationIds.push(child.id);

      await expect(
        recordExaUsage({
          ...usageIdentity(),
          userId: user.id,
          organizationId: child.id,
          path: '/contents',
          costMicrodollars: 9000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        })
      ).resolves.toBe('recorded');

      const [chargedChild] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, child.id));
      expect(chargedChild.microdollars_used).toBe(9000);
    });

    test('rejects a record the parent-role holder cannot resolve and a plain parent member inherits nothing', async () => {
      const parentOwner = await insertTestUser();
      const parent = await createTestOrganization(
        `exa-parent-${crypto.randomUUID()}`,
        parentOwner.id,
        50_000
      );
      passFixtureOrganizationIds.push(parent.id);
      const plainParentMember = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: parent.id,
        kilo_user_id: plainParentMember.id,
        role: 'member',
      });
      const [child] = await db
        .insert(organizations)
        .values({ name: `exa-child-${crypto.randomUUID()}`, parent_organization_id: parent.id })
        .returning();
      passFixtureOrganizationIds.push(child.id);
      const identity = usageIdentity();

      await expect(
        recordExaUsage({
          ...identity,
          userId: plainParentMember.id,
          organizationId: child.id,
          path: '/contents',
          costMicrodollars: 9000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        })
      ).resolves.toBe('rejected');

      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.organization_id, child.id));
      expect(sourceRows).toHaveLength(0);
      expect(mockedSentryLogger).toHaveBeenCalledTimes(1);
      expect(mockedSentryLogger.mock.results[0].value).toHaveBeenCalledWith(
        'usage record rejected: payer could not be resolved',
        { usage_id: identity.id, reason: 'organization_membership_missing' }
      );
    });

    test('rejects an organization record once the organization is marked deleted', async () => {
      const user = await insertTestUser({
        microdollars_used: 0,
        total_microdollars_acquired: 100_000_000,
      });
      const organization = await createTestOrganization(
        `exa-deleted-org-${crypto.randomUUID()}`,
        user.id,
        50_000
      );
      passFixtureOrganizationIds.push(organization.id);
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));
      const identity = usageIdentity();

      await expect(
        recordExaUsage({
          ...identity,
          userId: user.id,
          organizationId: organization.id,
          path: '/contents',
          costMicrodollars: 9000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        })
      ).resolves.toBe('rejected');

      const membershipRows = await db
        .select()
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, user.id)
          )
        );
      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.organization_id, organization.id));
      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));
      const memberUsageRows = await db
        .select()
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, organization.id));
      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));

      expect(membershipRows).toHaveLength(1);
      expect(sourceRows).toHaveLength(0);
      expect(monthlyRows).toHaveLength(0);
      expect(memberUsageRows).toHaveLength(0);
      expect(chargedOrganization.microdollars_used).toBe(0);
      expect(mockedSentryLogger).toHaveBeenCalledTimes(1);
      expect(mockedSentryLogger.mock.results[0].value).toHaveBeenCalledWith(
        'usage record rejected: payer could not be resolved',
        { usage_id: identity.id, reason: 'organization_membership_missing' }
      );
    });

    test('answers duplicate when a committed record is replayed after its membership is removed', async () => {
      const user = await insertTestUser({
        microdollars_used: 0,
        total_microdollars_acquired: 100_000_000,
      });
      const organization = await createTestOrganization(
        `exa-replay-${crypto.randomUUID()}`,
        user.id,
        50_000
      );
      passFixtureOrganizationIds.push(organization.id);
      const record: ExaUsageRecord = {
        ...usageIdentity(),
        userId: user.id,
        organizationId: organization.id,
        path: '/contents',
        costMicrodollars: 9000,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      };

      await expect(recordExaUsage(record)).resolves.toBe('recorded');

      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, user.id)
          )
        );

      await expect(recordExaUsage(record)).resolves.toBe('duplicate');

      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.organization_id, organization.id));
      const memberUsageRows = await db
        .select()
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, organization.id));
      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));

      expect(sourceRows).toHaveLength(1);
      expect(memberUsageRows).toHaveLength(1);
      expect(memberUsageRows[0].microdollar_usage).toBe(9000);
      expect(chargedOrganization.microdollars_used).toBe(9000);
      expect(mockedSentryLogger).not.toHaveBeenCalled();
    });

    test('does not deduct from balance when chargedToBalance is false', async () => {
      const user = await insertTestUser({ microdollars_used: 0 });

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 7000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const [updated] = await db
        .select({ microdollars_used: kilocode_users.microdollars_used })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));

      expect(updated.microdollars_used).toBe(0);
    });

    test('creates separate counter rows for personal and org usage', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization(
        `exa-personal-and-org-${crypto.randomUUID()}`,
        user.id,
        0
      );
      passFixtureOrganizationIds.push(organization.id);
      const orgId = organization.id;

      // Personal request
      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 3000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      // Org request
      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: orgId,
        path: '/search',
        costMicrodollars: 5000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
      });

      const rows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));

      expect(rows).toHaveLength(2);

      const personalRow = rows.find(r => r.organization_id === null);
      const orgRow = rows.find(r => r.organization_id === orgId);
      expect(personalRow!.total_cost_microdollars).toBe(3000);
      expect(orgRow!.total_cost_microdollars).toBe(5000);
    });

    test('stores featureId and type in the usage log', async () => {
      const user = await insertTestUser();

      await recordExaUsage({
        ...usageIdentity(),
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 1000,
        chargedToBalance: false,
        freeAllowanceMicrodollars: 10_000_000,
        featureId: 'kiloclaw',
        type: 'deep',
      });

      const [logRow] = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.kilo_user_id, user.id));

      expect(logRow.feature_id).toBe('kiloclaw');
      expect(logRow.type).toBe('deep');
    });

    test('getExaMonthlyUsage aggregates across personal and org rows', async () => {
      const user = await insertTestUser();
      const orgId = crypto.randomUUID();

      await db.insert(exa_monthly_usage).values([
        {
          kilo_user_id: user.id,
          month: sql`date_trunc('month', now())::date`.mapWith(String),
          total_cost_microdollars: 3_000_000,
          total_charged_microdollars: 0,
          request_count: 5,
          free_allowance_microdollars: 10_000_000,
        },
        {
          kilo_user_id: user.id,
          organization_id: orgId,
          month: sql`date_trunc('month', now())::date`.mapWith(String),
          total_cost_microdollars: 5_000_000,
          total_charged_microdollars: 0,
          request_count: 10,
          free_allowance_microdollars: 10_000_000,
        },
      ]);
      await db.insert(exa_usage_log).values([
        {
          ...usageIdentity(),
          kilo_user_id: user.id,
          path: '/search',
          cost_microdollars: 3_000_000,
        },
        {
          ...usageIdentity(),
          kilo_user_id: user.id,
          organization_id: orgId,
          path: '/search',
          cost_microdollars: 5_000_000,
        },
      ]);

      const result = await getExaMonthlyUsage(user.id);
      // Should sum both ledger rows: 3M + 5M = 8M
      expect(result.usage).toBe(8_000_000);
      expect(result.freeAllowance).toBe(10_000_000);
    });

    describe('idempotency', () => {
      async function activePassFixture(occurredAt: Date) {
        const passWindow = {
          start: new Date(Date.UTC(occurredAt.getUTCFullYear(), occurredAt.getUTCMonth(), 1)),
          end: new Date(Date.UTC(occurredAt.getUTCFullYear(), occurredAt.getUTCMonth() + 1, 1)),
        };
        const owner = await insertTestUser();
        const organization = await createTestOrganization(
          `exa-pass-${crypto.randomUUID()}`,
          owner.id,
          50_000
        );
        passFixtureOrganizationIds.push(organization.id);
        const agreement = await createPendingAgreement({
          parentOrganizationId: organization.id,
          actorUserId: owner.id,
          tier: 'tier_19',
          cadence: 'monthly',
          paidSeatCount: 1,
          issuanceAnchorAt: passWindow.start,
          providerSubscriptionId: `sub_${crypto.randomUUID()}`,
          providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
          initialAllocations: [],
        });
        passFixtureAgreementIds.push(agreement.agreementId);
        await activatePaidAgreement({
          agreementId: agreement.agreementId,
          recipientUserId: owner.id,
          paidFrom: passWindow.start,
          paidUntil: passWindow.end,
          paidSeatCount: 1,
          firstWindow: passWindow,
          isBridge: false,
        });
        return { owner, organization };
      }

      test('records a repeated personal charge once and reports duplicate', async () => {
        const user = await insertTestUser({
          microdollars_used: 0,
          total_microdollars_acquired: 100_000_000,
        });
        const input: ExaUsageRecord = {
          ...usageIdentity(),
          userId: user.id,
          organizationId: null,
          path: '/search',
          costMicrodollars: 7000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        };

        await expect(recordExaUsage(input)).resolves.toBe('recorded');
        await expect(recordExaUsage(input)).resolves.toBe('duplicate');

        const logRows = await db
          .select()
          .from(exa_usage_log)
          .where(eq(exa_usage_log.kilo_user_id, user.id));
        expect(logRows).toHaveLength(1);

        const monthlyRows = await db
          .select()
          .from(exa_monthly_usage)
          .where(eq(exa_monthly_usage.kilo_user_id, user.id));
        expect(monthlyRows).toHaveLength(1);
        expect(monthlyRows[0]).toMatchObject({
          total_cost_microdollars: 7000,
          total_charged_microdollars: 7000,
          request_count: 1,
        });

        const [updated] = await db
          .select({ microdollars_used: kilocode_users.microdollars_used })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, user.id));
        expect(updated.microdollars_used).toBe(7000);
      });

      test('records a repeated ordinary organization charge once and reports duplicate', async () => {
        const user = await insertTestUser();
        const organization = await createTestOrganization(
          `exa-org-${crypto.randomUUID()}`,
          user.id,
          50_000
        );
        const input: ExaUsageRecord = {
          ...usageIdentity(),
          userId: user.id,
          organizationId: organization.id,
          path: '/contents',
          costMicrodollars: 9000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        };

        await expect(recordExaUsage(input)).resolves.toBe('recorded');
        await expect(recordExaUsage(input)).resolves.toBe('duplicate');

        const logRows = await db
          .select()
          .from(exa_usage_log)
          .where(eq(exa_usage_log.kilo_user_id, user.id));
        expect(logRows).toHaveLength(1);

        const monthlyRows = await db
          .select()
          .from(exa_monthly_usage)
          .where(eq(exa_monthly_usage.kilo_user_id, user.id));
        expect(monthlyRows).toHaveLength(1);
        expect(monthlyRows[0]).toMatchObject({
          total_cost_microdollars: 9000,
          total_charged_microdollars: 9000,
          request_count: 1,
        });

        const [chargedOrganization] = await db
          .select({ microdollars_used: organizations.microdollars_used })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(chargedOrganization.microdollars_used).toBe(9000);

        const [memberUsage] = await db
          .select()
          .from(organization_user_usage)
          .where(eq(organization_user_usage.organization_id, organization.id));
        expect(memberUsage).toMatchObject({
          kilo_user_id: user.id,
          microdollar_usage: 9000,
        });
      });

      test('records a repeated Kilo Pass organization charge once and reports duplicate', async () => {
        const occurredAt = new Date();
        const { owner, organization } = await activePassFixture(occurredAt);
        const input: ExaUsageRecord = {
          id: crypto.randomUUID(),
          occurredAt: occurredAt.toISOString(),
          userId: owner.id,
          organizationId: organization.id,
          path: '/contents',
          costMicrodollars: 9000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        };

        await expect(recordExaUsage(input)).resolves.toBe('recorded');
        await expect(recordExaUsage(input)).resolves.toBe('duplicate');

        const logRows = await db
          .select()
          .from(exa_usage_log)
          .where(eq(exa_usage_log.organization_id, organization.id));
        expect(logRows).toHaveLength(1);

        const monthlyRows = await db
          .select()
          .from(exa_monthly_usage)
          .where(eq(exa_monthly_usage.organization_id, organization.id));
        expect(monthlyRows).toHaveLength(1);
        expect(monthlyRows[0]).toMatchObject({
          total_cost_microdollars: 9000,
          total_charged_microdollars: 9000,
          request_count: 1,
        });

        const credits = await db
          .select()
          .from(credit_transactions)
          .where(eq(credit_transactions.organization_id, organization.id));
        const consumptionCredits = credits.filter(
          credit => credit.credit_category === `kpo:consumption:exa:${input.id}`
        );
        expect(consumptionCredits).toHaveLength(1);
        expect(consumptionCredits[0].amount_microdollars).toBe(-9000);

        const events = await db
          .select()
          .from(kilo_pass_org_qualifying_spend_events)
          .where(
            eq(
              kilo_pass_org_qualifying_spend_events.allocation_container_organization_id,
              organization.id
            )
          );
        expect(events).toHaveLength(1);
        expect(events[0].spent_microdollars).toBe(9000);

        const [chargedOrganization] = await db
          .select({ microdollars_used: organizations.microdollars_used })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(chargedOrganization.microdollars_used).toBe(9000);
      });

      test('records concurrent duplicate submissions once', async () => {
        const user = await insertTestUser({
          microdollars_used: 0,
          total_microdollars_acquired: 100_000_000,
        });
        const input: ExaUsageRecord = {
          ...usageIdentity(),
          userId: user.id,
          organizationId: null,
          path: '/search',
          costMicrodollars: 7000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        };

        const results = await Promise.all([
          recordExaUsage(input),
          recordExaUsage(input),
          recordExaUsage(input),
        ]);
        expect(results.sort()).toEqual(['duplicate', 'duplicate', 'recorded']);

        const logRows = await db
          .select()
          .from(exa_usage_log)
          .where(eq(exa_usage_log.kilo_user_id, user.id));
        expect(logRows).toHaveLength(1);

        const monthlyRows = await db
          .select()
          .from(exa_monthly_usage)
          .where(eq(exa_monthly_usage.kilo_user_id, user.id));
        expect(monthlyRows).toHaveLength(1);
        expect(monthlyRows[0]).toMatchObject({
          total_cost_microdollars: 7000,
          total_charged_microdollars: 7000,
          request_count: 1,
        });

        const [updated] = await db
          .select({ microdollars_used: kilocode_users.microdollars_used })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, user.id));
        expect(updated.microdollars_used).toBe(7000);
      });

      test('records separate charges for different ids', async () => {
        const user = await insertTestUser();
        const base: Omit<ExaUsageRecord, 'id' | 'occurredAt'> = {
          userId: user.id,
          organizationId: null,
          path: '/search',
          costMicrodollars: 4000,
          chargedToBalance: false,
          freeAllowanceMicrodollars: 10_000_000,
        };

        await expect(recordExaUsage({ ...base, ...usageIdentity() })).resolves.toBe('recorded');
        await expect(recordExaUsage({ ...base, ...usageIdentity() })).resolves.toBe('recorded');

        const logRows = await db
          .select()
          .from(exa_usage_log)
          .where(eq(exa_usage_log.kilo_user_id, user.id));
        expect(logRows).toHaveLength(2);

        const monthlyRows = await db
          .select()
          .from(exa_monthly_usage)
          .where(eq(exa_monthly_usage.kilo_user_id, user.id));
        expect(monthlyRows).toHaveLength(1);
        expect(monthlyRows[0]).toMatchObject({
          total_cost_microdollars: 8000,
          request_count: 2,
        });
      });
    });
  });

  describe('recordExaUsageBatch', () => {
    test('canonicalizes ids and sub-millisecond timestamps to the database conflict key', async () => {
      const user = await insertTestUser({
        microdollars_used: 0,
        total_microdollars_acquired: 100_000_000,
      });
      const now = new Date();
      const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 10, 12)).toISOString();
      const firstOccurredAt = day.replace('.000Z', '.1239999Z');
      const secondOccurredAt = day.replace('.000Z', '.124000Z');
      const id = crypto.randomUUID();
      const record: ExaUsageRecord = {
        id,
        occurredAt: firstOccurredAt,
        userId: user.id,
        organizationId: null,
        path: '/search',
        costMicrodollars: 7000,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      };

      await expect(
        recordExaUsageBatch([
          record,
          { ...record, id: id.toUpperCase(), occurredAt: secondOccurredAt },
        ])
      ).resolves.toEqual(['recorded', 'duplicate']);

      const sourceRows = await db
        .select()
        .from(exa_usage_log)
        .where(eq(exa_usage_log.kilo_user_id, user.id));
      expect(sourceRows).toHaveLength(1);
      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.kilo_user_id, user.id));
      expect(monthlyRows).toHaveLength(1);
      expect(monthlyRows[0]).toMatchObject({
        total_cost_microdollars: 7000,
        total_charged_microdollars: 7000,
        request_count: 1,
      });
      const [updated] = await db
        .select({ microdollars_used: kilocode_users.microdollars_used })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(updated.microdollars_used).toBe(7000);
    });

    test('attributes each organization charge to its own day', async () => {
      // Monthly member usage rows are tracked for bot users only.
      const user = await insertTestUser({ is_bot: true });
      const organization = await createTestOrganization(
        `exa-batch-org-${crypto.randomUUID()}`,
        user.id,
        50_000
      );
      passFixtureOrganizationIds.push(organization.id);
      const now = new Date();
      const occurredAtForDay = (day: number) =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day, 12)).toISOString();
      const base: Omit<ExaUsageRecord, 'id' | 'occurredAt' | 'costMicrodollars'> = {
        userId: user.id,
        organizationId: organization.id,
        path: '/contents',
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      };

      const records: ExaUsageRecord[] = [
        {
          ...base,
          id: crypto.randomUUID(),
          occurredAt: occurredAtForDay(2),
          costMicrodollars: 4000,
        },
        {
          ...base,
          id: crypto.randomUUID(),
          occurredAt: occurredAtForDay(3),
          costMicrodollars: 6000,
        },
      ];

      await expect(recordExaUsageBatch(records)).resolves.toEqual(['recorded', 'recorded']);

      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(chargedOrganization.microdollars_used).toBe(10_000);

      const dailyRows = await db
        .select({
          usageDate: organization_user_usage.usage_date,
          microdollarUsage: organization_user_usage.microdollar_usage,
        })
        .from(organization_user_usage)
        .where(
          and(
            eq(organization_user_usage.organization_id, organization.id),
            eq(organization_user_usage.limit_type, 'daily')
          )
        );
      expect(
        dailyRows
          .map(row => ({ date: String(row.usageDate), microdollars: Number(row.microdollarUsage) }))
          .sort((left, right) => left.date.localeCompare(right.date))
      ).toEqual(
        records
          .map(record => ({
            date: `${record.occurredAt.slice(0, 10)}`,
            microdollars: record.costMicrodollars,
          }))
          .sort((left, right) => left.date.localeCompare(right.date))
      );

      const [monthlyRow] = await db
        .select({ microdollarUsage: organization_user_usage.microdollar_usage })
        .from(organization_user_usage)
        .where(
          and(
            eq(organization_user_usage.organization_id, organization.id),
            eq(organization_user_usage.limit_type, 'monthly')
          )
        );
      expect(monthlyRow?.microdollarUsage).toBe(10_000);
    });

    test('preserves a low-balance crossing when another user in the organization is charged next', async () => {
      const owner = await insertTestUser({ id: `a-${crypto.randomUUID()}`, is_bot: true });
      const member = await insertTestUser({ id: `b-${crypto.randomUUID()}`, is_bot: true });
      const organization = await createTestOrganization(
        `exa-batch-alert-${crypto.randomUUID()}`,
        owner.id,
        10_000,
        {
          minimum_balance: 0.008,
          minimum_balance_alert_email: ['billing@example.com'],
        }
      );
      passFixtureOrganizationIds.push(organization.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const scheduleAlert = jest.mocked(
        organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
      );
      scheduleAlert.mockClear();
      const occurredAt = new Date().toISOString();
      const makeRecord = (userId: string, costMicrodollars: number): ExaUsageRecord => ({
        id: crypto.randomUUID(),
        occurredAt,
        userId,
        organizationId: organization.id,
        path: '/search',
        costMicrodollars,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      });

      await expect(
        recordExaUsageBatch([makeRecord(owner.id, 4_000), makeRecord(member.id, 1_000)])
      ).resolves.toEqual(['recorded', 'recorded']);

      expect(scheduleAlert).toHaveBeenCalledTimes(1);
      expect(scheduleAlert).toHaveBeenCalledWith(
        organization.id,
        expect.objectContaining({
          crossedMinimumBalance: true,
          recipients: ['billing@example.com'],
          minimumBalanceMicrodollars: 8_000,
        })
      );
    });

    test.each([
      { name: 'two members on one day', twoDays: false },
      { name: 'one member on two days', twoDays: true },
    ])(
      'does not deadlock against a holder of the second group row ($name)',
      async ({ twoDays }) => {
        const owner = await insertTestUser({ id: `a-${crypto.randomUUID()}`, is_bot: false });
        const member = await insertTestUser({ id: `z-${crypto.randomUUID()}`, is_bot: false });
        const organization = await createTestOrganization(
          `exa-batch-lock-${crypto.randomUUID()}`,
          owner.id,
          10_000_000
        );
        passFixtureOrganizationIds.push(organization.id);
        await db.insert(organization_memberships).values({
          organization_id: organization.id,
          kilo_user_id: member.id,
          role: 'member',
        });

        const now = new Date();
        const pad = (value: number) => String(value).padStart(2, '0');
        const monthPrefix = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
        const today = `${monthPrefix}-${pad(now.getUTCDate())}`;
        const firstDate = twoDays ? `${monthPrefix}-01` : today;
        const targetDate = twoDays ? `${monthPrefix}-02` : today;
        const targetUserId = twoDays ? owner.id : member.id;
        const makeRecord = (
          userId: string,
          date: string,
          costMicrodollars: number
        ): ExaUsageRecord => ({
          id: crypto.randomUUID(),
          occurredAt: `${date}T12:00:00.000Z`,
          userId,
          organizationId: organization.id,
          path: '/search',
          costMicrodollars,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        });
        const records = [
          makeRecord(owner.id, firstDate, 1000),
          makeRecord(targetUserId, targetDate, 2000),
        ];

        await db.insert(organization_user_usage).values({
          organization_id: organization.id,
          kilo_user_id: targetUserId,
          usage_date: targetDate,
          limit_type: 'daily',
          microdollar_usage: 100,
        });

        const { promise: lockHeld, resolve: signalLockHeld } = Promise.withResolvers<number>();
        const { promise: holderMayProceed, resolve: allowHolder } = Promise.withResolvers<void>();
        const holder = db.transaction(async tx => {
          await tx.execute(sql`
            SELECT 1 FROM ${organization_user_usage}
            WHERE ${organization_user_usage.organization_id} = ${organization.id}
              AND ${organization_user_usage.kilo_user_id} = ${targetUserId}
              AND ${organization_user_usage.limit_type} = 'daily'
              AND ${organization_user_usage.usage_date} = ${targetDate}
            FOR UPDATE`);
          const backend = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const holderPid = backend.rows[0]?.pid;
          if (holderPid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          signalLockHeld(holderPid);
          await holderMayProceed;
          await tx.execute(
            sql`SELECT 1 FROM ${organizations} WHERE ${organizations.id} = ${organization.id} FOR UPDATE NOWAIT`
          );
          await tx.execute(
            sql`UPDATE ${organizations} SET updated_at = now() WHERE ${organizations.id} = ${organization.id}`
          );
        });
        void holder.catch(() => undefined);
        const holderPid = await lockHeld;

        const batchPromise = recordExaUsageBatch(records);
        void batchPromise.catch(() => undefined);
        let blocked = false;
        try {
          for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
            const waiting = await db.execute(sql`
              SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND ${holderPid} = ANY(pg_blocking_pids(pid))`);
            blocked = waiting.rows.length > 0;
          }
        } finally {
          allowHolder();
        }
        expect(blocked).toBe(true);

        await holder;
        await expect(batchPromise).resolves.toEqual(['recorded', 'recorded']);

        const [chargedOrganization] = await db
          .select({ microdollars_used: organizations.microdollars_used })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(chargedOrganization.microdollars_used).toBe(3000);

        const dailyRows = await db
          .select({
            kiloUserId: organization_user_usage.kilo_user_id,
            usageDate: organization_user_usage.usage_date,
            microdollarUsage: organization_user_usage.microdollar_usage,
          })
          .from(organization_user_usage)
          .where(
            and(
              eq(organization_user_usage.organization_id, organization.id),
              eq(organization_user_usage.limit_type, 'daily')
            )
          );
        expect(
          dailyRows
            .map(row => ({
              kiloUserId: row.kiloUserId,
              usageDate: String(row.usageDate),
              microdollarUsage: Number(row.microdollarUsage),
            }))
            .sort((left, right) =>
              `${left.kiloUserId} ${left.usageDate}`.localeCompare(
                `${right.kiloUserId} ${right.usageDate}`
              )
            )
        ).toEqual(
          [
            { kiloUserId: owner.id, usageDate: firstDate, microdollarUsage: 1000 },
            { kiloUserId: targetUserId, usageDate: targetDate, microdollarUsage: 2100 },
          ].sort((left, right) =>
            `${left.kiloUserId} ${left.usageDate}`.localeCompare(
              `${right.kiloUserId} ${right.usageDate}`
            )
          )
        );
      }
    );

    test('charges a mixed-case organization uuid once per counter row', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization(
        `exa-batch-case-${crypto.randomUUID()}`,
        user.id,
        10_000,
        {
          minimum_balance: 0.008,
          minimum_balance_alert_email: ['billing@example.com'],
        }
      );
      passFixtureOrganizationIds.push(organization.id);
      const scheduleAlert = jest.mocked(
        organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
      );
      scheduleAlert.mockClear();
      const transactionSpy = jest.spyOn(db, 'transaction');
      const occurredAt = new Date().toISOString();
      const makeRecord = (organizationId: string, costMicrodollars: number): ExaUsageRecord => ({
        id: crypto.randomUUID(),
        occurredAt,
        userId: user.id,
        organizationId,
        path: '/search',
        costMicrodollars,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      });

      await expect(
        recordExaUsageBatch([
          makeRecord(organization.id.toUpperCase(), 1000),
          makeRecord(organization.id, 2000),
        ])
      ).resolves.toEqual(['recorded', 'recorded']);
      expect(transactionSpy).toHaveBeenCalledTimes(1);

      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(
          and(
            eq(exa_monthly_usage.kilo_user_id, user.id),
            eq(exa_monthly_usage.organization_id, organization.id)
          )
        );
      expect(monthlyRows).toHaveLength(1);
      expect(monthlyRows[0]).toMatchObject({
        total_cost_microdollars: 3000,
        total_charged_microdollars: 3000,
        request_count: 2,
      });

      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(chargedOrganization.microdollars_used).toBe(3000);

      expect(scheduleAlert).toHaveBeenCalledTimes(1);
      expect(scheduleAlert).toHaveBeenCalledWith(
        organization.id,
        expect.objectContaining({ crossedMinimumBalance: true })
      );
    });

    test('keeps committed chunks and schedules the crossing alert when a later chunk fails', async () => {
      const owner = await insertTestUser({ id: `a-${crypto.randomUUID()}` });
      const member = await insertTestUser({ id: `z-${crypto.randomUUID()}` });
      const organization = await createTestOrganization(
        `exa-batch-partial-${crypto.randomUUID()}`,
        owner.id,
        10_000,
        {
          minimum_balance: 0.008,
          minimum_balance_alert_email: ['billing@example.com'],
        }
      );
      passFixtureOrganizationIds.push(organization.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const scheduleAlert = jest.mocked(
        organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
      );
      scheduleAlert.mockClear();
      const occurredAt = new Date().toISOString();
      const makeRecord = (userId: string, costMicrodollars: number): ExaUsageRecord => ({
        id: crypto.randomUUID(),
        occurredAt,
        userId,
        organizationId: organization.id,
        path: '/search',
        costMicrodollars,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 10_000_000,
      });
      const records = [makeRecord(owner.id, 4000), makeRecord(member.id, 1000)];

      const realTransaction = db.transaction.bind(db);
      const transactionSpy = jest
        .spyOn(db, 'transaction')
        .mockImplementationOnce(async (run, config) => realTransaction(run, config))
        .mockRejectedValueOnce(new Error('synthetic exa chunk failure'));

      await expect(recordExaUsageBatch(records)).rejects.toThrow('synthetic exa chunk failure');
      expect(transactionSpy).toHaveBeenCalledTimes(2);

      const [chargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(chargedOrganization.microdollars_used).toBe(4000);

      const ledgerRows = await db
        .select({ id: exa_usage_log.id })
        .from(exa_usage_log)
        .where(eq(exa_usage_log.organization_id, organization.id));
      expect(ledgerRows).toHaveLength(1);

      expect(scheduleAlert).toHaveBeenCalledTimes(1);
      expect(scheduleAlert).toHaveBeenCalledWith(
        organization.id,
        expect.objectContaining({ crossedMinimumBalance: true })
      );

      transactionSpy.mockRestore();
      await expect(recordExaUsageBatch(records)).resolves.toEqual(['duplicate', 'recorded']);

      const [rechargedOrganization] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(rechargedOrganization.microdollars_used).toBe(5000);

      const resentLedgerRows = await db
        .select({ id: exa_usage_log.id })
        .from(exa_usage_log)
        .where(eq(exa_usage_log.organization_id, organization.id));
      expect(resentLedgerRows).toHaveLength(2);

      const monthlyRows = await db
        .select()
        .from(exa_monthly_usage)
        .where(eq(exa_monthly_usage.organization_id, organization.id));
      expect(monthlyRows).toHaveLength(2);
      expect(monthlyRows.map(row => row.request_count).sort()).toEqual([1, 1]);
    });

    test('splits mixed-case organization uuids for different members across chunks', async () => {
      const owner = await insertTestUser({ id: `a-${crypto.randomUUID()}` });
      const member = await insertTestUser({ id: `z-${crypto.randomUUID()}` });
      const organization = await createTestOrganization(
        `exa-batch-mixed-case-split-${crypto.randomUUID()}`,
        owner.id,
        10_000
      );
      passFixtureOrganizationIds.push(organization.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const occurredAt = new Date().toISOString();
      const transactionSpy = jest.spyOn(db, 'transaction');
      try {
        await expect(
          recordExaUsageBatch([
            {
              id: crypto.randomUUID(),
              occurredAt,
              userId: owner.id,
              organizationId: organization.id.toUpperCase(),
              path: '/search',
              costMicrodollars: 1000,
              chargedToBalance: true,
              freeAllowanceMicrodollars: 10_000_000,
            },
            {
              id: crypto.randomUUID(),
              occurredAt,
              userId: member.id,
              organizationId: organization.id,
              path: '/search',
              costMicrodollars: 2000,
              chargedToBalance: true,
              freeAllowanceMicrodollars: 10_000_000,
            },
          ])
        ).resolves.toEqual(['recorded', 'recorded']);
        expect(transactionSpy).toHaveBeenCalledTimes(2);
      } finally {
        transactionSpy.mockRestore();
      }
    });

    test('keeps first occurrence winning for a mixed-case duplicate id pushed to a later chunk', async () => {
      const owner = await insertTestUser({ id: `a-${crypto.randomUUID()}` });
      const member = await insertTestUser({ id: `z-${crypto.randomUUID()}` });
      const organization = await createTestOrganization(
        `exa-batch-mixed-case-dup-${crypto.randomUUID()}`,
        owner.id,
        10_000
      );
      passFixtureOrganizationIds.push(organization.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const occurredAt = new Date().toISOString();
      const duplicateId = crypto.randomUUID();
      await expect(
        recordExaUsageBatch([
          {
            id: crypto.randomUUID(),
            occurredAt,
            userId: owner.id,
            organizationId: organization.id,
            path: '/search',
            costMicrodollars: 1000,
            chargedToBalance: true,
            freeAllowanceMicrodollars: 10_000_000,
          },
          {
            id: duplicateId,
            occurredAt,
            userId: member.id,
            organizationId: organization.id,
            path: '/search',
            costMicrodollars: 2000,
            chargedToBalance: true,
            freeAllowanceMicrodollars: 10_000_000,
          },
          {
            id: duplicateId.toUpperCase(),
            occurredAt,
            userId: owner.id,
            organizationId: organization.id,
            path: '/search',
            costMicrodollars: 3000,
            chargedToBalance: true,
            freeAllowanceMicrodollars: 10_000_000,
          },
        ])
      ).resolves.toEqual(['recorded', 'recorded', 'duplicate']);

      const [orgRow] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(orgRow.microdollars_used).toBe(3000);
    });

    test('stops before starting a later chunk once deadlineMs has elapsed', async () => {
      const owner = await insertTestUser({ id: `a-${crypto.randomUUID()}` });
      const member = await insertTestUser({ id: `z-${crypto.randomUUID()}` });
      const organization = await createTestOrganization(
        `exa-batch-deadline-${crypto.randomUUID()}`,
        owner.id,
        10_000,
        {
          minimum_balance: 0.008,
          minimum_balance_alert_email: ['billing@example.com'],
        }
      );
      passFixtureOrganizationIds.push(organization.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const scheduleAlert = jest.mocked(
        organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
      );
      scheduleAlert.mockClear();
      const occurredAt = new Date().toISOString();
      const records: ExaUsageRecord[] = [
        {
          id: crypto.randomUUID(),
          occurredAt,
          userId: owner.id,
          organizationId: organization.id,
          path: '/search',
          costMicrodollars: 4000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        },
        {
          id: crypto.randomUUID(),
          occurredAt,
          userId: member.id,
          organizationId: organization.id,
          path: '/search',
          costMicrodollars: 1000,
          chargedToBalance: true,
          freeAllowanceMicrodollars: 10_000_000,
        },
      ];

      let now = 1_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const realTransaction = db.transaction.bind(db);
      const transactionSpy = jest
        .spyOn(db, 'transaction')
        .mockImplementation(async (run, config) => {
          const result = await realTransaction(run, config);
          now += 2_000;
          return result;
        });

      try {
        await expect(recordExaUsageBatch(records, { deadlineMs: 1_500 })).rejects.toThrow(
          'Exa usage batch deadline exceeded'
        );
        expect(transactionSpy).toHaveBeenCalledTimes(1);
      } finally {
        transactionSpy.mockRestore();
        nowSpy.mockRestore();
      }

      const [orgRow] = await db
        .select({ microdollars_used: organizations.microdollars_used })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(orgRow.microdollars_used).toBe(4000);
      expect(scheduleAlert).toHaveBeenCalledTimes(1);
    });

    test('does not collapse years 0000-0099 into the 1900s when partitioning UTC days', async () => {
      const transaction = jest.fn(async () => undefined);
      const fromDb = { transaction } as unknown as typeof db;
      const organizationId = crypto.randomUUID();
      const userId = `a-${crypto.randomUUID()}`;

      await recordExaUsageBatch(
        [
          {
            id: crypto.randomUUID(),
            occurredAt: '0050-01-01T00:00:00.000Z',
            userId,
            organizationId,
            path: '/search',
            costMicrodollars: 1000,
            chargedToBalance: true,
            freeAllowanceMicrodollars: 10_000_000,
          },
          {
            id: crypto.randomUUID(),
            occurredAt: '1950-01-01T00:00:00.000Z',
            userId,
            organizationId,
            path: '/search',
            costMicrodollars: 2000,
            chargedToBalance: true,
            freeAllowanceMicrodollars: 10_000_000,
          },
        ],
        { fromDb }
      );

      expect(transaction).toHaveBeenCalledTimes(2);
    });
  });
});
