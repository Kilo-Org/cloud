import { z } from 'zod';
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import type { ProdMetrics, ShadowMetrics } from './schema';

type ClassifiedDecisionGroup = {
  n: number;
  sampled: boolean;
  route: string;
  cacheHit: boolean | null;
  cost: number | null;
};

export function estimateClassifiedMetrics(
  groups: readonly ClassifiedDecisionGroup[],
  sampleRate: number
) {
  const sampledWeight = sampleRate > 0 ? 1 / sampleRate : 0;
  let classifiedCount = 0;
  let cacheCount = 0;
  let cacheHits = 0;
  let costCount = 0;
  let costTotal = 0;
  const routeCounts: Record<string, number> = {};
  for (const group of groups) {
    const weightedCount = group.n * (group.sampled ? sampledWeight : 1);
    classifiedCount += weightedCount;
    routeCounts[group.route] = (routeCounts[group.route] ?? 0) + weightedCount;
    if (group.cacheHit !== null) {
      cacheCount += weightedCount;
      if (group.cacheHit) cacheHits += weightedCount;
    }
    if (group.cost !== null) {
      costCount += weightedCount;
      costTotal += group.cost * weightedCount;
    }
  }
  return {
    cacheHitRate: cacheCount ? cacheHits / cacheCount : null,
    classifierPerRequestUsd: costCount ? costTotal / costCount : null,
    routeMix: classifiedCount
      ? Object.fromEntries(
          Object.entries(routeCounts).map(([route, n]) => [route, n / classifiedCount])
        )
      : {},
  };
}

export const ShadowDecisionGroupSchema = z.object({
  n: z.number().int().nonnegative(),
  sampled: z.boolean(),
  differs: z.boolean(),
  sessionId: z.string().nullable(),
  decidedModel: z.string().nullable(),
});
type ShadowDecisionGroup = z.infer<typeof ShadowDecisionGroupSchema>;

export function estimateShadowMetrics(
  groups: readonly ShadowDecisionGroup[],
  sampleRate: number
): ShadowMetrics {
  let observedDecisions = 0;
  let decisions = 0;
  let differs = 0;
  for (const group of groups) {
    observedDecisions += group.n;
    const weightedCount = group.n * (group.sampled ? (sampleRate > 0 ? 1 / sampleRate : 0) : 1);
    decisions += weightedCount;
    if (group.differs) differs += weightedCount;
  }
  return {
    observedDecisions,
    differsRate: sampleRate > 0 && decisions > 0 ? differs / decisions : null,
    outcomesByDecidedModel: null,
  };
}

export const AUTO_MODEL_ALLOWLIST = [
  KILO_AUTO_MODEL_TIERS.efficient.id,
  KILO_AUTO_MODEL_TIERS.balanced.id,
] as const;

export const AUTO_MODEL_JOIN_SQL = 'JOIN auto_model am ON am.auto_model_id = meta.auto_model_id';
export const USAGE_JOIN_SQL = 'JOIN microdollar_usage usage ON usage.id = meta.id';

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function autoModelAllowlistPredicateSql(): string {
  return `am.auto_model IN (${AUTO_MODEL_ALLOWLIST.map(sqlStringLiteral).join(', ')})`;
}

export function productionScoreboardWindowPredicatesSql(window: ProdMetrics['window']): string {
  const start = sqlStringLiteral(window.start);
  const end = sqlStringLiteral(window.end);
  return `meta.created_at >= ${start}::timestamptz
  AND meta.created_at < ${end}::timestamptz
  AND usage.created_at >= ${start}::timestamptz
  AND usage.created_at < ${end}::timestamptz`;
}

export const PRODUCTION_AGGREGATE_COLUMNS = [
  'n',
  'p50',
  'p90',
  'p99',
  'mean_usd',
  'p50_usd',
  'cache_share',
] as const;

export type ProductionAggregateColumn = (typeof PRODUCTION_AGGREGATE_COLUMNS)[number];

const PRODUCTION_AGGREGATE_EXPRESSIONS: Record<ProductionAggregateColumn, string> = {
  n: 'count(meta.latency)',
  p50: 'percentile_cont(0.5) WITHIN GROUP (ORDER BY meta.latency)',
  p90: 'percentile_cont(0.9) WITHIN GROUP (ORDER BY meta.latency)',
  p99: 'percentile_cont(0.99) WITHIN GROUP (ORDER BY meta.latency)',
  mean_usd: 'avg(usage.cost)::double precision / 1000000',
  p50_usd: 'percentile_cont(0.5) WITHIN GROUP (ORDER BY usage.cost) / 1000000',
  cache_share: 'sum(usage.cache_hit_tokens)::double precision / nullif(sum(usage.input_tokens), 0)',
};

export function productionAggregateQuery(window: ProdMetrics['window']): string {
  const columns = PRODUCTION_AGGREGATE_COLUMNS.map(
    column => `${PRODUCTION_AGGREGATE_EXPRESSIONS[column]} AS ${column}`
  ).join(',\n  ');
  return `BEGIN READ ONLY;
SET LOCAL statement_timeout='55s';
SELECT
  ${columns}
FROM microdollar_usage_metadata meta
${AUTO_MODEL_JOIN_SQL}
${USAGE_JOIN_SQL}
WHERE ${autoModelAllowlistPredicateSql()}
  AND ${productionScoreboardWindowPredicatesSql(window)};
ROLLBACK;`;
}

export function shadowOutcomesQuery(
  window: ProdMetrics['window'],
  groups: readonly ShadowDecisionGroup[]
): string {
  const pairs = groups
    .filter(group => group.sessionId && group.decidedModel)
    .map(({ sessionId, decidedModel }) => ({ sessionId, decidedModel }));
  const cohort = sqlStringLiteral(JSON.stringify(pairs));
  return `BEGIN READ ONLY;
SET LOCAL statement_timeout='55s';
SET LOCAL standard_conforming_strings=on;
WITH decisions AS (
  SELECT DISTINCT "sessionId", "decidedModel"
  FROM jsonb_to_recordset(${cohort}::jsonb) AS d("sessionId" text, "decidedModel" text)
), outcomes AS (
  SELECT
    d."decidedModel" AS model,
    count(*) AS requests,
    avg((meta.status_code >= 400)::int)::double precision AS "errorRate",
    avg(meta.cancelled::int)::double precision AS "abortRate",
    avg(usage.input_tokens)::double precision AS "inputTokensPerRequest",
    avg(usage.output_tokens)::double precision AS "outputTokensPerRequest",
    avg(usage.cache_hit_tokens)::double precision AS "cacheReadTokensPerRequest",
    avg(usage.cost)::double precision / 1000000 AS "costUsdPerRequest"
  FROM decisions d
  JOIN microdollar_usage_metadata meta ON meta.session_id = d."sessionId"
  ${USAGE_JOIN_SQL} AND usage.model = d."decidedModel"
  ${AUTO_MODEL_JOIN_SQL}
  WHERE ${autoModelAllowlistPredicateSql()}
    AND ${productionScoreboardWindowPredicatesSql(window)}
  GROUP BY d."decidedModel"
)
SELECT coalesce(jsonb_object_agg(model, to_jsonb(outcomes) - 'model'), '{}'::jsonb) AS shadow_outcomes
FROM outcomes;
ROLLBACK;`;
}
