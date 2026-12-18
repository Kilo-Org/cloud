import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import {
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
  type GatewayApiKind,
} from '@kilocode/usage-contracts';
import { BENCHMARK_PROJECT_PREFIX } from '@kilocode/auto-routing-contracts';
import { LOOKUP_VALUE_MAX_LENGTH } from '@kilocode/db/lookup-ids';
import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  MODEL_REWRITE_EXEMPT_MODELS,
  MODEL_REWRITE_EXEMPT_PREFIXES,
} from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';
import { ROUTING_CLASSIFIER_MODEL } from './auto-routing-usage-cohort';

function knownCode(column: SQL, codes: Record<string, number>): SQL {
  return sql`CASE WHEN ${column} = ANY(${sql.param(Object.values(codes))}::smallint[]) THEN ${column} END`;
}

/** The API kinds whose usage rows are model answers the gateway resolved from the request. */
const ANSWER_API_KINDS = [
  'chat_completions',
  'messages',
  'responses',
  'generate_content',
  'fim_completions',
] as const satisfies readonly GatewayApiKind[];

/**
 * Usage from this time on carries what the direct-selection rule needs. Benchmark requests are
 * tagged with the reserved benchmark project from then on, so an earlier benchmark request looks
 * like a direct one, and earlier usage stays unknown.
 */
export const DIRECT_SELECTION_COVERAGE_START = '2026-11-24T00:00:00.000Z';

/**
 * Whether a usage row names a router alias, given its `auto_model_id` and the
 * `auto_model.auto_model` column joined with
 * `LEFT JOIN auto_model am ON am.auto_model_id = meta.auto_model_id` (the primary key, so the
 * join adds no rows).
 *
 * The first argument must be the usage row's own `meta.auto_model_id`, never the joined
 * `am.auto_model_id`: the joined id is NULL when no row matches, which would turn an unmatched
 * id into a missing alias. A NULL id and a matched alias that is empty or only spaces read as
 * missing. No foreign key guarantees the match, so an id without a match reads as present: a
 * direct request has to be proven.
 *
 * `btrim` strips only plain spaces, so an alias of tabs or non-breaking spaces counts as present.
 */
export function hasRouterAliasSql(autoModelId: SQL, autoModelAlias: SQL): SQL {
  return sql`(${autoModelId} IS NOT NULL AND COALESCE(btrim(${autoModelAlias}) <> '', true))`;
}

/**
 * Whether the gateway served the model the request named, decided once per raw request from
 * persisted fields: true for a direct request, false for routed or upstream-aliased usage and
 * NULL when the row carries too little to tell.
 *
 * - Usage before `DIRECT_SELECTION_COVERAGE_START`, rows without metadata (so without an API
 *   kind), other API kinds and classifier overhead rows are NULL.
 * - FIM has no Auto and serves the model it names, so it follows the same rule as other answers.
 * - Auto, custom pools and signed routing decisions persist their router alias.
 * - Benchmark case requests persist a project under the reserved prefix. Ad hoc requests from
 *   the benchmark service's admin debug command carry no such project and count as direct.
 * - `kilo-auto/` ids, upstream aliases such as `~vendor/x-latest` and `openrouter/auto`, and
 *   the other rewrite-exempt models resolve to another model, so they are not direct.
 * - Otherwise the persisted requested model is the id the request named, so it is direct.
 */
function directSelectionSql(isClassifier: SQL): SQL {
  const requested = sql`mu.requested_model`;
  const nonDirectModel = sql.join(
    [
      ...[KILO_AUTO_MODEL_PREFIX, ...MODEL_REWRITE_EXEMPT_PREFIXES].map(
        prefix => sql`starts_with(${requested}, ${prefix})`
      ),
      sql`${requested} = ANY(${sql.param([...MODEL_REWRITE_EXEMPT_MODELS])}::text[])`,
    ],
    sql` OR `
  );
  return sql`CASE
        WHEN mu.created_at < ${DIRECT_SELECTION_COVERAGE_START}
          OR ak.api_kind IS NULL
          OR ak.api_kind <> ALL(${sql.param([...ANSWER_API_KINDS])}::text[])
          OR ${isClassifier}
          THEN NULL
        WHEN ${hasRouterAliasSql(sql`meta.auto_model_id`, sql`am.auto_model`)} THEN false
        WHEN starts_with(mu.project_id, ${`${BENCHMARK_PROJECT_PREFIX} `}) THEN false
        WHEN ${requested} IS NULL OR ${requested} = '' THEN false
        WHEN ${nonDirectModel} THEN false
        ELSE true
      END`;
}

/**
 * One row per persisted usage call for a half-open rollup slice. Keep both
 * timestamp predicates so PostgreSQL can range-scan usage and metadata by time.
 * Apply the report's authorized organization scope before aggregating or joining turns.
 *
 * `metadataById` matches metadata on its id alone, for a read scoped to a few
 * organizations whose seeded metadata has no `created_at`, such as a sales demo.
 *
 * `metadata_created_at` is the joined metadata row's `created_at`, NULL when no metadata row
 * joins, so a reader can apply the hourly builder's five-minute slice rule.
 * In metadataById mode the joined timestamp can be NULL or synthetic for sales-demo data.
 * To establish a production hourly match, exclude demo usage and require both timestamps
 * to fall in the same builder slice.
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
      meta.created_at AS metadata_created_at,
      meta.api_kind_id,
      left(mu.model, ${LOOKUP_VALUE_MAX_LENGTH}) AS model,
      left(mu.requested_model, ${LOOKUP_VALUE_MAX_LENGTH}) AS requested_model,
      meta.auto_model_id,
      left(mu.provider, ${LOOKUP_VALUE_MAX_LENGTH}) AS provider,
      left(mu.inference_provider, ${LOOKUP_VALUE_MAX_LENGTH}) AS inference_provider,
      meta.feature_id,
      meta.mode_id,
      left(mu.project_id, ${LOOKUP_VALUE_MAX_LENGTH}) AS project,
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
      ${directSelectionSql(isClassifier)} AS is_direct_selection,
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
    LEFT JOIN api_kind ak ON ak.api_kind_id = meta.api_kind_id
    LEFT JOIN auto_model am ON am.auto_model_id = meta.auto_model_id
    WHERE mu.created_at >= ${start}
      AND mu.created_at < ${end}
  `;
}
