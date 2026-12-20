import 'server-only';

import { addDays, addHours } from 'date-fns';
import { and, asc, eq, inArray, lte, sql, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import { maybePerformAutoTopUp } from '@kilocode/web-shared/lib/autoTopUp';
import {
  reconcileCreditExpirationsInTransaction,
  type DrizzleTransaction,
} from '@kilocode/db/credit-expiration';
import { getCodingPlanPrice } from '@/lib/coding-plans/pricing';
import { CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL } from '@/lib/coding-plans/inventory-credential-encryption';
import { getEffectiveKiloPassThreshold } from '@kilocode/web-shared/lib/kilo-pass/threshold';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  byok_api_keys,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  coding_plan_terms,
  credit_transactions,
  kilocode_users,
} from '@kilocode/db/schema';
import type * as schema from '@kilocode/db/schema';

const logInfo = sentryLogger('coding-plans-billing-cron', 'info');
const logError = sentryLogger('coding-plans-billing-cron', 'error');
const BILLING_LIFECYCLE_SWEEP_LIMIT = 1_000;
const BILLING_LIFECYCLE_CHUNK_SIZE = 100;

function idExclusionCondition(ids: ReadonlySet<string>): SQL {
  const idList = [...ids];
  if (idList.length === 0) return sql``;
  return sql`AND id NOT IN (${sql.join(
    idList.map(id => sql`${id}::uuid`),
    sql`, `
  )})`;
}

export type CodingPlanCronSummary = {
  renewals: number;
  renewals_skipped_duplicate: number;
  canceled_at_period_end: number;
  canceled_insufficient_balance: number;
  past_due_started: number;
  auto_top_up_triggered: number;
  errors: number;
};

type RenewalResult = 'renewed' | 'duplicate' | 'past_due_started' | 'waiting' | 'terminated';

function emptySummary(): CodingPlanCronSummary {
  return {
    renewals: 0,
    renewals_skipped_duplicate: 0,
    canceled_at_period_end: 0,
    canceled_insufficient_balance: 0,
    past_due_started: 0,
    auto_top_up_triggered: 0,
    errors: 0,
  };
}

export async function runCodingPlanBillingLifecycleCron(
  database: PostgresJsDatabase<typeof schema>
): Promise<CodingPlanCronSummary> {
  const summary = emptySummary();
  const nowIso = new Date().toISOString();

  try {
    await sweepCancelAtPeriodEnd(database, nowIso, summary);
  } catch (error) {
    summary.errors++;
    logError('Cancel-at-period-end sweep failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  try {
    await sweepRenewals(database, nowIso, summary);
  } catch (error) {
    summary.errors++;
    logError('Renewal sweep failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logInfo('Coding plan billing cron completed', summary);
  return summary;
}

type CanceledSubscriptionRow = {
  id: string;
  installed_byok_key_id: string | null;
  key_inventory_id: string | null;
};

async function cancelDueSubscriptionsChunk(
  tx: DrizzleTransaction,
  nowIso: string,
  limit: number,
  excludedIds: ReadonlySet<string>
): Promise<CanceledSubscriptionRow[]> {
  const { rows } = await tx.execute<CanceledSubscriptionRow>(sql`
    WITH claimed AS MATERIALIZED (
      SELECT id, installed_byok_key_id, key_inventory_id
      FROM coding_plan_subscriptions
      WHERE status = 'active'
        AND cancel_at_period_end = true
        AND current_period_end <= ${nowIso}
        ${idExclusionCondition(excludedIds)}
      ORDER BY current_period_end ASC, id ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE coding_plan_subscriptions AS subscription
    SET status = 'canceled',
        canceled_at = ${nowIso},
        cancellation_reason = 'user_canceled',
        cancel_at_period_end = false,
        installed_byok_key_id = NULL,
        updated_at = now()
    FROM claimed
    WHERE subscription.id = claimed.id
    RETURNING
      subscription.id AS id,
      claimed.installed_byok_key_id AS installed_byok_key_id,
      claimed.key_inventory_id AS key_inventory_id
  `);
  if (rows.length === 0) return [];

  const installedByokKeyIds = rows.flatMap(row =>
    row.installed_byok_key_id ? [row.installed_byok_key_id] : []
  );
  if (installedByokKeyIds.length > 0) {
    await tx
      .delete(byok_api_keys)
      .where(
        and(
          inArray(byok_api_keys.id, installedByokKeyIds),
          eq(byok_api_keys.management_source, 'coding_plan')
        )
      );
  }

  const inventoryIds = rows.flatMap(row => (row.key_inventory_id ? [row.key_inventory_id] : []));
  if (inventoryIds.length > 0) {
    await tx
      .update(coding_plan_key_inventory)
      .set({
        status: 'revocation_pending',
        ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
        revocation_requested_at: nowIso,
      })
      .where(inArray(coding_plan_key_inventory.id, inventoryIds));
  }

  return rows;
}

async function selectCancelDueSubscriptionIds(
  tx: DrizzleTransaction,
  nowIso: string,
  limit: number,
  excludedIds: ReadonlySet<string>
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT id
    FROM coding_plan_subscriptions
    WHERE status = 'active'
      AND cancel_at_period_end = true
      AND current_period_end <= ${nowIso}
      ${idExclusionCondition(excludedIds)}
    ORDER BY current_period_end ASC, id ASC
    LIMIT ${limit}
  `);
  return rows.map(row => row.id);
}

async function sweepCancelAtPeriodEnd(
  database: PostgresJsDatabase<typeof schema>,
  nowIso: string,
  summary: CodingPlanCronSummary
): Promise<void> {
  let scanned = 0;
  const attemptedIds = new Set<string>();
  while (scanned < BILLING_LIFECYCLE_SWEEP_LIMIT) {
    const chunkSize = Math.min(
      BILLING_LIFECYCLE_CHUNK_SIZE,
      BILLING_LIFECYCLE_SWEEP_LIMIT - scanned
    );
    let rows: CanceledSubscriptionRow[];
    try {
      rows = await database.transaction(tx =>
        cancelDueSubscriptionsChunk(tx, nowIso, chunkSize, attemptedIds)
      );
    } catch (error) {
      logError('Failed to cancel coding plan chunk atomically; isolating subscriptions', {
        error: error instanceof Error ? error.message : String(error),
      });
      let candidateIds: string[];
      try {
        candidateIds = await database.transaction(tx =>
          selectCancelDueSubscriptionIds(tx, nowIso, chunkSize, attemptedIds)
        );
      } catch (selectError) {
        summary.errors++;
        logError('Failed to end canceled coding plan access', {
          error: selectError instanceof Error ? selectError.message : String(selectError),
        });
        break;
      }
      if (candidateIds.length === 0) break;
      for (const id of candidateIds) attemptedIds.add(id);
      scanned += candidateIds.length;
      for (const id of candidateIds) {
        try {
          const canceled = await database.transaction(tx =>
            processCodingPlanCancellationAtPeriodEndInTransaction(tx, id, nowIso, {
              skipLocked: true,
            })
          );
          if (canceled) summary.canceled_at_period_end++;
        } catch (rowError) {
          summary.errors++;
          logError('Failed to end canceled coding plan access', {
            subscriptionId: id,
            error: rowError instanceof Error ? rowError.message : String(rowError),
          });
        }
      }
      if (candidateIds.length < chunkSize) break;
      continue;
    }
    if (rows.length === 0) break;
    for (const row of rows) attemptedIds.add(row.id);
    summary.canceled_at_period_end += rows.length;
    scanned += rows.length;
    if (rows.length < chunkSize) break;
  }
}

async function processCodingPlanCancellationAtPeriodEndInTransaction(
  tx: DrizzleTransaction,
  subscriptionId: string,
  nowIso: string,
  options: { skipLocked?: boolean } = {}
): Promise<boolean> {
  const { rows: lockedRows } = await tx.execute<{
    installed_byok_key_id: string | null;
    key_inventory_id: string | null;
  }>(sql`
    SELECT installed_byok_key_id, key_inventory_id
    FROM coding_plan_subscriptions
    WHERE id = ${subscriptionId}
      AND status = 'active'
      AND cancel_at_period_end = true
      AND current_period_end <= ${nowIso}
    ${options.skipLocked ? sql`FOR UPDATE SKIP LOCKED` : sql`FOR UPDATE`}
  `);
  const locked = lockedRows[0];
  if (!locked) return false;

  const result = await tx
    .update(coding_plan_subscriptions)
    .set({
      status: 'canceled',
      canceled_at: nowIso,
      cancellation_reason: 'user_canceled',
      cancel_at_period_end: false,
      installed_byok_key_id: null,
    })
    .where(
      and(
        eq(coding_plan_subscriptions.id, subscriptionId),
        eq(coding_plan_subscriptions.status, 'active'),
        eq(coding_plan_subscriptions.cancel_at_period_end, true),
        lte(coding_plan_subscriptions.current_period_end, nowIso)
      )
    );
  if ((result.rowCount ?? 0) === 0) return false;

  if (locked.installed_byok_key_id) {
    await tx
      .delete(byok_api_keys)
      .where(
        and(
          eq(byok_api_keys.id, locked.installed_byok_key_id),
          eq(byok_api_keys.management_source, 'coding_plan')
        )
      );
  }
  if (locked.key_inventory_id) {
    await tx
      .update(coding_plan_key_inventory)
      .set({
        status: 'revocation_pending',
        ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
        revocation_requested_at: nowIso,
      })
      .where(eq(coding_plan_key_inventory.id, locked.key_inventory_id));
  }
  return true;
}

export async function processCodingPlanCancellationAtPeriodEnd(
  database: PostgresJsDatabase<typeof schema>,
  subscriptionId: string,
  nowIso: string
): Promise<boolean> {
  return database.transaction(tx =>
    processCodingPlanCancellationAtPeriodEndInTransaction(tx, subscriptionId, nowIso)
  );
}

type ClaimedRenewalRow = {
  id: string;
  user_id: string;
  installed_byok_key_id: string | null;
  key_inventory_id: string | null;
  plan_id: string;
  status: string;
  cost_microdollars: number;
  billing_period_days: number;
  credit_renewal_at: string;
  payment_grace_expires_at: string | null;
};

type LockedRenewalUser = {
  id: string;
  totalMicrodollarsAcquired: number;
  microdollarsUsed: number;
  nextCreditExpirationAt: string | null;
  autoTopUpEnabled: boolean;
  kiloPassThreshold: number | null;
};

type RenewalChunkResult = {
  renewed: number;
  duplicate: number;
  pastDueStarted: number;
  terminated: number;
  bonusUserIds: string[];
  pastDueOutcomes: Array<{ subscriptionId: string; userId: string }>;
};

function emptyRenewalChunkResult(): RenewalChunkResult {
  return {
    renewed: 0,
    duplicate: 0,
    pastDueStarted: 0,
    terminated: 0,
    bonusUserIds: [],
    pastDueOutcomes: [],
  };
}

function mergeRenewalChunkResult(target: RenewalChunkResult, delta: RenewalChunkResult): void {
  target.renewed += delta.renewed;
  target.duplicate += delta.duplicate;
  target.pastDueStarted += delta.pastDueStarted;
  target.terminated += delta.terminated;
  target.bonusUserIds.push(...delta.bonusUserIds);
  target.pastDueOutcomes.push(...delta.pastDueOutcomes);
}

function renewalKeyFor(row: ClaimedRenewalRow): string {
  return `renewal:${row.id}:${row.credit_renewal_at}`;
}

async function processRenewalChunk(
  tx: DrizzleTransaction,
  claimedRows: ClaimedRenewalRow[],
  nowIso: string
): Promise<RenewalChunkResult> {
  const userIds = [...new Set(claimedRows.map(row => row.user_id))];
  const lockedUsers = await tx
    .select({
      id: kilocode_users.id,
      totalMicrodollarsAcquired: kilocode_users.total_microdollars_acquired,
      microdollarsUsed: kilocode_users.microdollars_used,
      nextCreditExpirationAt: kilocode_users.next_credit_expiration_at,
      autoTopUpEnabled: kilocode_users.auto_top_up_enabled,
      kiloPassThreshold: kilocode_users.kilo_pass_threshold,
    })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, userIds))
    .orderBy(asc(kilocode_users.id))
    .for('no key update');

  const usersById = new Map<string, LockedRenewalUser>(
    lockedUsers.map(user => [user.id, { ...user }])
  );

  const now = new Date(nowIso);
  for (const user of usersById.values()) {
    if (user.nextCreditExpirationAt === null || new Date(user.nextCreditExpirationAt) > now) {
      continue;
    }
    const reconciled = await reconcileCreditExpirationsInTransaction(
      { type: 'user', id: user.id },
      tx,
      now,
      { onlyIfDue: true }
    );
    user.totalMicrodollarsAcquired = reconciled.total_microdollars_acquired;
    user.microdollarsUsed = reconciled.microdollars_used;
    user.nextCreditExpirationAt = reconciled.next_credit_expiration_at;
  }

  const renewalKeys = claimedRows.map(renewalKeyFor);
  const existingTerms =
    renewalKeys.length === 0
      ? []
      : await tx
          .select({
            user_id: coding_plan_terms.user_id,
            plan_id: coding_plan_terms.plan_id,
            idempotency_key: coding_plan_terms.idempotency_key,
          })
          .from(coding_plan_terms)
          .where(inArray(coding_plan_terms.idempotency_key, renewalKeys));
  const existingTermKeys = new Set(
    existingTerms.map(term => `${term.user_id}\u0000${term.plan_id}\u0000${term.idempotency_key}`)
  );

  const occurredAt = new Date().toISOString();
  const renewals: Array<{
    row: ClaimedRenewalRow;
    renewalKey: string;
    transactionId: string;
    newPeriodEnd: string;
    originalBaseline: number;
  }> = [];
  const pastDueStarts: Array<{
    row: ClaimedRenewalRow;
    graceExpiresAt: string;
  }> = [];
  const terminations: ClaimedRenewalRow[] = [];
  const userDeltas = new Map<string, number>();
  const result = emptyRenewalChunkResult();

  for (const row of claimedRows) {
    const user = usersById.get(row.user_id);
    if (!user) continue;

    const renewalKey = renewalKeyFor(row);
    const termKey = `${row.user_id}\u0000${row.plan_id}\u0000${renewalKey}`;
    if (existingTermKeys.has(termKey)) {
      result.duplicate++;
      continue;
    }

    const available = user.totalMicrodollarsAcquired - user.microdollarsUsed;
    if (available >= row.cost_microdollars) {
      const originalBaseline = user.microdollarsUsed;
      user.microdollarsUsed += row.cost_microdollars;
      userDeltas.set(user.id, (userDeltas.get(user.id) ?? 0) + row.cost_microdollars);
      const newPeriodEnd = addDays(
        new Date(row.credit_renewal_at),
        row.billing_period_days
      ).toISOString();
      renewals.push({
        row,
        renewalKey,
        transactionId: crypto.randomUUID(),
        newPeriodEnd,
        originalBaseline,
      });
      result.renewed++;
      continue;
    }

    if (row.status === 'active' && user.autoTopUpEnabled) {
      pastDueStarts.push({
        row,
        graceExpiresAt: addHours(new Date(row.credit_renewal_at), 24).toISOString(),
      });
      result.pastDueStarted++;
      result.pastDueOutcomes.push({ subscriptionId: row.id, userId: row.user_id });
      continue;
    }

    if (
      row.status === 'past_due' &&
      row.payment_grace_expires_at &&
      new Date(row.payment_grace_expires_at) > now
    ) {
      continue;
    }

    terminations.push(row);
    result.terminated++;
  }

  if (renewals.length > 0) {
    await tx.insert(credit_transactions).values(
      renewals.map(({ row, renewalKey, transactionId, originalBaseline }) => {
        const plan = getCodingPlanPrice(row.plan_id);
        const renewalDescription = plan
          ? `Coding plan renewal: ${plan.providerName} ${plan.name}`
          : 'Coding plan renewal';
        return {
          id: transactionId,
          kilo_user_id: row.user_id,
          amount_microdollars: -row.cost_microdollars,
          is_free: false,
          description: renewalDescription,
          credit_category: `coding-plan:${renewalKey}`,
          check_category_uniqueness: true,
          original_baseline_microdollars_used: originalBaseline,
          created_at: occurredAt,
        };
      })
    );
    await tx.insert(coding_plan_terms).values(
      renewals.map(({ row, renewalKey, transactionId, newPeriodEnd }) => ({
        subscription_id: row.id,
        user_id: row.user_id,
        plan_id: row.plan_id,
        kind: 'renewal' as const,
        idempotency_key: renewalKey,
        period_start: row.credit_renewal_at,
        period_end: newPeriodEnd,
        cost_microdollars: row.cost_microdollars,
        credit_transaction_id: transactionId,
      }))
    );

    const subscriptionUpdates = renewals.map(({ row, newPeriodEnd }) => ({
      id: row.id,
      period_start: row.credit_renewal_at,
      period_end: newPeriodEnd,
    }));
    await tx.execute(sql`
      UPDATE coding_plan_subscriptions AS subscription
      SET status = 'active',
          current_period_start = update_values.period_start,
          current_period_end = update_values.period_end,
          credit_renewal_at = update_values.period_end,
          past_due_started_at = NULL,
          payment_grace_expires_at = NULL,
          auto_top_up_attempted_for_due = NULL,
          updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(subscriptionUpdates)}::jsonb) AS update_values(
        id uuid,
        period_start timestamptz,
        period_end timestamptz
      )
      WHERE subscription.id = update_values.id
    `);

    const deltas = Array.from(userDeltas, ([id, delta]) => ({ id, delta }));
    const { rows: chargedUsers } = await tx.execute<{ id: string }>(sql`
      UPDATE kilocode_users AS user_account
      SET microdollars_used = microdollars_used + update_values.delta
      FROM jsonb_to_recordset(${JSON.stringify(deltas)}::jsonb) AS update_values(
        id text,
        delta bigint
      )
      WHERE user_account.id = update_values.id
        AND user_account.total_microdollars_acquired - user_account.microdollars_used
          >= update_values.delta
      RETURNING user_account.id
    `);
    if (chargedUsers.length !== deltas.length) {
      throw new Error('Coding plan renewal debit failed balance guard');
    }

    const bonusUserIds = new Set<string>();
    for (const { row } of renewals) {
      const user = usersById.get(row.user_id);
      if (!user) continue;
      const effectiveThreshold = getEffectiveKiloPassThreshold(user.kiloPassThreshold);
      if (effectiveThreshold !== null && user.microdollarsUsed >= effectiveThreshold) {
        bonusUserIds.add(user.id);
      }
    }
    result.bonusUserIds = [...bonusUserIds];
  }

  if (pastDueStarts.length > 0) {
    const updates = pastDueStarts.map(({ row, graceExpiresAt }) => ({
      id: row.id,
      grace_expires_at: graceExpiresAt,
      attempted_for_due: row.credit_renewal_at,
    }));
    await tx.execute(sql`
      UPDATE coding_plan_subscriptions AS subscription
      SET status = 'past_due',
          past_due_started_at = ${nowIso},
          payment_grace_expires_at = update_values.grace_expires_at,
          auto_top_up_attempted_for_due = update_values.attempted_for_due,
          updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id uuid,
        grace_expires_at timestamptz,
        attempted_for_due timestamptz
      )
      WHERE subscription.id = update_values.id
    `);
  }

  if (terminations.length > 0) {
    const updates = terminations.map(row => ({ id: row.id }));
    await tx.execute(sql`
      UPDATE coding_plan_subscriptions AS subscription
      SET status = 'canceled',
          canceled_at = ${nowIso},
          cancellation_reason = 'insufficient_credits',
          installed_byok_key_id = NULL,
          past_due_started_at = NULL,
          payment_grace_expires_at = NULL,
          auto_top_up_attempted_for_due = NULL,
          updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(id uuid)
      WHERE subscription.id = update_values.id
    `);

    const installedByokKeyIds = terminations.flatMap(row =>
      row.installed_byok_key_id ? [row.installed_byok_key_id] : []
    );
    if (installedByokKeyIds.length > 0) {
      await tx
        .delete(byok_api_keys)
        .where(
          and(
            inArray(byok_api_keys.id, installedByokKeyIds),
            eq(byok_api_keys.management_source, 'coding_plan')
          )
        );
    }

    const inventoryIds = terminations.flatMap(row =>
      row.key_inventory_id ? [row.key_inventory_id] : []
    );
    if (inventoryIds.length > 0) {
      await tx
        .update(coding_plan_key_inventory)
        .set({
          status: 'revocation_pending',
          ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
          revocation_requested_at: nowIso,
        })
        .where(inArray(coding_plan_key_inventory.id, inventoryIds));
    }
  }

  return result;
}

async function claimRenewalChunk(
  tx: DrizzleTransaction,
  nowIso: string,
  cursor: { creditRenewalAt: string; id: string } | null,
  limit: number,
  excludedIds: ReadonlySet<string>
): Promise<ClaimedRenewalRow[]> {
  const cursorCondition = cursor
    ? sql`AND (coding_plan_subscriptions.credit_renewal_at, coding_plan_subscriptions.id) > (${cursor.creditRenewalAt}::timestamptz, ${cursor.id}::uuid)`
    : sql``;
  const { rows } = await tx.execute<{
    id: string;
    user_id: string;
    installed_byok_key_id: string | null;
    key_inventory_id: string | null;
    plan_id: string;
    status: string;
    cost_microdollars: bigint | number | string;
    billing_period_days: number;
    credit_renewal_at: string;
    payment_grace_expires_at: string | null;
  }>(sql`
    SELECT
      id,
      user_id,
      installed_byok_key_id,
      key_inventory_id,
      plan_id,
      status,
      cost_microdollars,
      billing_period_days,
      credit_renewal_at::text AS credit_renewal_at,
      payment_grace_expires_at::text AS payment_grace_expires_at
    FROM coding_plan_subscriptions
    WHERE coding_plan_subscriptions.status IN ('active', 'past_due')
      AND coding_plan_subscriptions.cancel_at_period_end = false
      AND coding_plan_subscriptions.credit_renewal_at <= ${nowIso}
      ${cursorCondition}
      ${idExclusionCondition(excludedIds)}
    ORDER BY coding_plan_subscriptions.credit_renewal_at ASC, coding_plan_subscriptions.id ASC
    LIMIT ${limit}
    FOR UPDATE SKIP LOCKED
  `);
  return rows.map(row => ({
    id: row.id,
    user_id: row.user_id,
    installed_byok_key_id: row.installed_byok_key_id,
    key_inventory_id: row.key_inventory_id,
    plan_id: row.plan_id,
    status: row.status,
    cost_microdollars: Number(row.cost_microdollars),
    billing_period_days: Number(row.billing_period_days),
    credit_renewal_at: row.credit_renewal_at,
    payment_grace_expires_at: row.payment_grace_expires_at,
  }));
}

async function sweepRenewals(
  database: PostgresJsDatabase<typeof schema>,
  nowIso: string,
  summary: CodingPlanCronSummary
): Promise<void> {
  let scanned = 0;
  let cursor: { creditRenewalAt: string; id: string } | null = null;
  const attemptedIds = new Set<string>();

  while (scanned < BILLING_LIFECYCLE_SWEEP_LIMIT) {
    const chunkSize = Math.min(
      BILLING_LIFECYCLE_CHUNK_SIZE,
      BILLING_LIFECYCLE_SWEEP_LIMIT - scanned
    );
    let chunkResult: RenewalChunkResult;
    let claimedRows: ClaimedRenewalRow[];
    try {
      const result = await database.transaction(async tx => {
        const claimed = await claimRenewalChunk(tx, nowIso, cursor, chunkSize, attemptedIds);
        if (claimed.length === 0) {
          return { claimed, processed: null };
        }
        try {
          const processed = await tx.transaction(saveTx =>
            processRenewalChunk(saveTx, claimed, nowIso)
          );
          return { claimed, processed };
        } catch (chunkError) {
          logError('Failed to process coding plan renewal chunk; isolating subscriptions', {
            error: chunkError instanceof Error ? chunkError.message : String(chunkError),
          });
          const isolated = emptyRenewalChunkResult();
          for (const row of claimed) {
            try {
              const rowResult = await tx.transaction(saveTx =>
                processRenewalChunk(saveTx, [row], nowIso)
              );
              mergeRenewalChunkResult(isolated, rowResult);
            } catch (rowError) {
              summary.errors++;
              logError('Failed to process coding plan renewal', {
                subscriptionId: row.id,
                error: rowError instanceof Error ? rowError.message : String(rowError),
              });
            }
          }
          return { claimed, processed: isolated };
        }
      });
      claimedRows = result.claimed;
      if (!result.processed) break;
      chunkResult = result.processed;
    } catch (error) {
      summary.errors++;
      logError('Failed to process coding plan renewal chunk', {
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }

    const last = claimedRows[claimedRows.length - 1];
    cursor = { creditRenewalAt: last.credit_renewal_at, id: last.id };
    for (const row of claimedRows) attemptedIds.add(row.id);
    scanned += claimedRows.length;
    summary.renewals += chunkResult.renewed;
    summary.renewals_skipped_duplicate += chunkResult.duplicate;
    summary.past_due_started += chunkResult.pastDueStarted;
    summary.canceled_insufficient_balance += chunkResult.terminated;

    for (const kiloUserId of new Set(chunkResult.bonusUserIds)) {
      try {
        await maybeIssueKiloPassBonusFromUsageThreshold({
          kiloUserId,
          nowIso,
        });
      } catch (error) {
        logError('Kilo Pass bonus evaluation failed after coding plan renewal', {
          user_id: kiloUserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (chunkResult.pastDueOutcomes.length > 0) {
      const payerIds = [...new Set(chunkResult.pastDueOutcomes.map(outcome => outcome.userId))];
      let payersById = new Map<string, typeof kilocode_users.$inferSelect>();
      let batchLoadFailed = false;
      try {
        const payers = await database
          .select()
          .from(kilocode_users)
          .where(inArray(kilocode_users.id, payerIds));
        payersById = new Map(payers.map(payer => [payer.id, payer]));
      } catch (error) {
        batchLoadFailed = true;
        logError('Failed to load coding plan payers for auto top-up', {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      for (const outcome of chunkResult.pastDueOutcomes) {
        let payer = payersById.get(outcome.userId);
        if (!payer && batchLoadFailed) {
          try {
            const [loaded] = await database
              .select()
              .from(kilocode_users)
              .where(eq(kilocode_users.id, outcome.userId))
              .limit(1);
            payer = loaded;
          } catch (error) {
            logError('Failed to load coding plan payer for auto top-up', {
              user_id: outcome.userId,
              error: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
        }
        if (!payer) continue;
        try {
          await maybePerformAutoTopUp(payer);
        } catch (error) {
          logError('Auto top-up attempt failed during coding plan recovery', {
            user_id: outcome.userId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        // Counts auto-top-up attempts that were triggered, not successful charges.
        // maybePerformAutoTopUp is best-effort, so the attempt still counts when it
        // throws (the failure is logged above). This matches spec rule 5.5: at most
        // one auto-top-up attempt is triggered per due term, regardless of outcome.
        summary.auto_top_up_triggered++;
      }
    }

    if (claimedRows.length < chunkSize) break;
  }
}

export async function processCodingPlanRenewal(
  database: PostgresJsDatabase<typeof schema>,
  subscriptionId: string,
  userId: string,
  nowIso: string
): Promise<RenewalResult> {
  // Renewal processing has one durable outcome per due term, guarded by row locks
  // and an idempotency key: charge and extend, start a single auto-top-up grace
  // window, wait for in-flight grace recovery, or terminate and queue revocation.
  const result = await database.transaction(async tx => {
    await tx.execute(
      sql`SELECT id FROM coding_plan_subscriptions WHERE id = ${subscriptionId} FOR UPDATE`
    );
    await reconcileCreditExpirationsInTransaction(
      { type: 'user', id: userId },
      tx,
      new Date(nowIso),
      { onlyIfDue: true }
    );
    const [row] = await tx
      .select({
        id: coding_plan_subscriptions.id,
        user_id: coding_plan_subscriptions.user_id,
        installed_byok_key_id: coding_plan_subscriptions.installed_byok_key_id,
        key_inventory_id: coding_plan_subscriptions.key_inventory_id,
        plan_id: coding_plan_subscriptions.plan_id,
        provider_id: coding_plan_subscriptions.provider_id,
        status: coding_plan_subscriptions.status,
        cost_microdollars: coding_plan_subscriptions.cost_microdollars,
        billing_period_days: coding_plan_subscriptions.billing_period_days,
        credit_renewal_at: coding_plan_subscriptions.credit_renewal_at,
        cancel_at_period_end: coding_plan_subscriptions.cancel_at_period_end,
        payment_grace_expires_at: coding_plan_subscriptions.payment_grace_expires_at,
        microdollars_used: kilocode_users.microdollars_used,
        auto_top_up_enabled: kilocode_users.auto_top_up_enabled,
      })
      .from(coding_plan_subscriptions)
      .innerJoin(kilocode_users, eq(coding_plan_subscriptions.user_id, kilocode_users.id))
      .where(eq(coding_plan_subscriptions.id, subscriptionId))
      .limit(1);
    if (
      !row ||
      row.status === 'canceled' ||
      row.cancel_at_period_end ||
      new Date(row.credit_renewal_at) > new Date(nowIso)
    ) {
      return 'waiting';
    }

    const renewalKey = `renewal:${row.id}:${row.credit_renewal_at}`;
    const [existingTerm] = await tx
      .select({ id: coding_plan_terms.id })
      .from(coding_plan_terms)
      .where(
        and(
          eq(coding_plan_terms.user_id, row.user_id),
          eq(coding_plan_terms.plan_id, row.plan_id),
          eq(coding_plan_terms.idempotency_key, renewalKey)
        )
      )
      .limit(1);
    if (existingTerm) {
      return 'duplicate';
    }

    const { rows: chargedUsers } = await tx.execute(sql`
      UPDATE kilocode_users
      SET microdollars_used = microdollars_used + ${row.cost_microdollars}
      WHERE id = ${row.user_id}
        AND total_microdollars_acquired - microdollars_used >= ${row.cost_microdollars}
      RETURNING id
    `);
    if (chargedUsers.length > 0) {
      const newPeriodEnd = addDays(
        new Date(row.credit_renewal_at),
        row.billing_period_days
      ).toISOString();
      const transactionId = crypto.randomUUID();
      const occurredAt = new Date().toISOString();
      const plan = getCodingPlanPrice(row.plan_id);
      const renewalDescription = plan
        ? `Coding plan renewal: ${plan.providerName} ${plan.name}`
        : 'Coding plan renewal';
      await tx.insert(credit_transactions).values({
        id: transactionId,
        kilo_user_id: row.user_id,
        amount_microdollars: -row.cost_microdollars,
        is_free: false,
        description: renewalDescription,
        credit_category: `coding-plan:${renewalKey}`,
        check_category_uniqueness: true,
        original_baseline_microdollars_used: row.microdollars_used,
        created_at: occurredAt,
      });
      await tx.insert(coding_plan_terms).values({
        subscription_id: row.id,
        user_id: row.user_id,
        plan_id: row.plan_id,
        kind: 'renewal',
        idempotency_key: renewalKey,
        period_start: row.credit_renewal_at,
        period_end: newPeriodEnd,
        cost_microdollars: row.cost_microdollars,
        credit_transaction_id: transactionId,
      });
      await tx
        .update(coding_plan_subscriptions)
        .set({
          status: 'active',
          current_period_start: row.credit_renewal_at,
          current_period_end: newPeriodEnd,
          credit_renewal_at: newPeriodEnd,
          past_due_started_at: null,
          payment_grace_expires_at: null,
          auto_top_up_attempted_for_due: null,
        })
        .where(eq(coding_plan_subscriptions.id, row.id));
      return 'renewed';
    }

    if (row.status === 'active' && row.auto_top_up_enabled) {
      await tx
        .update(coding_plan_subscriptions)
        .set({
          status: 'past_due',
          past_due_started_at: nowIso,
          payment_grace_expires_at: addHours(new Date(row.credit_renewal_at), 24).toISOString(),
          auto_top_up_attempted_for_due: row.credit_renewal_at,
        })
        .where(eq(coding_plan_subscriptions.id, row.id));
      return 'past_due_started';
    }

    if (
      row.status === 'past_due' &&
      row.payment_grace_expires_at &&
      new Date(row.payment_grace_expires_at) > new Date(nowIso)
    ) {
      return 'waiting';
    }

    await tx
      .update(coding_plan_subscriptions)
      .set({
        status: 'canceled',
        canceled_at: nowIso,
        cancellation_reason: 'insufficient_credits',
        installed_byok_key_id: null,
        past_due_started_at: null,
        payment_grace_expires_at: null,
        auto_top_up_attempted_for_due: null,
      })
      .where(eq(coding_plan_subscriptions.id, row.id));
    if (row.installed_byok_key_id) {
      await tx
        .delete(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.id, row.installed_byok_key_id),
            eq(byok_api_keys.management_source, 'coding_plan')
          )
        );
    }
    if (row.key_inventory_id) {
      await tx
        .update(coding_plan_key_inventory)
        .set({
          status: 'revocation_pending',
          ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
          revocation_requested_at: nowIso,
        })
        .where(eq(coding_plan_key_inventory.id, row.key_inventory_id));
    }
    return 'terminated';
  });
  return result;
}
