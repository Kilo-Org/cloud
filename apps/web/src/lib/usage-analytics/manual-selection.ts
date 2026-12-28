import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import { BENCHMARK_PROJECT_PREFIX } from '@kilocode/auto-routing-contracts';
import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { routedModelSql } from '@/lib/reported-model-sql';
import { ROUTING_CLASSIFIER_MODEL } from './auto-routing-usage-cohort';

const MANUAL_START = '2026-11-24T00:00:00.000Z';

// Usage attribution handles Kilo Auto separately from upstream routers. Both exclude Manual.
function routedRequestSql(model: SQL): SQL {
  return sql`(${routedModelSql(model)} OR starts_with(${model}, ${KILO_AUTO_MODEL_PREFIX}))`;
}

/** Only a missing ID or a known empty / space-only alias is absent. An unmatched ID is present. */
export function hasRouterAliasSql(id: SQL): SQL<boolean> {
  return sql<boolean>`(${id} IS NOT NULL AND ${id} NOT IN (
    SELECT auto_model_id FROM auto_model WHERE btrim(auto_model) = ''
  ))`;
}

type ManualSelection = {
  nonChatModelIds: readonly string[] | null;
  isSalesDemo: boolean;
};

/**
 * For a scoped usageSourceSql row u, including mixed windows. Match both identities, before
 * response-model rewriting. API kind is not retained, so historical Edit can look like FIM.
 * Guard nullable IDs explicitly so live text rows can skip the stored dictionary sets.
 * Bind one catalog per read, including retries. Null means no usable inventory.
 */
export function estimatedManualUsageSql({
  nonChatModelIds,
  isSalesDemo,
}: ManualSelection): SQL<boolean> {
  if (isSalesDemo || !nonChatModelIds?.length) return sql<boolean>`false`;

  const nonChat = sql`${sql.param([...nonChatModelIds])}::text[]`;
  const benchmark = `${BENCHMARK_PROJECT_PREFIX} `;
  return sql<boolean>`(
    u.hour >= ${MANUAL_START}::timestamptz
    AND NOT ${hasRouterAliasSql(sql`u.auto_model_id`)}
    AND CASE WHEN u.requested_model_id IS NULL THEN
      u.requested_model IS NOT NULL AND u.requested_model <> ''
      AND NOT (${routedRequestSql(sql`u.requested_model`)})
      AND u.requested_model <> ALL(${nonChat})
    ELSE u.requested_model_id IN (
      SELECT usage_model_id FROM usage_model
      WHERE usage_model <> '' AND NOT (${routedRequestSql(sql`usage_model`)})
        AND usage_model <> ALL(${nonChat})
    ) END
    AND u.model IS DISTINCT FROM ${ROUTING_CLASSIFIER_MODEL}
    AND (u.model = ANY(${nonChat})) IS NOT TRUE
    AND (u.model_id IS NULL OR u.model_id NOT IN (
      SELECT usage_model_id FROM usage_model
      WHERE usage_model = ${ROUTING_CLASSIFIER_MODEL} OR usage_model = ANY(${nonChat})
    ))
    AND starts_with(u.project, ${benchmark}) IS NOT TRUE
    AND (u.project_id IS NULL OR u.project_id NOT IN (
      SELECT usage_project_id FROM usage_project WHERE starts_with(usage_project, ${benchmark})
    ))
  ) IS TRUE`;
}
