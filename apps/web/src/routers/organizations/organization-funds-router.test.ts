import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { organizationFundsRouter } from './organization-funds-router';
import { db, Client } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  credit_transactions,
  organization_audit_logs,
  organization_memberships,
} from '@kilocode/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createOrganization,
  addUserToOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { hasOrganizationEverPaid } from '@kilocode/web-shared/lib/creditTransactions';
import type { User, Organization } from '@kilocode/db/schema';
import * as creditExpiration from '@kilocode/web-shared/lib/creditExpiration';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ funds: organizationFundsRouter }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/creditExpiration', () => ({
  __esModule: true,
  ...jest.requireActual('@kilocode/web-shared/lib/creditExpiration'),
}));

let ownerUser: User;
let memberUser: User;
let parentOrg: Organization;
let childA: Organization;
let childB: Organization;
let unrelatedOrg: Organization;

async function setChildOf(childId: string, parentId: string) {
  await db
    .update(organizations)
    .set({ parent_organization_id: parentId })
    .where(eq(organizations.id, childId));
}

async function setBalance(organizationId: string, acquired: number, used: number) {
  await db
    .update(organizations)
    .set({
      total_microdollars_acquired: acquired,
      microdollars_used: used,
      microdollars_balance: acquired - used,
      next_credit_expiration_at: null,
    })
    .where(eq(organizations.id, organizationId));
}

function balanceOf(org: { total_microdollars_acquired: number; microdollars_used: number }) {
  return org.total_microdollars_acquired - org.microdollars_used;
}

function capturedQueryText(call: unknown[]) {
  const first = call[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object' && 'text' in first) {
    return String((first as { text?: unknown }).text ?? '');
  }
  return '';
}

async function measureQueryCount<T>(action: () => Promise<T>) {
  const querySpy = jest.spyOn(Client.prototype, 'query');
  try {
    querySpy.mockClear();
    const result = await action();
    const statements = (querySpy.mock.calls as unknown as unknown[][]).map(capturedQueryText);
    return { result, queryCount: querySpy.mock.calls.length, statements };
  } finally {
    querySpy.mockRestore();
  }
}

async function getOrg(organizationId: string) {
  const [org] = await db
    .select({
      total_microdollars_acquired: organizations.total_microdollars_acquired,
      microdollars_used: organizations.microdollars_used,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return org;
}

describe('organization funds router', () => {
  beforeAll(async () => {
    ownerUser = await insertTestUser({
      google_user_email: 'funds-owner@example.com',
      google_user_name: 'Funds Owner',
      is_admin: false,
    });

    memberUser = await insertTestUser({
      google_user_email: 'funds-member@example.com',
      google_user_name: 'Funds Member',
      is_admin: false,
    });

    parentOrg = await createOrganization('Funds Parent Org', ownerUser.id);
    childA = await createOrganization('Funds Child A', ownerUser.id);
    childB = await createOrganization('Funds Child B', ownerUser.id);
    unrelatedOrg = await createOrganization('Funds Unrelated Org', ownerUser.id);

    await addUserToOrganization(parentOrg.id, memberUser.id, 'member');

    await setChildOf(childA.id, parentOrg.id);
    await setChildOf(childB.id, parentOrg.id);
  });

  afterAll(async () => {
    const orgIds = [parentOrg.id, childA.id, childB.id, unrelatedOrg.id];
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.organization_id, orgIds));
    await db
      .delete(organization_audit_logs)
      .where(inArray(organization_audit_logs.organization_id, orgIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, orgIds));
    // Children must be removed before the parent (FK onDelete: restrict).
    await db.delete(organizations).where(inArray(organizations.id, [childA.id, childB.id]));
    await db
      .delete(organizations)
      .where(inArray(organizations.id, [parentOrg.id, unrelatedOrg.id]));
  });

  beforeEach(async () => {
    await setBalance(parentOrg.id, 5_000_000, 0);
    await setBalance(childA.id, 0, 0);
    await setBalance(childB.id, 0, 0);
    await setBalance(unrelatedOrg.id, 0, 0);
    const orgIds = [parentOrg.id, childA.id, childB.id, unrelatedOrg.id];
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.organization_id, orgIds));
    await db
      .delete(organization_audit_logs)
      .where(inArray(organization_audit_logs.organization_id, orgIds));
  });

  describe('childBalances', () => {
    it('returns parent balance, child balances, and the expiring-credits flag', async () => {
      await setBalance(childA.id, 3_000_000, 1_000_000);
      const caller = await createCallerForUser(ownerUser.id);

      const result = await caller.organizations.funds.childBalances({
        organizationId: parentOrg.id,
      });

      expect(result.parentBalanceMicrodollars).toBe(5_000_000);
      expect(result.hasExpiringCredits).toBe(false);
      const childAResult = result.children.find(child => child.id === childA.id);
      const childBResult = result.children.find(child => child.id === childB.id);
      expect(childAResult?.balanceMicrodollars).toBe(2_000_000);
      expect(childBResult?.balanceMicrodollars).toBe(0);
      expect(result.children.some(child => child.id === unrelatedOrg.id)).toBe(false);
    });

    it('processes due expirations for children before returning their balance', async () => {
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 2_000_000,
          microdollars_used: 0,
          microdollars_balance: 2_000_000,
          next_credit_expiration_at: past,
        })
        .where(eq(organizations.id, childA.id));
      await db.insert(credit_transactions).values({
        kilo_user_id: 'system',
        is_free: true,
        amount_microdollars: 2_000_000,
        description: 'Expiring grant',
        credit_category: 'organization_custom',
        expiry_date: past,
        organization_id: childA.id,
        original_baseline_microdollars_used: 0,
        expiration_baseline_microdollars_used: 0,
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.funds.childBalances({
        organizationId: parentOrg.id,
      });

      const childAResult = result.children.find(child => child.id === childA.id);
      expect(childAResult?.balanceMicrodollars).toBe(0);

      // Expiry was actually processed: the child's expiry hint is cleared.
      const [updated] = await db
        .select({ next: organizations.next_credit_expiration_at })
        .from(organizations)
        .where(eq(organizations.id, childA.id));
      expect(updated.next).toBeNull();
    });

    it('uses current child usage when consumption commits before expiry reconciliation', async () => {
      const past = '2020-01-01T00:00:00.000Z';
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 2_000_000,
          microdollars_used: 0,
          microdollars_balance: 2_000_000,
          next_credit_expiration_at: past,
        })
        .where(eq(organizations.id, childA.id));
      await db.insert(credit_transactions).values({
        kilo_user_id: ownerUser.id,
        organization_id: childA.id,
        amount_microdollars: 2_000_000,
        is_free: false,
        expiry_date: past,
        expiration_baseline_microdollars_used: 0,
      });
      const reconcileBatch = creditExpiration.processOrganizationExpirationsBatch;
      const interception = jest
        .spyOn(creditExpiration, 'processOrganizationExpirationsBatch')
        .mockImplementationOnce(async (snapshots, now, remainingConflictRetries) => {
          await db
            .update(organizations)
            .set({ microdollars_used: 800_000, microdollars_balance: 1_200_000 })
            .where(eq(organizations.id, childA.id));
          return reconcileBatch(snapshots, now, remainingConflictRetries);
        });
      try {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.organizations.funds.childBalances({
          organizationId: parentOrg.id,
        });
        expect(result.children.find(child => child.id === childA.id)?.balanceMicrodollars).toBe(0);
        expect(await getOrg(childA.id)).toEqual({
          total_microdollars_acquired: 800_000,
          microdollars_used: 800_000,
        });
      } finally {
        interception.mockRestore();
      }
    });

    it('reports hasExpiringCredits when the parent has a future expiry date', async () => {
      const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      await db
        .update(organizations)
        .set({ next_credit_expiration_at: future })
        .where(eq(organizations.id, parentOrg.id));

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.funds.childBalances({
        organizationId: parentOrg.id,
      });

      expect(result.hasExpiringCredits).toBe(true);
    });

    it('clears hasExpiringCredits once a fully consumed parent lot expires', async () => {
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      await db
        .update(organizations)
        .set({
          microdollars_used: 2_000_000,
          microdollars_balance: 3_000_000,
          next_credit_expiration_at: past,
        })
        .where(eq(organizations.id, parentOrg.id));
      await db.insert(credit_transactions).values({
        kilo_user_id: 'system',
        is_free: true,
        amount_microdollars: 1_000_000,
        description: 'Consumed expiring grant',
        credit_category: 'organization_custom',
        expiry_date: past,
        organization_id: parentOrg.id,
        original_baseline_microdollars_used: 0,
        expiration_baseline_microdollars_used: 0,
      });

      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.organizations.funds.childBalances({
        organizationId: parentOrg.id,
      });

      expect(result.parentBalanceMicrodollars).toBe(3_000_000);
      expect(result.hasExpiringCredits).toBe(false);
    });

    it('keeps query count constant as due children grow', async () => {
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const caller = await createCallerForUser(ownerUser.id);
      const prepareDueChildren = async (childIds: string[]) => {
        await setBalance(parentOrg.id, 5_000_000, 0);
        await setBalance(childA.id, 0, 0);
        await setBalance(childB.id, 0, 0);
        await db
          .delete(credit_transactions)
          .where(
            inArray(credit_transactions.organization_id, [parentOrg.id, childA.id, childB.id])
          );
        for (const childId of childIds) {
          await db
            .update(organizations)
            .set({
              total_microdollars_acquired: 2_000_000,
              microdollars_used: 0,
              microdollars_balance: 2_000_000,
              next_credit_expiration_at: past,
            })
            .where(eq(organizations.id, childId));
          await db.insert(credit_transactions).values({
            kilo_user_id: 'system',
            is_free: true,
            amount_microdollars: 2_000_000,
            description: 'Expiring grant',
            credit_category: 'organization_custom',
            expiry_date: past,
            organization_id: childId,
            original_baseline_microdollars_used: 0,
            expiration_baseline_microdollars_used: 0,
          });
        }
      };

      await prepareDueChildren([childA.id]);
      const oneDueChild = await measureQueryCount(() =>
        caller.organizations.funds.childBalances({ organizationId: parentOrg.id })
      );

      await prepareDueChildren([childA.id, childB.id]);
      const twoDueChildren = await measureQueryCount(() =>
        caller.organizations.funds.childBalances({ organizationId: parentOrg.id })
      );

      expect(
        twoDueChildren.result.children.find(child => child.id === childB.id)?.balanceMicrodollars
      ).toBe(0);
      expect(oneDueChild.queryCount).toBeGreaterThan(0);
      expect(twoDueChildren.queryCount).toBe(oneDueChild.queryCount);
    });
  });

  describe('distribute', () => {
    it('moves funds from parent to children and records ledger transactions', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const result = await caller.organizations.funds.distribute({
        organizationId: parentOrg.id,
        allocations: [
          { childOrganizationId: childA.id, amountMicrodollars: 2_000_000 },
          { childOrganizationId: childB.id, amountMicrodollars: 1_000_000 },
        ],
      });

      expect(result.totalMovedMicrodollars).toBe(3_000_000);
      expect(result.childCount).toBe(2);

      expect(balanceOf(await getOrg(parentOrg.id))).toBe(2_000_000);
      expect(balanceOf(await getOrg(childA.id))).toBe(2_000_000);
      expect(balanceOf(await getOrg(childB.id))).toBe(1_000_000);

      const childAIncoming = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, childA.id),
            eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
          )
        );
      expect(childAIncoming).toHaveLength(1);
      expect(childAIncoming[0].amount_microdollars).toBe(2_000_000);
      expect(childAIncoming[0].expiry_date).toBeNull();
      // A transfer is a balance movement, not a purchase: it must not be
      // recorded as paid, or it would fabricate paid provenance downstream.
      expect(childAIncoming[0].is_free).toBe(true);

      const parentOutgoing = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, parentOrg.id),
            eq(credit_transactions.credit_category, 'parent_to_child_transfer_out')
          )
        );
      expect(parentOutgoing).toHaveLength(2);
      const total = parentOutgoing.reduce((sum, tx) => sum + tx.amount_microdollars, 0);
      expect(total).toBe(-3_000_000);

      const parentAuditLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, parentOrg.id),
            eq(organization_audit_logs.action, 'organization.funds.distribute_to_children')
          )
        );
      expect(parentAuditLogs).toHaveLength(1);
    });

    it('does not mark the child or parent as having ever paid', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await caller.organizations.funds.distribute({
        organizationId: parentOrg.id,
        allocations: [{ childOrganizationId: childA.id, amountMicrodollars: 1_000_000 }],
      });

      // Neither org made a purchase; the transfer must not flip the paid gate
      // that gates deployments and notifications.
      expect(await hasOrganizationEverPaid(childA.id)).toBe(false);
      expect(await hasOrganizationEverPaid(parentOrg.id)).toBe(false);
    });

    it('rejects when the total exceeds the available balance', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [{ childOrganizationId: childA.id, amountMicrodollars: 6_000_000 }],
        })
      ).rejects.toThrow('exceeds the available balance');

      // Nothing should have moved.
      expect(balanceOf(await getOrg(parentOrg.id))).toBe(5_000_000);
      expect(balanceOf(await getOrg(childA.id))).toBe(0);
    });

    it('rejects when a target is not a direct child organization', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [{ childOrganizationId: unrelatedOrg.id, amountMicrodollars: 1_000_000 }],
        })
      ).rejects.toThrow('must be direct child organizations');

      expect(balanceOf(await getOrg(parentOrg.id))).toBe(5_000_000);
      expect(balanceOf(await getOrg(unrelatedOrg.id))).toBe(0);
    });

    it('rejects a nonexistent recipient as a bad request', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [
            { childOrganizationId: crypto.randomUUID(), amountMicrodollars: 1_000_000 },
          ],
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'All recipients must be direct child organizations.',
      });
      expect(balanceOf(await getOrg(parentOrg.id))).toBe(5_000_000);
    });

    it('rejects an uppercase recipient UUID as a bad request instead of a missing owner error', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [
            { childOrganizationId: childA.id.toUpperCase(), amountMicrodollars: 1_000_000 },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(balanceOf(await getOrg(parentOrg.id))).toBe(5_000_000);
    });

    it('rejects a foreign recipient while another transaction holds its row lock', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const outcome = await db.transaction(async tx => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, unrelatedOrg.id))
          .for('update');
        return caller.organizations.funds
          .distribute({
            organizationId: parentOrg.id,
            allocations: [{ childOrganizationId: unrelatedOrg.id, amountMicrodollars: 1_000_000 }],
          })
          .catch((error: unknown) => error);
      });

      expect(outcome).toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('distributes expiring lots without changing deadlines or paid cohorts', async () => {
      const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      await setBalance(parentOrg.id, 5_000_000, 1_000_000);
      const [source] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: ownerUser.id,
          organization_id: parentOrg.id,
          amount_microdollars: 5_000_000,
          is_free: false,
          paid_credit_policy: 'one_year',
          credit_source: 'stripe',
          expiry_date: future,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();
      const caller = await createCallerForUser(ownerUser.id);
      await caller.organizations.funds.distribute({
        organizationId: parentOrg.id,
        allocations: [{ childOrganizationId: childA.id, amountMicrodollars: 2_000_000 }],
      });
      expect(balanceOf(await getOrg(parentOrg.id))).toBe(2_000_000);
      expect(balanceOf(await getOrg(childA.id))).toBe(2_000_000);
      const [incoming] = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, childA.id),
            eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
          )
        );
      expect(new Date(incoming.expiry_date ?? '').toISOString()).toBe(future);
      expect(incoming).toMatchObject({
        source_transaction_id: source.id,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: true,
      });
    });

    it('keeps query count constant as allocations grow', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const reset = async () => {
        await setBalance(parentOrg.id, 5_000_000, 0);
        await setBalance(childA.id, 0, 0);
        await setBalance(childB.id, 0, 0);
        await db
          .delete(credit_transactions)
          .where(
            inArray(credit_transactions.organization_id, [parentOrg.id, childA.id, childB.id])
          );
        await db
          .delete(organization_audit_logs)
          .where(
            inArray(organization_audit_logs.organization_id, [parentOrg.id, childA.id, childB.id])
          );
      };

      await reset();
      const oneAllocation = await measureQueryCount(() =>
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [{ childOrganizationId: childA.id, amountMicrodollars: 1_000_000 }],
        })
      );

      await reset();
      const twoAllocations = await measureQueryCount(() =>
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [
            { childOrganizationId: childA.id, amountMicrodollars: 1_000_000 },
            { childOrganizationId: childB.id, amountMicrodollars: 1_000_000 },
          ],
        })
      );

      expect(twoAllocations.result.childCount).toBe(2);
      expect(oneAllocation.queryCount).toBeGreaterThan(0);
      expect(twoAllocations.queryCount).toBe(oneAllocation.queryCount);
    });

    it('locks organizations and scans expiring lots once per distribution', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const { result, statements } = await measureQueryCount(() =>
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [
            { childOrganizationId: childA.id, amountMicrodollars: 1_000_000 },
            { childOrganizationId: childB.id, amountMicrodollars: 1_000_000 },
          ],
        })
      );

      expect(result.childCount).toBe(2);
      const ownerLocks = statements.filter(
        statement =>
          /select\b/i.test(statement) &&
          /from\s+"organizations"/i.test(statement) &&
          /for no key update/i.test(statement)
      );
      expect(ownerLocks).toHaveLength(1);
      const expiringLotScans = statements.filter(
        statement =>
          /from\s+"credit_transactions"/i.test(statement) &&
          /"reconcile_expiration_closures"/i.test(statement) &&
          /"credit_transactions"\."expiry_date"\s+is not null/i.test(statement)
      );
      expect(expiringLotScans).toHaveLength(1);
    });
  });

  describe('role matrix', () => {
    it('rejects member for every funds procedure', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.organizations.funds.childBalances({ organizationId: parentOrg.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      await expect(
        caller.organizations.funds.distribute({
          organizationId: parentOrg.id,
          allocations: [{ childOrganizationId: childA.id, amountMicrodollars: 1_000_000 }],
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });
  });
});
