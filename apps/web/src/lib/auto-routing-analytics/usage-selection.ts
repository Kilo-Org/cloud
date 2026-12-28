import { sql, type SQL } from 'drizzle-orm';

import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import {
  AUTO_SELECTION_MODELS,
  type UsageSelection,
} from '@/routers/auto-routing-analytics-schemas';

/**
 * The selection of a row of `taskRowSource`, as `UsageSelection` text. It reads
 * only columns every branch of the source carries: the Auto alias id, which
 * rollup, routing and live rows all store as an `auto_model` id, and the served
 * model, which rollup and routing rows store as a `usage_model` id and live
 * rows as text. So an hour's usage is classified the same way whichever branch
 * reads it.
 *
 * The classifier comes first, whatever its alias. Then the Efficient and
 * Frontier aliases are `auto`, no alias or the empty alias is `manual`, and any
 * other alias is `unknown`.
 */
export function usageSelectionSql(): SQL<UsageSelection> {
  const classifier = sql`(
    u.model_id = (SELECT usage_model_id FROM usage_model WHERE usage_model = ${ROUTING_CLASSIFIER_MODEL})
    OR u.model = ${ROUTING_CLASSIFIER_MODEL}
  ) IS TRUE`;
  const aliasIn = (aliases: readonly string[]) =>
    sql`u.auto_model_id IN (SELECT auto_model_id FROM auto_model WHERE auto_model = ANY(${sql.param([...aliases])}::text[]))`;
  return sql<UsageSelection>`(CASE
    WHEN ${classifier} THEN 'classifier'
    WHEN ${aliasIn(AUTO_SELECTION_MODELS)} THEN 'auto'
    WHEN u.auto_model_id IS NULL OR ${aliasIn([''])} THEN 'manual'
    ELSE 'unknown'
  END)`;
}
