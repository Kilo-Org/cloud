import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import {
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { ROUTING_CLASSIFIER_MODEL } from './auto-routing-usage-cohort';

// Matches the cap in the usage_hourly dictionaries.
export const DIMENSION_MAX_LENGTH = 256;

function knownCode(column: SQL, codes: Record<string, number>): SQL {
  return sql`CASE WHEN ${column} = ANY(${sql.param(Object.values(codes))}::smallint[]) THEN ${column} END`;
}

/**
 * One row per persisted usage call for a half-open rollup slice. Keep both
 * timestamp predicates so PostgreSQL can range-scan usage and metadata by time.
 * Apply the report's authorized organization scope before aggregating or joining turns.
 *
 * `metadataById` matches metadata on its id alone, for a read scoped to a few
 * organizations whose seeded metadata has no `created_at`, such as a sales demo.
 */
export function usageHourlyRequestSource(
  start: string,
  end: string,
  {
    metadataById = false,
    start: metadataStart = start,
    end: metadataEnd = end,
  }: { metadataById?: boolean; start?: string; end?: string } = {}
): SQL {
  const isClassifier = sql`mu.model IS NOT DISTINCT FROM ${ROUTING_CLASSIFIER_MODEL}`;
  const metadataWindow = metadataById
    ? sql``
    : sql`
      AND meta.created_at >= ${metadataStart}
      AND meta.created_at < ${metadataEnd}`;
  return sql`
    SELECT
      mu.id AS usage_id,
      mu.created_at,
      mu.kilo_user_id,
      mu.organization_id,
      meta.id IS NOT NULL AS has_metadata,
      meta.api_kind_id,
      left(mu.model, ${DIMENSION_MAX_LENGTH}) AS model,
      left(mu.requested_model, ${DIMENSION_MAX_LENGTH}) AS requested_model,
      meta.auto_model_id,
      left(mu.provider, ${DIMENSION_MAX_LENGTH}) AS provider,
      left(mu.inference_provider, ${DIMENSION_MAX_LENGTH}) AS inference_provider,
      meta.feature_id,
      meta.mode_id,
      left(mu.project_id, ${DIMENSION_MAX_LENGTH}) AS project,
      COALESCE(meta.is_user_byok, false) AS is_user_byok,
      COALESCE(meta.is_free, false) AS is_free,
      nullif(meta.session_id, '') AS session_id,
      nullif(meta.parent_session_id, '') AS parent_session_id,
      -- Not recorded yet; a later change supplies the client request ID used to match closed turns.
      NULL::text AS client_request_id,
      ${knownCode(sql`meta.task_type`, TASK_TYPE_CODES)} AS task_type,
      ${knownCode(sql`meta.subtask_type`, SUBTASK_TYPE_CODES)} AS subtask_type,
      ${knownCode(sql`meta.routing_outcome`, ROUTING_OUTCOME_CODES)} AS routing_outcome,
      meta.picked_model_id,
      meta.picked_variant_id,
      meta.routing_table_version_id,
      mu.input_tokens,
      mu.output_tokens,
      mu.cache_write_tokens,
      mu.cache_hit_tokens,
      mu.cost AS cost_microdollars,
      ${isClassifier} AS is_classifier,
      CASE WHEN ${isClassifier} THEN 0 ELSE 1 END AS non_classifier_request_count,
      CASE WHEN ${isClassifier} THEN 0 ELSE mu.cost END AS non_classifier_cost_microdollars,
      CASE WHEN ${isClassifier} THEN mu.cost ELSE 0 END AS classifier_cost_microdollars,
      meta.market_cost,
      mu.has_error,
      meta.cancelled,
      meta.latency,
      meta.generation_time
    FROM microdollar_usage mu
    LEFT JOIN microdollar_usage_metadata meta
      ON meta.id = mu.id${metadataWindow}
    WHERE mu.created_at >= ${start}
      AND mu.created_at < ${end}
  `;
}
