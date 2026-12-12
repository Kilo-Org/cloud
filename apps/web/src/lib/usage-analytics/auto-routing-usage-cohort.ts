import { sql, type SQL } from 'drizzle-orm';

export const ROUTING_CLASSIFIER_MODEL = 'auto-routing/classifier';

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
