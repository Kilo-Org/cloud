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
import {
  and,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  sql,
  type SQL,
  type SQLChunk,
  type SQLWrapper,
} from 'drizzle-orm';
import {
  emptyOrganizationUsageResult,
  organizationUsageBalanceUpdateCte,
  organizationUsageMemberCte,
  organizationUsageResultFromBalanceRow,
  type OrganizationBalanceRow,
  type OrganizationUsageMutationResult,
  type OrganizationUsageMutationTarget,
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

type OrganizationConsumptionMutationRow = OrganizationBalanceRow & {
  recorded: boolean;
  has_kilo_pass_agreement: boolean;
  credit_transaction_id: string | null;
  organization_row_exists: boolean;
};

type UpdatedSnapshotSpendRow = {
  id: string;
  agreement_id: string;
  window_end: string;
  bonus_mode: KiloPassOrgBonusMode;
  bonus_unlocked_at: string | null;
  qualifying_spend_microdollars: bigint | number | string;
  unlock_spend_microdollars: bigint | number | string;
  bonus_credit_microdollars: bigint | number | string;
};

export const ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX = 'kpo:consumption:';

export const ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_LIKE_PATTERN = `${ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX}%`;

export function isOrganizationConsumptionCreditCategory(
  creditCategory: string | null | undefined
): boolean {
  return creditCategory?.startsWith(ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX) ?? false;
}

export function excludeOrganizationConsumptionTransactionsSql(
  creditCategory: SQLWrapper = sql`credit_category`
): SQL {
  return sql`(${creditCategory} is null or ${creditCategory} not like ${ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_LIKE_PATTERN})`;
}

function sourceIdentity(input: RecordOrganizationConsumptionInput): string {
  return `${ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX}${input.source}:${input.sourceId}`;
}

function sqlIdList(ids: string[]): SQL {
  return sql.join(
    ids.map(id => sql`${id}`),
    sql`, `
  );
}

type SqlChunkPart = SQL | string | number;

function composeSql(parts: SqlChunkPart[]): SQL {
  return sql.join(parts as SQLChunk[]);
}

const sourceDescriptions: Record<OrganizationConsumptionSource, string> = {
  'ai-gateway': 'Organization consumption (ai-gateway)',
  exa: 'Organization consumption (exa)',
  'enkrypt-guardrail': 'Organization consumption (enkrypt-guardrail)',
  compute: 'Organization consumption (compute)',
};

const applyChargePredicate = sql`EXISTS (SELECT 1 FROM apply_charge WHERE should_apply)`;

const consumptionQueryStart = sql`WITH agreement_probe AS (
  SELECT (
    EXISTS (
      SELECT 1
      FROM ${kilo_pass_org_agreements}
      WHERE ${kilo_pass_org_agreements.parent_organization_id} = `;
const consumptionAfterParentOrganization = sql`
        AND ${kilo_pass_org_agreements.state} <> 'ended'
    )
    OR EXISTS (
      SELECT 1
      FROM ${kilo_pass_org_allocation_plan_rows}
      INNER JOIN ${kilo_pass_org_allocation_plans}
        ON ${kilo_pass_org_allocation_plans.id} = ${kilo_pass_org_allocation_plan_rows.allocation_plan_id}
      INNER JOIN ${kilo_pass_org_agreements}
        ON ${kilo_pass_org_agreements.id} = ${kilo_pass_org_allocation_plans.agreement_id}
      WHERE ${kilo_pass_org_allocation_plan_rows.allocation_container_organization_id} = `;
const consumptionAfterContainerOrganization = sql`
        AND ${kilo_pass_org_allocation_plan_rows.pass_capacity} > 0
        AND ${kilo_pass_org_agreements.state} <> 'ended'
    )
  ) AS has_kilo_pass_agreement
),
consumption_credit AS (
  INSERT INTO ${credit_transactions} (
    kilo_user_id,
    organization_id,
    amount_microdollars,
    is_free,
    description,
    credit_category,
    check_category_uniqueness,
    created_at
  )
  SELECT
    `;
const consumptionComma = sql`,
    `;
const consumptionAfterCreditAmount = sql`,
    false,
    `;
const consumptionAfterDescription = sql`,
    `;
const consumptionAfterCategory = sql`,
    true,
    `;
const consumptionAfterCredit = sql`
  FROM agreement_probe
  WHERE agreement_probe.has_kilo_pass_agreement
  ON CONFLICT DO NOTHING
  RETURNING ${credit_transactions.id} AS id
),
apply_charge AS (
  SELECT
    agreement_probe.has_kilo_pass_agreement,
    (
      NOT agreement_probe.has_kilo_pass_agreement
      OR EXISTS (SELECT 1 FROM consumption_credit)
    ) AS should_apply
  FROM agreement_probe
),
`;
const consumptionBetweenCtes = sql`,
`;
const consumptionQueryEnd = sql`
    SELECT
      apply_charge.should_apply AS recorded,
      apply_charge.has_kilo_pass_agreement,
      consumption_credit.id AS credit_transaction_id,
      (updated_organization.new_microdollars_used IS NOT NULL) AS organization_row_exists,
      updated_organization.total_microdollars_acquired,
      updated_organization.previous_microdollars_used,
      updated_organization.new_microdollars_used,
      updated_organization.settings,
      updated_organization.auto_top_up_enabled
    FROM apply_charge
    LEFT JOIN consumption_credit ON true
    LEFT JOIN updated_organization ON true
  `;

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

  const usage: OrganizationUsageMutationTarget = {
    kilo_user_id: input.kiloUserId,
    organization_id: input.organizationId,
    cost: input.amountMicrodollars,
    created_at: input.occurredAt,
  };
  const identity = sourceIdentity(input);

  const mutationResult = await tx.execute<OrganizationConsumptionMutationRow>(
    composeSql([
      consumptionQueryStart,
      input.organizationId,
      consumptionAfterParentOrganization,
      input.organizationId,
      consumptionAfterContainerOrganization,
      input.kiloUserId,
      consumptionComma,
      input.organizationId,
      consumptionComma,
      -input.amountMicrodollars,
      consumptionAfterCreditAmount,
      sourceDescriptions[input.source],
      consumptionAfterDescription,
      identity,
      consumptionAfterCategory,
      input.occurredAt,
      consumptionAfterCredit,
      organizationUsageMemberCte(usage, applyChargePredicate),
      consumptionBetweenCtes,
      organizationUsageBalanceUpdateCte(usage, applyChargePredicate),
      consumptionQueryEnd,
    ])
  );

  const mutationRow = mutationResult.rows[0];
  if (mutationRow?.recorded !== true) {
    return { recorded: false, organizationUsage: emptyOrganizationUsageResult() };
  }

  const organizationUsage = organizationUsageResultFromBalanceRow(
    usage,
    mutationRow.organization_row_exists ? mutationRow : undefined
  );

  // The category uniqueness index makes a replay a no-op for every financial
  // side effect below. Do not infer an existing source from mutable usage rows.
  if (!mutationRow.credit_transaction_id) {
    return { recorded: true, organizationUsage };
  }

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

  if (snapshots.length > 0) {
    const spendResult = await tx.execute<UpdatedSnapshotSpendRow>(sql`
      WITH inserted_events AS (
        INSERT INTO ${kilo_pass_org_qualifying_spend_events} (
          issuance_snapshot_id,
          allocation_container_organization_id,
          credit_transaction_id,
          spent_microdollars,
          occurred_at
        )
        SELECT
          ${kilo_pass_org_issuance_snapshots.id},
          ${input.organizationId},
          ${mutationRow.credit_transaction_id},
          ${input.amountMicrodollars},
          ${input.occurredAt}
        FROM ${kilo_pass_org_issuance_snapshots}
        WHERE ${kilo_pass_org_issuance_snapshots.id} IN (${sqlIdList(snapshots.map(snapshot => snapshot.id))})
        ON CONFLICT DO NOTHING
        RETURNING issuance_snapshot_id
      )
      UPDATE ${kilo_pass_org_issuance_snapshots}
      SET
        qualifying_spend_microdollars = ${kilo_pass_org_issuance_snapshots.qualifying_spend_microdollars} + ${input.amountMicrodollars}
      FROM inserted_events
      WHERE ${kilo_pass_org_issuance_snapshots.id} = inserted_events.issuance_snapshot_id
      RETURNING
        ${kilo_pass_org_issuance_snapshots.id},
        ${kilo_pass_org_issuance_snapshots.agreement_id},
        ${kilo_pass_org_issuance_snapshots.window_end},
        ${kilo_pass_org_issuance_snapshots.bonus_mode},
        ${kilo_pass_org_issuance_snapshots.bonus_unlocked_at},
        ${kilo_pass_org_issuance_snapshots.qualifying_spend_microdollars},
        ${kilo_pass_org_issuance_snapshots.unlock_spend_microdollars},
        ${kilo_pass_org_issuance_snapshots.bonus_credit_microdollars}
    `);

    const updatedById = new Map(
      spendResult.rows.map(row => [
        row.id,
        {
          ...row,
          qualifying_spend_microdollars: Number(row.qualifying_spend_microdollars),
          unlock_spend_microdollars: Number(row.unlock_spend_microdollars),
          bonus_credit_microdollars: Number(row.bonus_credit_microdollars),
        },
      ])
    );

    // UPDATE ... FROM ... RETURNING does not preserve the order of `snapshots`,
    // and bonus unlocks sequence through the organization balance. Walk the
    // locked snapshots in their original order and check expiry as each one is
    // reached, so a slow earlier unlock cannot grant an already-expired bonus.
    const expired: UpdatedSnapshotSpendRow[] = [];
    for (const snapshot of snapshots) {
      const updated = updatedById.get(snapshot.id);
      if (
        !updated ||
        updated.bonus_mode !== KiloPassOrgBonusMode.AfterBase ||
        updated.bonus_unlocked_at !== null ||
        updated.qualifying_spend_microdollars < updated.unlock_spend_microdollars
      ) {
        continue;
      }
      if (new Date(updated.window_end) < new Date()) {
        expired.push(updated);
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
        throw new Error(
          'organization pass bonus identity already exists without a snapshot unlock'
        );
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

    if (expired.length > 0) {
      await tx.execute(sql`
        WITH repaired AS (
          UPDATE ${kilo_pass_org_issuance_snapshots}
          SET repair_completed_at = ${input.occurredAt}
          WHERE ${kilo_pass_org_issuance_snapshots.id} IN (${sqlIdList(expired.map(snapshot => snapshot.id))})
          RETURNING
            ${kilo_pass_org_issuance_snapshots.id},
            ${kilo_pass_org_issuance_snapshots.agreement_id},
            ${kilo_pass_org_issuance_snapshots.qualifying_spend_microdollars}
        )
        INSERT INTO ${kilo_pass_org_audit_records} (
          agreement_id,
          action,
          reason,
          after_json,
          idempotency_key
        )
        SELECT
          repaired.agreement_id,
          'bonus_missed_after_expiry',
          'qualifying_spend_repair',
          jsonb_build_object(
            'issuanceSnapshotId', repaired.id,
            'qualifyingSpendMicrodollars', repaired.qualifying_spend_microdollars
          ),
          ${'kpo:expired-bonus-miss:'} || repaired.id
        FROM repaired
        ON CONFLICT DO NOTHING
      `);
    }
  }

  return { recorded: true, organizationUsage };
}
