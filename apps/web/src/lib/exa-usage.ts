import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { exa_monthly_usage, exa_usage_log, kilocode_users, type User } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import {
  mergeOrganizationUsage,
  scheduleOrganizationLowBalanceAlert,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { OrganizationUsageMutationResult } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { EXA_MONTHLY_ALLOWANCE_MICRODOLLARS } from '@kilocode/web-shared/lib/constants';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { recordOrganizationConsumption } from '@kilocode/web-shared/lib/kilo-pass-org/consumption';
import type { ExaUsageRecord, ExaUsageWriteResponse } from '@kilocode/usage-contracts';

export type ExaMonthlyUsageResult = {
  /** Total spend in microdollars for the current month. */
  usage: number;
  /** Stored free allowance for this month, or null if no row exists yet. */
  freeAllowance: number | null;
};

/**
 * Returns the free Exa allowance for a given user-month.
 * Pure function, no IO. Today returns the global constant for everyone.
 * When per-user tiers are needed, modify this function only.
 */
export function getExaFreeAllowanceMicrodollars(_date: Date, _user: User): number {
  return EXA_MONTHLY_ALLOWANCE_MICRODOLLARS;
}

/**
 * Returns the user's total Exa spend (microdollars) and stored free allowance
 * for the current UTC calendar month. Aggregates across personal and org rows.
 *
 * Usage is derived from the authoritative per-request `exa_usage_log` ledger so
 * a stale or missing monthly counter row cannot misreport spend. The stored
 * free allowance still comes from `exa_monthly_usage`, preserving the
 * first-request lock-in for the month.
 *
 * The free allowance is intentionally per-user, not per-context. This means
 * org usage counts toward the same free tier as personal usage. Once exhausted,
 * the charge goes to whichever context (personal or org) makes the request.
 * This prevents gaming via multiple orgs.
 *
 * `freeAllowance` is null when no rows exist yet (first request of the month),
 * signaling the caller to compute via `getExaFreeAllowanceMicrodollars`.
 */
export async function getExaMonthlyUsage(
  userId: string,
  fromDb: typeof db = db
): Promise<ExaMonthlyUsageResult> {
  const [ledger, allowanceRows] = await Promise.all([
    fromDb
      .select({
        total: sql<number>`coalesce(sum(${exa_usage_log.cost_microdollars}), 0)`,
      })
      .from(exa_usage_log)
      .where(
        sql`${exa_usage_log.kilo_user_id} = ${userId}
          AND ${exa_usage_log.created_at} >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
          AND ${exa_usage_log.created_at} < ((date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC')`
      ),
    fromDb
      .select({
        freeAllowance: sql<number | null>`min(${exa_monthly_usage.free_allowance_microdollars})`,
      })
      .from(exa_monthly_usage)
      .where(
        sql`${exa_monthly_usage.kilo_user_id} = ${userId} AND ${exa_monthly_usage.month} = date_trunc('month', now() AT TIME ZONE 'UTC')::date`
      ),
  ]);

  const total = Number(ledger[0]?.total ?? 0);
  // min() returns null when there are no rows, which signals "no row yet"
  const freeAllowance =
    allowanceRows[0]?.freeAllowance != null ? Number(allowanceRows[0].freeAllowance) : null;

  return { usage: total, freeAllowance };
}

export type ExaUsageWriteOptions = {
  /**
   * Bounds the transaction to the caller's remaining budget with transaction-local
   * `lock_timeout`, `statement_timeout` and `idle_in_transaction_session_timeout`. A caller that
   * stops awaiting the write at its own deadline needs this so the transaction cannot hold its
   * connection and locks past that deadline.
   */
  deadlineMs?: number;
  fromDb?: typeof db;
};

/** The documented server `statement_timeout`; the caller's remaining budget may only tighten it. */
const WRITE_ACTIVE_TIMEOUT_MS = 120_000;
/** A suspended client is idle between statements; this bounds how long its transaction may sit. */
const WRITE_IDLE_TIMEOUT_MS = 60_000;

/**
 * Records the source row, monthly counter, and charged owner mutation atomically.
 * A repeated `id`/`occurredAt` pair is a no-op, so retries cannot double-charge; a
 * committed record keeps answering `duplicate` even when its payer no longer resolves.
 * A record whose named payer cannot be resolved resolves to `rejected` and writes
 * nothing; low-balance notification scheduling happens only after a commit.
 */
export async function recordExaUsage(
  record: ExaUsageRecord,
  options: ExaUsageWriteOptions = {}
): Promise<ExaUsageWriteResponse['status']> {
  const {
    id,
    occurredAt,
    userId,
    path,
    costMicrodollars,
    chargedToBalance,
    freeAllowanceMicrodollars,
    featureId,
    type,
  } = record;
  const organizationId = record.organizationId ?? undefined;
  const chargedAmount = chargedToBalance ? costMicrodollars : 0;

  const outcome = await (options.fromDb ?? db).transaction(async tx => {
    if (options.deadlineMs !== undefined) {
      const budgetMs = Math.max(1_000, Math.floor(options.deadlineMs));
      const activeTimeoutMs = Math.min(budgetMs, WRITE_ACTIVE_TIMEOUT_MS);
      const idleTimeoutMs = Math.min(budgetMs, WRITE_IDLE_TIMEOUT_MS);
      // PostgreSQL rejects a parameterized SET; Math.floor above proves these are integers.
      await tx.execute(
        sql.raw(
          `SET LOCAL lock_timeout = '${activeTimeoutMs}'; SET LOCAL statement_timeout = '${activeTimeoutMs}'; SET LOCAL idle_in_transaction_session_timeout = '${idleTimeoutMs}'`
        )
      );
    }

    const rejectionReason = await unresolvablePayer(tx, {
      userId,
      organizationId: organizationId ?? null,
    });
    if (rejectionReason) {
      const [committed] = await tx
        .select({ id: exa_usage_log.id })
        .from(exa_usage_log)
        .where(and(eq(exa_usage_log.id, id), eq(exa_usage_log.created_at, occurredAt)))
        .limit(1);
      if (committed) {
        return { status: 'duplicate' as const, organizationUsage: null };
      }
      return { status: 'rejected' as const, organizationUsage: null, rejectionReason };
    }

    const [inserted] = await tx
      .insert(exa_usage_log)
      .values({
        id,
        kilo_user_id: userId,
        organization_id: organizationId ?? null,
        path,
        cost_microdollars: costMicrodollars,
        charged_to_balance: chargedToBalance,
        feature_id: featureId ?? null,
        type: type ?? null,
        created_at: occurredAt,
      })
      .onConflictDoNothing({
        target: [exa_usage_log.id, exa_usage_log.created_at],
      })
      .returning({ id: exa_usage_log.id });

    if (!inserted) {
      return { status: 'duplicate' as const, organizationUsage: null };
    }

    await upsertMonthlyCounter(tx, {
      userId,
      organizationId,
      occurredAt,
      costMicrodollars,
      chargedAmount,
      freeAllowanceMicrodollars,
    });

    if (!chargedToBalance || costMicrodollars <= 0) {
      return { status: 'recorded' as const, organizationUsage: null };
    }

    const organizationUsage = await deductFromBalance(tx, {
      userId,
      organizationId,
      occurredAt,
      costMicrodollars,
      sourceId: id,
    });

    return { status: 'recorded' as const, organizationUsage };
  });

  if (outcome.status === 'rejected') {
    // Warning level plus a Sentry capture: a step change in rejected volume must be visible in
    // alerting, not only as log noise. The reason distinguishes an unknown payer from a
    // membership the record no longer names.
    sentryLogger('exa-usage', 'warning')('usage record rejected: payer could not be resolved', {
      usage_id: id,
      reason: outcome.rejectionReason,
    });
    return 'rejected';
  }

  if (organizationId && outcome.organizationUsage) {
    scheduleOrganizationLowBalanceAlert(organizationId, outcome.organizationUsage);
  }

  return outcome.status;
}

/**
 * Resolves the payer a record names inside the writing transaction. A record is
 * written only when its user exists and a non-null organization is a live one
 * the user may act for under the same effective-membership rule the request
 * path used (a direct membership, or a permitted role on the live parent
 * organization); otherwise the payer cannot be charged and nothing may be
 * recorded.
 */
function batchArray(values: readonly unknown[], cast: string) {
  return sql`${sql.param(values)}::${sql.raw(cast)}[]`;
}

/**
 * Canonicalizes a wire ISO timestamp to a six-digit UTC representation, so organization charges in
 * a batch lock rows in a deterministic order regardless of the offset notation they arrived with.
 */
function canonicalUsageTimestamp(value: string): string {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/i.exec(
      value
    );
  if (!match) return value;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const zoneMatch = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(zone);
  const offsetMinutes = zoneMatch
    ? (zoneMatch[1] === '-' ? -1 : 1) * (Number(zoneMatch[2]) * 60 + Number(zoneMatch[3] ?? '0'))
    : 0;
  const utcDate = new Date(0);
  utcDate.setUTCFullYear(+year, +month - 1, +day);
  utcDate.setUTCHours(+hour, +minute, +second, 0);
  let epochMs = utcDate.getTime() - offsetMinutes * 60_000;
  if (Number.isNaN(epochMs)) return value;
  let micros = Number((fraction ?? '').padEnd(6, '0').slice(0, 6));
  if (fraction && fraction.length > 6 && fraction[6] >= '5') {
    micros += 1;
    if (micros === 1_000_000) {
      micros = 0;
      epochMs += 1_000;
    }
  }
  const iso = new Date(epochMs).toISOString();
  const dotIndex = iso.indexOf('.');
  const prefix = dotIndex >= 0 ? iso.slice(0, dotIndex) : iso.slice(0, -1);
  return `${prefix}.${String(micros).padStart(6, '0')}Z`;
}

function canonicalUsageUtcDay(value: string): string {
  const canonical = canonicalUsageTimestamp(value);
  const tIndex = canonical.indexOf('T');
  return tIndex >= 0 ? canonical.slice(0, tIndex) : canonical.slice(0, 10);
}

function organizationKey(id: string): string {
  return id.toLowerCase();
}

/**
 * Records one chunk of Exa usage in a single transaction: payer resolution, one multi-row
 * ledger insert, aggregated monthly counters, and aggregated balance deductions. Duplicate ids
 * within the chunk or a redelivery return `duplicate` without charging twice.
 */
async function recordExaUsageChunk(
  records: ExaUsageRecord[],
  options: ExaUsageWriteOptions & { minDeadlineFloorMs?: number } = {}
): Promise<{
  statuses: ExaUsageWriteResponse['status'][];
  rejectionReasons: Map<number, 'user_not_found' | 'organization_membership_missing'>;
  organizationUsages: Map<string, OrganizationUsageMutationResult>;
}> {
  const outcomes = new Map<number, ExaUsageWriteResponse['status']>();
  const rejectionReasons = new Map<number, 'user_not_found' | 'organization_membership_missing'>();
  const organizationUsages = new Map<string, OrganizationUsageMutationResult>();

  await (options.fromDb ?? db).transaction(async tx => {
    if (options.deadlineMs !== undefined) {
      const floorMs = options.minDeadlineFloorMs ?? 1_000;
      const budgetMs = Math.max(floorMs, Math.floor(options.deadlineMs));
      const activeTimeoutMs = Math.min(budgetMs, WRITE_ACTIVE_TIMEOUT_MS);
      const idleTimeoutMs = Math.min(budgetMs, WRITE_IDLE_TIMEOUT_MS);
      await tx.execute(
        sql.raw(
          `SET LOCAL lock_timeout = '${activeTimeoutMs}'; SET LOCAL statement_timeout = '${activeTimeoutMs}'; SET LOCAL idle_in_transaction_session_timeout = '${idleTimeoutMs}'`
        )
      );
    }

    const payerCache = new Map<
      string,
      'user_not_found' | 'organization_membership_missing' | null
    >();
    const eligible: { index: number; record: ExaUsageRecord }[] = [];
    const rejectedCandidates: {
      index: number;
      record: ExaUsageRecord;
      reason: 'user_not_found' | 'organization_membership_missing';
    }[] = [];
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      const payerKey = `${record.organizationId === null ? '' : organizationKey(record.organizationId)}\u0000${record.userId}`;
      let rejectionReason = payerCache.get(payerKey);
      if (rejectionReason === undefined) {
        rejectionReason = await unresolvablePayer(tx, {
          userId: record.userId,
          organizationId: record.organizationId,
        });
        payerCache.set(payerKey, rejectionReason);
      }
      if (rejectionReason) rejectedCandidates.push({ index, record, reason: rejectionReason });
      else eligible.push({ index, record });
    }

    const insertedEligible: { record: ExaUsageRecord; month: string }[] = [];
    if (eligible.length > 0) {
      // PostgreSQL decides whether two input rows share the idempotency key: UUIDs are compared
      // case-insensitively and timestamps at microsecond precision after rounding. Ranking by
      // that key means only the first duplicate can be accepted as inserted, even if two wire
      // strings represent the same instant differently.
      const insertResult = await tx.execute<{
        ordinal: string;
        inserted: boolean;
        month: string;
      }>(sql`
        WITH incoming AS (
          SELECT * FROM unnest(
            ${batchArray(
              eligible.map(each => each.record.id),
              'uuid'
            )},
            ${batchArray(
              eligible.map(each => each.record.userId),
              'text'
            )},
            ${batchArray(
              eligible.map(each => each.record.organizationId),
              'uuid'
            )},
            ${batchArray(
              eligible.map(each => each.record.path),
              'text'
            )},
            ${batchArray(
              eligible.map(each => each.record.costMicrodollars),
              'bigint'
            )},
            ${batchArray(
              eligible.map(each => each.record.chargedToBalance),
              'boolean'
            )},
            ${batchArray(
              eligible.map(each => each.record.featureId ?? null),
              'text'
            )},
            ${batchArray(
              eligible.map(each => each.record.type ?? null),
              'text'
            )},
            ${batchArray(
              eligible.map(each => each.record.occurredAt),
              'timestamptz'
            )}
          ) WITH ORDINALITY AS input_rows(
            id, kilo_user_id, organization_id, path, cost_microdollars, charged_to_balance,
            feature_id, type, created_at, _ord
          )
        ),
        ranked AS (
          SELECT
            incoming.*,
            row_number() OVER (
              PARTITION BY id, created_at ORDER BY _ord
            ) AS key_row
          FROM incoming
        ),
        inserted AS (
          INSERT INTO exa_usage_log (
            id, kilo_user_id, organization_id, path, cost_microdollars,
            charged_to_balance, feature_id, type, created_at
          )
          SELECT
            id, kilo_user_id, organization_id, path, cost_microdollars,
            charged_to_balance, feature_id, type, created_at
          FROM ranked
          WHERE key_row = 1
          ORDER BY id, created_at
          ON CONFLICT (id, created_at) DO NOTHING
          RETURNING id, created_at
        )
        SELECT
          ranked._ord AS ordinal,
          (ranked.key_row = 1 AND inserted.id IS NOT NULL) AS inserted,
          to_char(
            date_trunc('month', ranked.created_at AT TIME ZONE 'UTC'),
            'YYYY-MM-DD'
          ) AS month
        FROM ranked
        LEFT JOIN inserted ON inserted.id = ranked.id AND inserted.created_at = ranked.created_at
        ORDER BY ranked._ord
      `);
      for (const row of insertResult.rows) {
        const position = Number(row.ordinal) - 1;
        const entry = eligible[position];
        if (!entry) continue;
        if (row.inserted) {
          outcomes.set(entry.index, 'recorded');
          insertedEligible.push({ record: entry.record, month: row.month });
        } else {
          outcomes.set(entry.index, 'duplicate');
        }
      }
    }

    for (const candidate of rejectedCandidates) {
      const [committed] = await tx
        .select({ id: exa_usage_log.id })
        .from(exa_usage_log)
        .where(
          and(
            eq(exa_usage_log.id, candidate.record.id),
            eq(exa_usage_log.created_at, candidate.record.occurredAt)
          )
        )
        .limit(1);
      if (committed) {
        outcomes.set(candidate.index, 'duplicate');
      } else {
        outcomes.set(candidate.index, 'rejected');
        rejectionReasons.set(candidate.index, candidate.reason);
      }
    }

    if (insertedEligible.length > 0) {
      type CounterGroup = {
        userId: string;
        organizationId: string | null;
        month: string;
        totalCost: number;
        totalCharged: number;
        requestCount: number;
        freeAllowance: number;
      };
      const counterGroups = new Map<string, CounterGroup>();
      for (const { record, month } of insertedEligible) {
        const organizationId =
          record.organizationId === null ? null : organizationKey(record.organizationId);
        const key = `${record.userId}\u0000${organizationId ?? ''}\u0000${month}`;
        const existing = counterGroups.get(key);
        if (existing) {
          existing.totalCost += record.costMicrodollars;
          existing.totalCharged += record.chargedToBalance ? record.costMicrodollars : 0;
          existing.requestCount += 1;
        } else {
          counterGroups.set(key, {
            userId: record.userId,
            organizationId,
            month,
            totalCost: record.costMicrodollars,
            totalCharged: record.chargedToBalance ? record.costMicrodollars : 0,
            requestCount: 1,
            freeAllowance: record.freeAllowanceMicrodollars,
          });
        }
      }
      const orderedGroups = [...counterGroups.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([, group]) => group);
      const personal = orderedGroups.filter(group => group.organizationId === null);
      const organization = orderedGroups.filter(group => group.organizationId !== null);
      const doUpdateSet = sql`
        total_cost_microdollars = ${exa_monthly_usage.total_cost_microdollars} + EXCLUDED.total_cost_microdollars,
        total_charged_microdollars = ${exa_monthly_usage.total_charged_microdollars} + EXCLUDED.total_charged_microdollars,
        request_count = ${exa_monthly_usage.request_count} + EXCLUDED.request_count,
        updated_at = now()
      `;
      if (personal.length > 0) {
        await tx.execute(sql`
          INSERT INTO ${exa_monthly_usage} (
            kilo_user_id, month,
            total_cost_microdollars, total_charged_microdollars, request_count,
            free_allowance_microdollars
          )
          SELECT
            kilo_user_id, month::date,
            total_cost_microdollars, total_charged_microdollars, request_count,
            free_allowance_microdollars
          FROM unnest(
            ${batchArray(
              personal.map(group => group.userId),
              'text'
            )},
            ${batchArray(
              personal.map(group => group.month),
              'text'
            )},
            ${batchArray(
              personal.map(group => group.totalCost),
              'bigint'
            )},
            ${batchArray(
              personal.map(group => group.totalCharged),
              'bigint'
            )},
            ${batchArray(
              personal.map(group => group.requestCount),
              'integer'
            )},
            ${batchArray(
              personal.map(group => group.freeAllowance),
              'bigint'
            )}
          ) AS g(
            kilo_user_id, month,
            total_cost_microdollars, total_charged_microdollars, request_count,
            free_allowance_microdollars
          )
          ORDER BY g.kilo_user_id, g.month
          ON CONFLICT (kilo_user_id, month)
            WHERE organization_id IS NULL
          DO UPDATE SET ${doUpdateSet}
        `);
      }
      if (organization.length > 0) {
        await tx.execute(sql`
          INSERT INTO ${exa_monthly_usage} (
            kilo_user_id, organization_id, month,
            total_cost_microdollars, total_charged_microdollars, request_count,
            free_allowance_microdollars
          )
          SELECT
            kilo_user_id, organization_id::uuid, month::date,
            total_cost_microdollars, total_charged_microdollars, request_count,
            free_allowance_microdollars
          FROM unnest(
            ${batchArray(
              organization.map(group => group.userId),
              'text'
            )},
            ${batchArray(
              organization.map(group => group.organizationId),
              'uuid'
            )},
            ${batchArray(
              organization.map(group => group.month),
              'text'
            )},
            ${batchArray(
              organization.map(group => group.totalCost),
              'bigint'
            )},
            ${batchArray(
              organization.map(group => group.totalCharged),
              'bigint'
            )},
            ${batchArray(
              organization.map(group => group.requestCount),
              'integer'
            )},
            ${batchArray(
              organization.map(group => group.freeAllowance),
              'bigint'
            )}
          ) AS g(
            kilo_user_id, organization_id, month,
            total_cost_microdollars, total_charged_microdollars, request_count,
            free_allowance_microdollars
          )
          ORDER BY g.organization_id, g.kilo_user_id, g.month
          ON CONFLICT (kilo_user_id, organization_id, month)
            WHERE organization_id IS NOT NULL
          DO UPDATE SET ${doUpdateSet}
        `);
      }

      const charged = insertedEligible
        .map(entry => entry.record)
        .filter(record => record.chargedToBalance && record.costMicrodollars > 0);
      const personalCharges = new Map<string, number>();
      const organizationCharges: {
        organizationId: string;
        userId: string;
        amount: number;
        occurredAt: string;
        sourceId: string;
      }[] = [];
      for (const record of charged) {
        if (record.organizationId) {
          organizationCharges.push({
            organizationId: organizationKey(record.organizationId),
            userId: record.userId,
            amount: record.costMicrodollars,
            occurredAt: record.occurredAt,
            sourceId: record.id,
          });
        } else {
          personalCharges.set(
            record.userId,
            (personalCharges.get(record.userId) ?? 0) + record.costMicrodollars
          );
        }
      }
      if (personalCharges.size > 0) {
        const personalOrdered = [...personalCharges.entries()].sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0
        );
        const update = await tx.execute<{ id: string }>(sql`
          UPDATE ${kilocode_users} AS k
          SET microdollars_used = k.microdollars_used + g.amount
          FROM (
            SELECT id, amount
            FROM unnest(
              ${batchArray(
                personalOrdered.map(([userId]) => userId),
                'text'
              )},
              ${batchArray(
                personalOrdered.map(([, amount]) => amount),
                'bigint'
              )}
            ) AS ordered(id, amount)
            ORDER BY id
          ) AS g
          WHERE k.id = g.id
          RETURNING k.id
        `);
        if ((update.rowCount ?? 0) !== personalOrdered.length) {
          throw new Error('user disappeared during Exa consumption');
        }
      }
      // Lock the contended organization and member rows in a deterministic order and keep each
      // record's own attribution timestamp so a batch spanning a UTC day/month or Kilo Pass
      // qualifying-spend window cannot shift an entire charge into the last record's period.
      const orderedOrganizationCharges = organizationCharges.sort((left, right) => {
        if (left.organizationId !== right.organizationId) {
          return left.organizationId < right.organizationId ? -1 : 1;
        }
        if (left.userId !== right.userId) return left.userId < right.userId ? -1 : 1;
        const leftTime = canonicalUsageTimestamp(left.occurredAt);
        const rightTime = canonicalUsageTimestamp(right.occurredAt);
        if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
        return left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0;
      });
      for (const charge of orderedOrganizationCharges) {
        const result = await recordOrganizationConsumption(tx, {
          organizationId: charge.organizationId,
          kiloUserId: charge.userId,
          amountMicrodollars: charge.amount,
          occurredAt: charge.occurredAt,
          source: 'exa',
          sourceId: charge.sourceId,
        });
        const previous = organizationUsages.get(charge.organizationId);
        organizationUsages.set(
          charge.organizationId,
          previous
            ? mergeOrganizationUsage(previous, result.organizationUsage)
            : result.organizationUsage
        );
      }
    }
  });

  return {
    statuses: records.map((_, index) => outcomes.get(index) ?? 'duplicate'),
    rejectionReasons,
    organizationUsages,
  };
}

function partitionExaUsageBatch(records: ExaUsageRecord[]): number[][] {
  const chunks: number[][] = [];
  const chunkById = new Map<string, number>();
  const chunkOrgGroup = new Map<number, Map<string, string>>();
  records.forEach((record, index) => {
    const idKey = record.id.toLowerCase();
    let chunk = chunkById.get(idKey) ?? 0;
    if (record.organizationId !== null && record.chargedToBalance && record.costMicrodollars > 0) {
      const orgKey = organizationKey(record.organizationId);
      const group = `${record.userId}\u0000${canonicalUsageUtcDay(record.occurredAt)}`;
      let claimed = chunkOrgGroup.get(chunk)?.get(orgKey);
      while (claimed !== undefined && claimed !== group) {
        chunk += 1;
        claimed = chunkOrgGroup.get(chunk)?.get(orgKey);
      }
      let groups = chunkOrgGroup.get(chunk);
      if (!groups) {
        groups = new Map();
        chunkOrgGroup.set(chunk, groups);
      }
      groups.set(orgKey, group);
    }
    if (!chunkById.has(idKey)) chunkById.set(idKey, chunk);
    let indices = chunks[chunk];
    if (!indices) {
      indices = [];
      chunks[chunk] = indices;
    }
    indices.push(index);
  });
  return chunks;
}

/**
 * Records a bounded batch of Exa usage, one transaction per chunk. An organization charge
 * locks the member's daily and monthly usage rows before the organization row, so a chunk keeps
 * at most one member-day group per organization: a concurrent transaction holding a member row
 * and then taking the organization row cannot deadlock against a chunk that already committed
 * its other groups. Duplicate ids never land in an earlier chunk than their first occurrence,
 * so the first occurrence wins the `(id, created_at)` conflict and later copies are duplicates.
 * Each chunk passes only the caller's remaining deadline budget, and a failed chunk leaves
 * earlier chunks committed. Low-balance alerts are scheduled once per organization in a
 * `finally`, so a failed chunk cannot lose an earlier chunk's crossing.
 */
export async function recordExaUsageBatch(
  records: ExaUsageRecord[],
  options: ExaUsageWriteOptions = {}
): Promise<ExaUsageWriteResponse['status'][]> {
  if (records.length === 0) return [];

  const results: ExaUsageWriteResponse['status'][] = records.map(() => 'duplicate');
  const organizationUsages = new Map<string, OrganizationUsageMutationResult>();
  const startedAt = Date.now();
  try {
    const chunks = partitionExaUsageBatch(records);
    for (let chunkPosition = 0; chunkPosition < chunks.length; chunkPosition += 1) {
      const chunk = chunks[chunkPosition];
      let chunkOptions: ExaUsageWriteOptions & { minDeadlineFloorMs?: number } = options;
      if (options.deadlineMs !== undefined) {
        const remainingMs = options.deadlineMs - (Date.now() - startedAt);
        if (chunkPosition > 0 && remainingMs <= 0) {
          throw new Error('Exa usage batch deadline exceeded');
        }
        chunkOptions = {
          ...options,
          deadlineMs: remainingMs,
          minDeadlineFloorMs: chunkPosition === 0 ? 1_000 : 1,
        };
      }
      const outcome = await recordExaUsageChunk(
        chunk.map(index => records[index]),
        chunkOptions
      );
      chunk.forEach((inputIndex, chunkIndex) => {
        results[inputIndex] = outcome.statuses[chunkIndex] ?? 'duplicate';
      });
      for (const [chunkIndex, reason] of outcome.rejectionReasons) {
        const record = records[chunk[chunkIndex] ?? -1];
        if (!record) continue;
        sentryLogger('exa-usage', 'warning')('usage record rejected: payer could not be resolved', {
          usage_id: record.id,
          reason,
        });
      }
      for (const [organizationId, organizationUsage] of outcome.organizationUsages) {
        const previous = organizationUsages.get(organizationId);
        organizationUsages.set(
          organizationId,
          previous ? mergeOrganizationUsage(previous, organizationUsage) : organizationUsage
        );
      }
    }
  } finally {
    for (const [organizationId, organizationUsage] of organizationUsages) {
      try {
        scheduleOrganizationLowBalanceAlert(organizationId, organizationUsage);
      } catch (error) {
        console.warn('[exa-usage] low-balance alert scheduling failed', {
          organizationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return results;
}

async function unresolvablePayer(
  tx: DrizzleTransaction,
  params: { userId: string; organizationId: string | null }
): Promise<'user_not_found' | 'organization_membership_missing' | null> {
  const [user] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, params.userId))
    .limit(1);
  if (!user) return 'user_not_found';

  if (params.organizationId === null) return null;

  if (
    !(await hasEffectiveOrganizationAccess(tx, {
      kiloUserId: params.userId,
      organizationId: params.organizationId,
    }))
  ) {
    return 'organization_membership_missing';
  }

  return null;
}

/**
 * Upserts the monthly counter row, targeting the correct partial unique index
 * based on whether the request is personal (no org) or org-scoped.
 */
async function upsertMonthlyCounter(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    organizationId: string | undefined;
    occurredAt: string;
    costMicrodollars: number;
    chargedAmount: number;
    freeAllowanceMicrodollars: number;
  }
): Promise<void> {
  const {
    userId,
    organizationId,
    occurredAt,
    costMicrodollars,
    chargedAmount,
    freeAllowanceMicrodollars,
  } = params;

  const doUpdateSet = sql`
    total_cost_microdollars = ${exa_monthly_usage.total_cost_microdollars} + ${costMicrodollars},
    total_charged_microdollars = ${exa_monthly_usage.total_charged_microdollars} + ${chargedAmount},
    request_count = ${exa_monthly_usage.request_count} + 1,
    updated_at = now()
  `;

  if (organizationId) {
    await tx.execute(sql`
      INSERT INTO ${exa_monthly_usage} (
        kilo_user_id, organization_id, month,
        total_cost_microdollars, total_charged_microdollars, request_count, free_allowance_microdollars
      ) VALUES (
        ${userId}, ${organizationId}, date_trunc('month', ${occurredAt}::timestamptz AT TIME ZONE 'UTC')::date,
        ${costMicrodollars}, ${chargedAmount}, 1, ${freeAllowanceMicrodollars}
      )
      ON CONFLICT (kilo_user_id, organization_id, month)
        WHERE organization_id IS NOT NULL
      DO UPDATE SET ${doUpdateSet}
    `);
  } else {
    await tx.execute(sql`
      INSERT INTO ${exa_monthly_usage} (
        kilo_user_id, month,
        total_cost_microdollars, total_charged_microdollars, request_count, free_allowance_microdollars
      ) VALUES (
        ${userId}, date_trunc('month', ${occurredAt}::timestamptz AT TIME ZONE 'UTC')::date,
        ${costMicrodollars}, ${chargedAmount}, 1, ${freeAllowanceMicrodollars}
      )
      ON CONFLICT (kilo_user_id, month)
        WHERE organization_id IS NULL
      DO UPDATE SET ${doUpdateSet}
    `);
  }
}

async function deductFromBalance(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    organizationId: string | undefined;
    occurredAt: string;
    costMicrodollars: number;
    sourceId: string;
  }
): Promise<OrganizationUsageMutationResult | null> {
  const { userId, organizationId, occurredAt, costMicrodollars, sourceId } = params;
  if (organizationId) {
    const result = await recordOrganizationConsumption(tx, {
      organizationId,
      kiloUserId: userId,
      amountMicrodollars: costMicrodollars,
      occurredAt,
      source: 'exa',
      sourceId,
    });
    return result.organizationUsage;
  }

  const updated = await tx
    .update(kilocode_users)
    .set({
      microdollars_used: sql`${kilocode_users.microdollars_used} + ${costMicrodollars}`,
    })
    .where(eq(kilocode_users.id, userId));
  // Charged usage must never commit without its balance debit. The organization
  // branch already fails when its row disappears; this keeps the personal branch
  // atomic now that it no longer depends on a mandatory Cost Insights capture.
  if ((updated.rowCount ?? 0) === 0) {
    throw new Error('user disappeared during Exa consumption');
  }
  return null;
}
