import { sql, type SQL } from 'drizzle-orm';

import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { estimatedManualUsageSql } from '@/lib/usage-analytics/manual-selection';
import { loadManualNonChatModelIds } from '@/lib/usage-analytics/manual-selection-catalog';
import {
  AUTO_SELECTION_MODELS,
  type UsageSelection,
} from '@/routers/auto-routing-analytics-schemas';

/**
 * Bind one inventory to the whole summary, including a retry on stored hours.
 * Summary uses the general reader. Live rows supply model names and project
 * text, while hourly and daily rows supply lookup IDs for the same estimate.
 */
export async function loadUsageSelectionSql({
  isSalesDemo,
}: {
  isSalesDemo: boolean;
}): Promise<SQL<UsageSelection>> {
  const manual = estimatedManualUsageSql({
    isSalesDemo,
    nonChatModelIds: isSalesDemo ? null : await loadManualNonChatModelIds(),
  });
  const classifier = sql`(
    u.model_id = (SELECT usage_model_id FROM usage_model WHERE usage_model = ${ROUTING_CLASSIFIER_MODEL})
    OR u.model = ${ROUTING_CLASSIFIER_MODEL}
  ) IS TRUE`;
  const auto = sql`u.auto_model_id IN (
    SELECT auto_model_id FROM auto_model
    WHERE auto_model = ANY(${sql.param([...AUTO_SELECTION_MODELS])}::text[])
  )`;
  return sql<UsageSelection>`(CASE
    WHEN ${classifier} THEN 'classifier'
    WHEN ${auto} THEN 'auto'
    WHEN ${manual} THEN 'manual'
    ELSE 'unknown'
  END)`;
}
