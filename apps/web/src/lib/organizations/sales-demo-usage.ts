import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { microdollarUsageV2Insert } from '@kilocode/db/microdollar-usage-v2';
import {
  resolveUsageDimensions,
  usageV2DimensionValues,
} from '@kilocode/db/usage-dimension-resolver';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  feature,
  kilocode_users,
  mode,
  microdollar_usage,
  microdollar_usage_metadata,
  organization_memberships,
  organization_user_usage,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import { updateOrganizationUserLimit } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { DEFAULT_MEMBER_DAILY_LIMIT_USD } from '@kilocode/web-shared/lib/organizations/constants';
import { demoOrganizationSettings, SALES_DEMO_REMAINING_MICRODOLLARS } from './sales-demo-settings';
import type { FEATURE_VALUES } from '@kilocode/web-shared/lib/feature-detection';

// Stable per-1K-token rates (microdollars) for the current paid models. Rates
// are illustrative only; the seed step needs determinism, not exact billing.
const MODELS = [
  { id: 'anthropic/claude-sonnet-5.5', inputPer1k: 3000, outputPer1k: 15000 },
  { id: 'anthropic/claude-opus-5.5', inputPer1k: 15000, outputPer1k: 75000 },
  { id: 'openai/gpt-6.1-sol', inputPer1k: 2500, outputPer1k: 10000 },
  { id: 'z-ai/glm-5.3', inputPer1k: 1000, outputPer1k: 4000 },
  { id: 'moonshotai/kimi-k3', inputPer1k: 600, outputPer1k: 2400 },
  { id: 'minimax/minimax-m3', inputPer1k: 300, outputPer1k: 1200 },
] as const;

const FEATURES = [
  'vscode-extension',
  'jetbrains-extension',
  'cli',
  'cloud-agent',
] as const satisfies ReadonlyArray<(typeof FEATURE_VALUES)[number]>;
const MODES = ['code', 'build', 'architect', 'ask', 'debug', 'plan'] as const;
const PROJECT_IDS = [
  'checkout-service',
  'mobile-app',
  'docs-site',
  'billing-api',
  'data-pipeline',
  'design-system',
] as const;

const DAY_MS = 86_400_000;
const DAY_COUNT = 30;
const INSERT_CHUNK_SIZE = 500;

type PlannedRawRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string;
  cost: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_hit_tokens: number;
  created_at: string;
  provider: string;
  model: string;
  requested_model: string;
  has_error: boolean;
  inference_provider: string;
  project_id: string | null;
};

type PlannedMetadataRow = {
  id: string;
  feature: string;
  mode: string;
};

type PlannedUsage = {
  rawRows: PlannedRawRow[];
  metadataRows: PlannedMetadataRow[];
  seededMicrodollars: number;
  perUserDayTotals: { kiloUserId: string; usageDate: string; total: number }[];
  usedFeatures: string[];
  usedModes: string[];
};

// FNV-1a 32-bit hash. Deterministic across runs.
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// mulberry32 PRNG. Returns a function producing values in [0, 1).
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rand: () => number, min: number, max: number): number {
  return Math.floor(rand() * (max - min + 1)) + min;
}

function pick<T>(rand: () => number, values: readonly T[]): T {
  return values[Math.floor(rand() * values.length)];
}

function modelProvider(modelId: string): string {
  return modelId.slice(0, modelId.indexOf('/'));
}

/**
 * Builds the deterministic usage plan for a sales demo org. The RNG is seeded
 * from the org id plus the UTC date string, so the same inputs produce the same
 * seeded total and per-user-day totals.
 */
export function buildSalesDemoUsagePlan(
  organizationId: string,
  memberIds: string[],
  now: Date
): PlannedUsage {
  const dateStr = now.toISOString().slice(0, 10);
  const rand = mulberry32(fnv1a32(`${organizationId}:${dateStr}`));

  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  const rawRows: PlannedUsage['rawRows'] = [];
  const metadataRows: PlannedMetadataRow[] = [];
  const usedFeatures = new Set<string>();
  const usedModes = new Set<string>();
  const totalsByUserDay = new Map<
    string,
    { kiloUserId: string; usageDate: string; total: number }
  >();
  let seededMicrodollars = 0;

  const forcedMemberIds = memberIds.slice(0, 3);

  // Decide active members per day. Skip some member-days for an uneven mix but
  // never skip a whole org-day and give every member (owner included) some days.
  const activeByDay: string[][] = [];
  for (let d = 0; d < DAY_COUNT; d++) {
    const active: string[] = [];
    for (const memberId of memberIds) {
      if (rand() < 0.55) active.push(memberId);
    }
    if (active.length === 0) active.push(pick(rand, memberIds));
    activeByDay.push(active);
  }
  for (const memberId of memberIds) {
    if (!activeByDay.some(dayMembers => dayMembers.includes(memberId))) {
      activeByDay[randInt(rand, 0, DAY_COUNT - 1)].push(memberId);
    }
  }

  const emitRow = (
    memberId: string,
    dayStart: Date,
    model: (typeof MODELS)[number],
    inputTokens: number,
    outputTokens: number,
    cacheWriteTokens: number,
    cacheHitTokens: number
  ): void => {
    const inputCost = Math.floor((inputTokens / 1000) * model.inputPer1k);
    const outputCost = Math.floor((outputTokens / 1000) * model.outputPer1k);
    const cost = inputCost + outputCost;
    const id = createUsageId();
    const featureValue = pick(rand, FEATURES);
    const modeValue = pick(rand, MODES);
    const projectId = rand() < 0.9 ? pick(rand, PROJECT_IDS) : null;
    const createdAt = new Date(
      dayStart.getTime() +
        randInt(rand, 0, 23) * 3_600_000 +
        randInt(rand, 0, 59) * 60_000 +
        randInt(rand, 0, 59) * 1_000
    );
    const usageDate = dayStart.toISOString().slice(0, 10);

    usedFeatures.add(featureValue);
    usedModes.add(modeValue);

    rawRows.push({
      id,
      kilo_user_id: memberId,
      organization_id: organizationId,
      cost,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_write_tokens: cacheWriteTokens,
      cache_hit_tokens: cacheHitTokens,
      created_at: createdAt.toISOString(),
      provider: modelProvider(model.id),
      model: model.id,
      requested_model: model.id,
      has_error: false,
      inference_provider: modelProvider(model.id),
      project_id: projectId,
    });
    metadataRows.push({
      id,
      feature: featureValue,
      mode: modeValue,
    });

    const key = `${memberId}\u0000${usageDate}`;
    const existing = totalsByUserDay.get(key);
    if (existing) {
      existing.total += cost;
    } else {
      totalsByUserDay.set(key, { kiloUserId: memberId, usageDate, total: cost });
    }
    seededMicrodollars += cost;
  };

  const emitNormalRow = (memberId: string, dayStart: Date): void => {
    const model = pick(rand, MODELS);
    const inputTokens = randInt(rand, 500, 20_000);
    const outputTokens = randInt(rand, 200, 8_000);
    const cacheWriteTokens = rand() < 0.4 ? randInt(rand, 0, 2_000) : 0;
    const cacheHitTokens = rand() < 0.4 ? randInt(rand, 0, 5_000) : 0;
    emitRow(memberId, dayStart, model, inputTokens, outputTokens, cacheWriteTokens, cacheHitTokens);
  };

  // Normal rows across the last 30 UTC days. Today's rows for the three
  // limit-bearing members are generated separately below.
  for (let d = 0; d < DAY_COUNT; d++) {
    const dayStart = new Date(todayUtc - d * DAY_MS);
    const isToday = d === 0;
    for (const memberId of activeByDay[d]) {
      if (isToday && forcedMemberIds.includes(memberId)) continue;
      const rowCount = randInt(rand, 1, 6);
      for (let r = 0; r < rowCount; r++) {
        emitNormalRow(memberId, dayStart);
      }
    }
  }

  // Force today's cost for members 01..03 into 80-95% of the daily limit so
  // their daily-limit cards look nearly consumed.
  const TARGET_MIN = Math.floor(DEFAULT_MEMBER_DAILY_LIMIT_USD * 1_000_000 * 0.8);
  const opus = MODELS[1];
  const todayStart = new Date(todayUtc);
  for (const memberId of forcedMemberIds) {
    let total = 0;
    const fillerCount = randInt(rand, 2, 4);
    for (let i = 0; i < fillerCount; i++) {
      const inputTokens = randInt(rand, 1_000, 20_000);
      const outputTokens = randInt(rand, 500, 4_000);
      const cacheWriteTokens = rand() < 0.4 ? randInt(rand, 0, 2_000) : 0;
      const cacheHitTokens = rand() < 0.4 ? randInt(rand, 0, 5_000) : 0;
      emitRow(
        memberId,
        todayStart,
        opus,
        inputTokens,
        outputTokens,
        cacheWriteTokens,
        cacheHitTokens
      );
      total +=
        Math.floor((inputTokens / 1000) * opus.inputPer1k) +
        Math.floor((outputTokens / 1000) * opus.outputPer1k);
    }
    // One final output-only row sized to bring today's total into the band.
    // The filler cost is far below TARGET_MIN, so `kMin` always exists.
    const step = opus.outputPer1k;
    const k = Math.max(1, Math.ceil((TARGET_MIN - total) / step));
    emitRow(memberId, todayStart, opus, 0, k * 1000, 0, 0);
  }

  return {
    rawRows,
    metadataRows,
    seededMicrodollars,
    perUserDayTotals: [...totalsByUserDay.values()],
    usedFeatures: [...usedFeatures],
    usedModes: [...usedModes],
  };
}

async function upsertLookupIds(
  values: string[],
  run: (unique: string[]) => Promise<Array<{ value: string; id: number }>>
): Promise<Map<string, number>> {
  const unique = [...new Set(values)];
  if (unique.length === 0) return new Map();
  const rows = await run(unique);
  return new Map(rows.map(row => [row.value, row.id]));
}

/**
 * Applies the planned per-user-day usage totals to a sales demo organization in
 * a single SQL statement: expands each member-day into its daily row and (for
 * bot members) monthly row, filters by direct membership in a live
 * organization, groups duplicate keys before the additive upsert, and updates
 * the organization balance once.
 *
 * The per-user rows are written in deterministic `(kilo_user_id, limit_type,
 * usage_date)` order and the balance update depends on the upsert's output, so
 * all `organization_user_usage` locks are acquired before the `organizations`
 * row. This preserves the lock ordering of `mutateOrganizationUsage`.
 */
export async function applySalesDemoOrganizationUsage(
  txn: Pick<DrizzleTransaction, 'execute'>,
  organizationId: string,
  perUserDayTotals: PlannedUsage['perUserDayTotals']
): Promise<void> {
  if (perUserDayTotals.length === 0) return;

  const kiloUserIds = perUserDayTotals.map(entry => entry.kiloUserId);
  const usageDates = perUserDayTotals.map(entry => entry.usageDate);
  const costs = perUserDayTotals.map(entry => entry.total);
  const totalCost = perUserDayTotals.reduce((acc, entry) => acc + entry.total, 0);

  await txn.execute(sql`
    WITH input AS (
      SELECT *
      FROM unnest(
        ${sql.param(kiloUserIds)}::text[],
        ${sql.param(usageDates)}::date[],
        ${sql.param(costs)}::bigint[]
      ) AS t(kilo_user_id, usage_date, cost)
    ),
    expanded AS (
      SELECT
        input.kilo_user_id,
        period.limit_type,
        CASE
          WHEN period.bot_only THEN date_trunc('month', input.usage_date::timestamp)::date
          ELSE input.usage_date
        END AS usage_date,
        input.cost
      FROM input
      CROSS JOIN (
        VALUES
          ('daily'::text, false),
          ('monthly'::text, true)
      ) AS period(limit_type, bot_only)
      WHERE EXISTS (
        SELECT 1
        FROM ${organization_memberships}
        WHERE ${organization_memberships.organization_id} = ${organizationId}
          AND ${organization_memberships.kilo_user_id} = input.kilo_user_id
      )
        AND EXISTS (
          SELECT 1
          FROM ${organizations}
          WHERE ${organizations.id} = ${organizationId}
            AND ${organizations.deleted_at} IS NULL
        )
        AND (
          NOT period.bot_only
          OR EXISTS (
            SELECT 1
            FROM ${kilocode_users}
            WHERE ${kilocode_users.id} = input.kilo_user_id
              AND ${kilocode_users.is_bot} = true
          )
        )
    ),
    aggregated AS (
      SELECT
        kilo_user_id,
        limit_type,
        usage_date,
        SUM(cost)::bigint AS cost
      FROM expanded
      GROUP BY kilo_user_id, limit_type, usage_date
    ),
    member_usage AS (
      INSERT INTO ${organization_user_usage} (
        organization_id,
        kilo_user_id,
        usage_date,
        limit_type,
        microdollar_usage,
        created_at,
        updated_at
      )
      SELECT
        ${organizationId},
        kilo_user_id,
        usage_date,
        limit_type,
        cost,
        NOW(),
        NOW()
      FROM aggregated
      ORDER BY kilo_user_id, limit_type, usage_date
      ON CONFLICT (organization_id, kilo_user_id, limit_type, usage_date)
      DO UPDATE SET
        microdollar_usage = ${organization_user_usage.microdollar_usage} + EXCLUDED.microdollar_usage,
        updated_at = NOW()
      RETURNING 1
    )
    UPDATE ${organizations}
    SET
      microdollars_used = ${organizations.microdollars_used} + ${totalCost},
      microdollars_balance = ${organizations.microdollars_balance} - ${totalCost},
      updated_at = NOW()
    WHERE ${organizations.id} = ${organizationId}
      AND (SELECT count(*) FROM member_usage) >= 0
  `);
}

/**
 * Populates a sales demo org with 30 days of deterministic seeded usage, grants
 * the credit row covering seeded spend plus the $25.03 remaining balance, and
 * writes the daily limits for members 01..03. Runs entirely on the given txn.
 */
export async function populateSalesDemoUsage(
  txn: DrizzleTransaction,
  args: {
    organization: Organization;
    actorUser: User;
    memberIds: string[];
    now: Date;
  }
): Promise<{ seededMicrodollars: number; perUserDayTotals: PlannedUsage['perUserDayTotals'] }> {
  const { organization, actorUser, memberIds, now } = args;

  const plan = buildSalesDemoUsagePlan(organization.id, memberIds, now);

  const featureIds = await upsertLookupIds(plan.usedFeatures, async unique => {
    await txn
      .insert(feature)
      .values(unique.map(value => ({ feature: value })))
      .onConflictDoNothing({ target: feature.feature });
    return txn
      .select({ value: feature.feature, id: feature.feature_id })
      .from(feature)
      .where(inArray(feature.feature, unique));
  });
  const modeIds = await upsertLookupIds(plan.usedModes, async unique => {
    await txn
      .insert(mode)
      .values(unique.map(value => ({ mode: value })))
      .onConflictDoNothing({ target: mode.mode });
    return txn
      .select({ value: mode.mode, id: mode.mode_id })
      .from(mode)
      .where(inArray(mode.mode, unique));
  });

  await resolveUsageDimensions(txn, usageV2DimensionValues(plan.rawRows), { remember: false });

  const creditResult = await grantEntityCreditForCategory(
    { user: actorUser, organization },
    {
      credit_category: 'sales-demo',
      counts_as_selfservice: false,
      amount_usd: (plan.seededMicrodollars + SALES_DEMO_REMAINING_MICRODOLLARS) / 1_000_000,
      dbOrTx: txn,
    }
  );
  if (!creditResult.success) {
    throw new Error(`Failed to grant credits: ${creditResult.message}`);
  }

  // A Drizzle insert names every column the schema declares, including retired ones a later
  // migration drops, so these inserts name their columns explicitly.
  const rawValues = plan.rawRows.map(
    row =>
      sql`(${row.id}::uuid, ${row.kilo_user_id}, ${row.organization_id}::uuid, ${row.cost}::bigint, ${row.input_tokens}::bigint, ${row.output_tokens}::bigint, ${row.cache_write_tokens}::bigint, ${row.cache_hit_tokens}::bigint, ${row.created_at}::timestamptz, ${row.provider}, ${row.model}, ${row.requested_model}, ${row.has_error}::boolean, ${row.inference_provider}, ${row.project_id})`
  );
  const metadataValues = plan.metadataRows.map(
    row =>
      sql`(${row.id}::uuid, ${featureIds.get(row.feature) ?? null}::integer, ${modeIds.get(row.mode) ?? null}::integer)`
  );
  for (let i = 0; i < rawValues.length; i += INSERT_CHUNK_SIZE) {
    await txn.execute(sql`
      WITH microdollar_usage_ins AS (
        INSERT INTO ${microdollar_usage} (
          id, kilo_user_id, organization_id, cost, input_tokens, output_tokens, cache_write_tokens,
          cache_hit_tokens, created_at, provider, model, requested_model, has_error,
          inference_provider, project_id
        )
        VALUES ${sql.join(rawValues.slice(i, i + INSERT_CHUNK_SIZE), sql`, `)}
        RETURNING *
      ), metadata_ins AS (
        INSERT INTO ${microdollar_usage_metadata} (id, feature_id, mode_id)
        VALUES ${sql.join(metadataValues.slice(i, i + INSERT_CHUNK_SIZE), sql`, `)}
        RETURNING *
      ), ${microdollarUsageV2Insert}
    `);
  }

  await applySalesDemoOrganizationUsage(txn, organization.id, plan.perUserDayTotals);

  await txn
    .update(organizations)
    .set({
      settings: {
        ...demoOrganizationSettings(now),
        sales_demo_seeded_microdollars: plan.seededMicrodollars,
        enable_usage_limits: true,
      },
    })
    .where(eq(organizations.id, organization.id));

  for (const memberId of memberIds.slice(0, 3)) {
    await updateOrganizationUserLimit(
      organization.id,
      memberId,
      DEFAULT_MEMBER_DAILY_LIMIT_USD,
      'daily',
      txn
    );
  }

  return {
    seededMicrodollars: plan.seededMicrodollars,
    perUserDayTotals: plan.perUserDayTotals,
  };
}
