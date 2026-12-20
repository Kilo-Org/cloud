import {
  credit_transactions,
  kilo_pass_org_agreements,
  kilo_pass_org_allocation_plan_rows,
  kilo_pass_org_allocation_plans,
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_qualifying_spend_events,
  organizations,
} from '@kilocode/db/schema';
import { KiloPassOrgBonusMode, KiloPassOrgIssuanceKind } from '@kilocode/db/schema-types';
import type { OrganizationTransaction } from './organization-usage';
import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  emptyOrganizationUsageResult,
  mutateOrganizationUsage,
  type OrganizationUsageMutationResult,
} from './organization-usage';
import { recordRefundDebtRepayment } from '@kilocode/db/credit-refund-repayments';

export type OrganizationConsumptionSource = 'ai-gateway' | 'exa' | 'enkrypt-guardrail' | 'compute';

export type RecordOrganizationConsumptionInput = {
  organizationId: string;
  kiloUserId: string;
  amountMicrodollars: number;
  occurredAt: string;
  source: OrganizationConsumptionSource;
  sourceId: string;
};

export type OrganizationConsumptionResult = {
  recorded: boolean;
  organizationUsage: OrganizationUsageMutationResult;
};

function sourceIdentity(input: RecordOrganizationConsumptionInput): string {
  return `kpo:consumption:${input.source}:${input.sourceId}`;
}

/**
 * Records normal organization usage for every charge. When the organization is a
 * current or planned Kilo Pass allocation container, it also writes an idempotent
 * qualifying debit. `credit_category` is the durable source identity because
 * credit_transactions has no source-record foreign key. Its existing uniqueness
 * index is scoped to the acting user and category, so source IDs must be globally
 * stable for their source system.
 */
export async function recordOrganizationConsumption(
  tx: OrganizationTransaction,
  input: RecordOrganizationConsumptionInput
): Promise<OrganizationConsumptionResult> {
  if (!Number.isSafeInteger(input.amountMicrodollars) || input.amountMicrodollars <= 0) {
    return { recorded: false, organizationUsage: emptyOrganizationUsageResult() };
  }

  const agreementProbe = await tx.execute<{ has_kilo_pass_agreement: boolean }>(sql`
    SELECT (
      EXISTS (
        SELECT 1
        FROM ${kilo_pass_org_agreements}
        WHERE ${kilo_pass_org_agreements.parent_organization_id} = ${input.organizationId}
          AND ${kilo_pass_org_agreements.state} <> 'ended'
      )
      OR EXISTS (
        SELECT 1
        FROM ${kilo_pass_org_allocation_plan_rows}
        INNER JOIN ${kilo_pass_org_allocation_plans}
          ON ${kilo_pass_org_allocation_plans.id} = ${kilo_pass_org_allocation_plan_rows.allocation_plan_id}
        INNER JOIN ${kilo_pass_org_agreements}
          ON ${kilo_pass_org_agreements.id} = ${kilo_pass_org_allocation_plans.agreement_id}
        WHERE ${kilo_pass_org_allocation_plan_rows.allocation_container_organization_id} = ${input.organizationId}
          AND ${kilo_pass_org_allocation_plan_rows.pass_capacity} > 0
          AND ${kilo_pass_org_agreements.state} <> 'ended'
      )
    ) AS has_kilo_pass_agreement
  `);

  if (agreementProbe.rows[0]?.has_kilo_pass_agreement !== true) {
    return {
      recorded: true,
      organizationUsage: await mutateOrganizationUsage(tx, {
        kilo_user_id: input.kiloUserId,
        organization_id: input.organizationId,
        cost: input.amountMicrodollars,
        created_at: input.occurredAt,
      }),
    };
  }

  const identity = sourceIdentity(input);
  const [credit] = await tx
    .insert(credit_transactions)
    .values({
      kilo_user_id: input.kiloUserId,
      organization_id: input.organizationId,
      amount_microdollars: -input.amountMicrodollars,
      is_free: false,
      description: `Organization consumption (${input.source})`,
      credit_category: identity,
      check_category_uniqueness: true,
      created_at: input.occurredAt,
    })
    .onConflictDoNothing()
    .returning({ id: credit_transactions.id });

  // The category uniqueness index makes a replay a no-op for every financial
  // side effect below. Do not infer an existing source from mutable usage rows.
  if (!credit) return { recorded: false, organizationUsage: emptyOrganizationUsageResult() };

  const organizationUsage = await mutateOrganizationUsage(tx, {
    kilo_user_id: input.kiloUserId,
    organization_id: input.organizationId,
    cost: input.amountMicrodollars,
    created_at: input.occurredAt,
  });

  const snapshots = await tx
    .select()
    .from(kilo_pass_org_issuance_snapshots)
    .where(
      and(
        eq(
          kilo_pass_org_issuance_snapshots.allocation_container_organization_id,
          input.organizationId
        ),
        inArray(kilo_pass_org_issuance_snapshots.kind, [
          KiloPassOrgIssuanceKind.Regular,
          KiloPassOrgIssuanceKind.Supplement,
          KiloPassOrgIssuanceKind.Bridge,
        ]),
        lte(kilo_pass_org_issuance_snapshots.qualifying_spend_starts_at, input.occurredAt),
        gt(kilo_pass_org_issuance_snapshots.window_end, input.occurredAt)
      )
    )
    .for('update');

  if (snapshots.length === 0) return { recorded: true, organizationUsage };

  const insertedEvents = await tx
    .insert(kilo_pass_org_qualifying_spend_events)
    .values(
      snapshots.map(snapshot => ({
        issuance_snapshot_id: snapshot.id,
        allocation_container_organization_id: input.organizationId,
        credit_transaction_id: credit.id,
        spent_microdollars: input.amountMicrodollars,
        occurred_at: input.occurredAt,
      }))
    )
    .onConflictDoNothing()
    .returning({
      issuance_snapshot_id: kilo_pass_org_qualifying_spend_events.issuance_snapshot_id,
    });
  if (insertedEvents.length === 0) return { recorded: true, organizationUsage };

  const insertedSnapshotIds = insertedEvents.map(event => event.issuance_snapshot_id);
  const updatedSnapshots = await tx
    .update(kilo_pass_org_issuance_snapshots)
    .set({
      qualifying_spend_microdollars: sql`${kilo_pass_org_issuance_snapshots.qualifying_spend_microdollars} + ${input.amountMicrodollars}`,
    })
    .where(inArray(kilo_pass_org_issuance_snapshots.id, insertedSnapshotIds))
    .returning();
  if (updatedSnapshots.length < insertedSnapshotIds.length) {
    throw new Error('organization pass snapshot disappeared during consumption');
  }

  const insertedSnapshotIdSet = new Set(insertedSnapshotIds);
  const updatedSnapshotById = new Map(
    updatedSnapshots.map(updated => [updated.id, updated] as const)
  );
  const expiredRepairSnapshotIds: string[] = [];
  const expiredAuditRecords: (typeof kilo_pass_org_audit_records.$inferInsert)[] = [];

  for (const snapshot of snapshots) {
    if (!insertedSnapshotIdSet.has(snapshot.id)) continue;
    const updated = updatedSnapshotById.get(snapshot.id);
    if (!updated) throw new Error('organization pass snapshot disappeared during consumption');

    const expired = new Date(updated.window_end) < new Date();
    if (
      updated.bonus_mode !== KiloPassOrgBonusMode.AfterBase ||
      updated.bonus_unlocked_at !== null ||
      updated.qualifying_spend_microdollars < updated.unlock_spend_microdollars
    ) {
      continue;
    }

    if (expired) {
      expiredRepairSnapshotIds.push(updated.id);
      expiredAuditRecords.push({
        agreement_id: updated.agreement_id,
        action: 'bonus_missed_after_expiry',
        reason: 'qualifying_spend_repair',
        after_json: {
          issuanceSnapshotId: updated.id,
          qualifyingSpendMicrodollars: updated.qualifying_spend_microdollars,
        },
        idempotency_key: `kpo:expired-bonus-miss:${updated.id}`,
      });
      continue;
    }

    const [organization] = await tx
      .select({
        microdollarsUsed: organizations.microdollars_used,
        totalMicrodollarsAcquired: organizations.total_microdollars_acquired,
      })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .for('update');
    if (!organization) throw new Error('organization disappeared during bonus unlock');
    const expirationBaseline = Math.min(
      organization.microdollarsUsed,
      organization.totalMicrodollarsAcquired
    );
    const bonusIdentity = `kpo:bonus-unlock:${updated.id}`;
    const [bonus] = await tx
      .insert(credit_transactions)
      .values({
        kilo_user_id: input.kiloUserId,
        organization_id: input.organizationId,
        amount_microdollars: updated.bonus_credit_microdollars,
        is_free: true,
        credit_source: 'promotion',
        description: 'Kilo Pass organization earned bonus',
        credit_category: bonusIdentity,
        check_category_uniqueness: true,
        created_at: input.occurredAt,
        expiry_date: updated.window_end,
        expiration_baseline_microdollars_used: expirationBaseline,
        original_baseline_microdollars_used: organization.microdollarsUsed,
      })
      .onConflictDoNothing()
      .returning({ id: credit_transactions.id });
    if (!bonus)
      throw new Error('organization pass bonus identity already exists without a snapshot unlock');
    await recordRefundDebtRepayment(tx, {
      owner: { type: 'organization', id: input.organizationId },
      transactionId: bonus.id,
      priorAcquired: organization.totalMicrodollarsAcquired,
      priorUsed: organization.microdollarsUsed,
      amountMicrodollars: updated.bonus_credit_microdollars,
    });

    await tx
      .update(organizations)
      .set({
        total_microdollars_acquired: sql`${organizations.total_microdollars_acquired} + ${updated.bonus_credit_microdollars}`,
        microdollars_balance: sql`${organizations.microdollars_balance} + ${updated.bonus_credit_microdollars}`,
        next_credit_expiration_at: sql`COALESCE(LEAST(${organizations.next_credit_expiration_at}, ${updated.window_end}), ${updated.window_end})`,
      })
      .where(eq(organizations.id, input.organizationId));
    await tx
      .update(kilo_pass_org_issuance_snapshots)
      .set({ bonus_unlocked_at: input.occurredAt, bonus_credit_transaction_id: bonus.id })
      .where(
        and(
          eq(kilo_pass_org_issuance_snapshots.id, updated.id),
          isNull(kilo_pass_org_issuance_snapshots.bonus_unlocked_at)
        )
      );
  }

  if (expiredRepairSnapshotIds.length > 0) {
    await tx
      .update(kilo_pass_org_issuance_snapshots)
      .set({ repair_completed_at: input.occurredAt })
      .where(inArray(kilo_pass_org_issuance_snapshots.id, expiredRepairSnapshotIds));
    await tx.insert(kilo_pass_org_audit_records).values(expiredAuditRecords).onConflictDoNothing();
  }

  return { recorded: true, organizationUsage };
}
