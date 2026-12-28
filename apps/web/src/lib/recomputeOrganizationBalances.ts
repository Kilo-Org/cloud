/**
 * Repair tool for reconciling an organization's denormalized balance columns with the ledger.
 *
 * Design choice: this intentionally preserves the user-visible balance (total_acquired - used)
 * and corrects the underlying columns to be internally consistent. When the recomputed
 * microdollars_used (from usage records) differs from the cached value, we adjust
 * total_microdollars_acquired to keep the balance unchanged. If that causes total_acquired
 * to diverge from the credit_transactions sum, we insert a corrective accounting_adjustment
 * transaction to reconcile the *ledger* to match the cached balance — not the other way around.
 *
 * This avoids surprising balance changes for users while still ensuring the org row and
 * credit transaction baselines are self-consistent.
 */
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  credit_transactions,
  microdollar_usage,
  exa_usage_log,
  enkrypt_usage_v2,
  compute_usage_charge,
  type Organization,
} from '@kilocode/db/schema';
import { eq, and, asc, gt, sql } from 'drizzle-orm';
import { type Result, failureResult, successResult } from '@kilocode/web-shared/lib/maybe-result';
import { ORGANIZATION_CREDIT_ACTOR } from '@kilocode/db/credit-expiration';
import { isOrganizationConsumptionCreditCategory } from '@kilocode/worker-utils/organization-consumption';
import {
  applyBalanceRepair,
  computeBalanceRepair,
  mergeSortedByCreatedAt,
} from '@/lib/user/recompute-balances';

type OrganizationBalanceUpdates = {
  org: Pick<
    Organization,
    'id' | 'updated_at' | 'microdollars_used' | 'total_microdollars_acquired'
  >;
  org_update: Pick<
    Organization,
    'microdollars_used' | 'total_microdollars_acquired' | 'microdollars_balance'
  >;
  accounting_error_mUsd: number;
  updatesForOriginalBaseline: { id: string; baseline: number; db: number | null }[];
  updatesForExpirationBaseline: { id: string; baseline: number; db: number | null }[];
};

export type OrganizationBalanceSnapshot = Pick<
  Organization,
  'id' | 'updated_at' | 'microdollars_used' | 'total_microdollars_acquired'
>;

export async function recomputeOrganizationBalances(args: {
  organizationId: string;
  organization?: OrganizationBalanceSnapshot & Pick<Organization, 'organization_numeric_id'>;
  dryRun?: boolean;
}): Promise<Result<OrganizationBalanceUpdates, string>> {
  const org =
    args.organization ??
    (await db.query.organizations.findFirst({
      where: eq(organizations.id, args.organizationId),
      columns: {
        id: true,
        organization_numeric_id: true,
        updated_at: true,
        microdollars_used: true,
        total_microdollars_acquired: true,
      },
    }));

  if (!org) return failureResult('Organization not found');

  const enkryptOrganizationNumericIdCondition =
    org.organization_numeric_id === null
      ? sql`false`
      : eq(enkrypt_usage_v2.organization_numeric_id, org.organization_numeric_id);

  // Fetch the five independent per-organization history queries concurrently.
  const [llmUsage, exaUsage, enkryptUsage, computeUsage, creditTransactions] = await Promise.all([
    db
      .select({
        cost: microdollar_usage.cost,
        created_at: microdollar_usage.created_at,
      })
      .from(microdollar_usage)
      .where(
        and(
          eq(microdollar_usage.organization_id, args.organizationId),
          gt(microdollar_usage.cost, 0)
        )
      )
      .orderBy(asc(microdollar_usage.created_at)),

    // Per-request Exa charges for this org. Using the log instead of the
    // monthly aggregate so each charge is interleaved chronologically with LLM
    // usage — required for correct credit-expiration baselines.
    db
      .select({
        cost: exa_usage_log.cost_microdollars,
        created_at: exa_usage_log.created_at,
      })
      .from(exa_usage_log)
      .where(
        and(
          eq(exa_usage_log.organization_id, args.organizationId),
          eq(exa_usage_log.charged_to_balance, true)
        )
      )
      .orderBy(asc(exa_usage_log.created_at)),

    db
      .select({
        cost: enkrypt_usage_v2.charged_microdollars,
        created_at: enkrypt_usage_v2.created_at,
      })
      .from(enkrypt_usage_v2)
      .where(
        and(enkryptOrganizationNumericIdCondition, gt(enkrypt_usage_v2.charged_microdollars, 0))
      )
      .orderBy(asc(enkrypt_usage_v2.created_at)),

    db
      .select({
        cost: compute_usage_charge.amount_microdollars,
        created_at: compute_usage_charge.created_at,
      })
      .from(compute_usage_charge)
      .where(
        and(
          eq(compute_usage_charge.organization_id, args.organizationId),
          gt(compute_usage_charge.amount_microdollars, 0)
        )
      )
      .orderBy(asc(compute_usage_charge.created_at)),

    db
      .select({
        id: credit_transactions.id,
        created_at: credit_transactions.created_at,
        expiry_date: credit_transactions.expiry_date,
        amount_microdollars: credit_transactions.amount_microdollars,
        original_baseline_microdollars_used:
          credit_transactions.original_baseline_microdollars_used,
        expiration_baseline_microdollars_used:
          credit_transactions.expiration_baseline_microdollars_used,
        description: credit_transactions.description,
        is_free: credit_transactions.is_free,
        original_transaction_id: credit_transactions.original_transaction_id,
        consumed_microdollars: credit_transactions.consumed_microdollars,
        retired_microdollars: credit_transactions.retired_microdollars,
        credit_source: credit_transactions.credit_source,
        source_transaction_id: credit_transactions.source_transaction_id,
        paid_credit_policy: credit_transactions.paid_credit_policy,
        credit_category: credit_transactions.credit_category,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, args.organizationId))
      .orderBy(asc(credit_transactions.created_at)),
  ]);

  const orgSnapshot: OrganizationBalanceSnapshot = {
    id: org.id,
    updated_at: org.updated_at,
    microdollars_used: org.microdollars_used,
    total_microdollars_acquired: org.total_microdollars_acquired,
  };

  const usageRecords = mergeSortedByCreatedAt(llmUsage, exaUsage, enkryptUsage, computeUsage);

  const repair = computeBalanceRepair({
    owner: orgSnapshot,
    usageRecords,
    creditTransactions,
    expirationActor: ORGANIZATION_CREDIT_ACTOR,
    // Kilo Pass consumption debits mirror usage already counted in microdollars_used and never
    // change total_microdollars_acquired, so they are not acquired credit.
    includeInAcquiredTotal: txn =>
      !(
        txn.amount_microdollars < 0 && isOrganizationConsumptionCreditCategory(txn.credit_category)
      ),
  });

  const updates: OrganizationBalanceUpdates = {
    org: orgSnapshot,
    org_update: {
      microdollars_used: repair.new_microdollars_used,
      total_microdollars_acquired: repair.new_total_microdollars_acquired,
      microdollars_balance: repair.new_total_microdollars_acquired - repair.new_microdollars_used,
    },
    accounting_error_mUsd: repair.accounting_error_mUsd,
    updatesForOriginalBaseline: repair.updatesForOriginalBaseline,
    updatesForExpirationBaseline: repair.updatesForExpirationBaseline,
  };

  if (!args.dryRun) {
    const success = await applyOrganizationBalanceUpdates(updates);
    if (!success)
      return failureResult('Organization was modified during recomputation - retry later');
  }

  return successResult(updates);
}

async function applyOrganizationBalanceUpdates(
  updates: OrganizationBalanceUpdates
): Promise<boolean> {
  const { org, org_update } = updates;
  return await applyBalanceRepair({
    repair: {
      accounting_error_mUsd: updates.accounting_error_mUsd,
      new_microdollars_used: org_update.microdollars_used,
      new_total_microdollars_acquired: org_update.total_microdollars_acquired,
      updatesForOriginalBaseline: updates.updatesForOriginalBaseline,
      updatesForExpirationBaseline: updates.updatesForExpirationBaseline,
    },
    updateOwner: tx =>
      tx
        .update(organizations)
        .set(org_update)
        .where(
          and(
            eq(organizations.id, org.id),
            eq(organizations.updated_at, org.updated_at),
            eq(organizations.microdollars_used, org.microdollars_used),
            eq(organizations.total_microdollars_acquired, org.total_microdollars_acquired)
          )
        ),
    accountingAdjustmentOwner: {
      kilo_user_id: ORGANIZATION_CREDIT_ACTOR,
      organization_id: org.id,
    },
  });
}
