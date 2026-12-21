import { sql, type SQL } from 'drizzle-orm';
import { AUTO_ROUTING_CLASSIFIER_USAGE_MODEL } from '@kilocode/auto-routing-contracts';

export const ROUTING_CLASSIFIER_MODEL = AUTO_ROUTING_CLASSIFIER_USAGE_MODEL;

/** The routing rollup's membership rule, independent of labels and outcomes. */
export function isAutoRoutingUsageCohort(autoModelId: SQL, isClassifier: SQL): SQL<boolean> {
  return sql<boolean>`(${autoModelId} IS NOT NULL OR (${isClassifier}) IS TRUE)`;
}

/** Match the exact served model in the shared usage dictionary, including classifiers without an alias. */
export function isAutoRoutingUsageRollupRow(autoModelId: SQL, servedModelId: SQL): SQL<boolean> {
  return isAutoRoutingUsageCohort(
    autoModelId,
    sql`${servedModelId} = (
      SELECT usage_model_id FROM usage_model WHERE usage_model = ${ROUTING_CLASSIFIER_MODEL}
    )`
  );
}
