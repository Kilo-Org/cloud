import 'server-only';

import { ROUTING_OUTCOME_CODES } from '@kilocode/usage-contracts';
import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { sql, type SQL } from 'drizzle-orm';

const PHASE_ONE_AUTO_MODELS = ['kilo-auto/efficient', 'kilo-auto/frontier'];

/** A dispatched model is selection evidence only when its usage metadata was found. */
export function usageAnswerSelection(autoModel: SQL, requestedModel: SQL): SQL {
  return sql`CASE
    WHEN ${autoModel} = ANY(${sql.param(PHASE_ONE_AUTO_MODELS)}::text[]) THEN 'auto'
    WHEN ${autoModel} IS NULL
      AND nullif(btrim(${requestedModel}), '') IS NOT NULL
      AND ${requestedModel} NOT LIKE ${`${KILO_AUTO_MODEL_PREFIX}%`} THEN 'manual'
    ELSE 'unknown'
  END`;
}

type Baseline = { model: string; variant: string | null };

/**
 * Daily cells for a caller's authorized report window and requested Auto alias.
 * The baseline is resolved for the report end or per subtask by the caller.
 * Counts and costs include unknown and fallback outcomes in totals and keep them
 * outside the savings cohort. Callers can attach benchmark coverage afterwards.
 */
export function usageDailyAnswerRows(
  where: SQL,
  baseline?: Baseline | null,
  { includePickedPair = false }: { includePickedPair?: boolean } = {}
): SQL {
  const routed = sql`u.routing_outcome = ${ROUTING_OUTCOME_CODES.auto}`;
  const pickedPair = includePickedPair
    ? sql`, u.picked_model_id, u.picked_variant_id`
    : sql.empty();
  return sql`
    SELECT
      to_char(u.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      u.task_type,
      u.subtask_type,
      u.mode_id,
      u.model_id${pickedPair},
      ${baseline?.model ?? null}::text AS baseline_model,
      ${baseline?.variant ?? null}::text AS baseline_variant,
      SUM(u.eligible_answer_count)::text AS eligible_answer_count,
      SUM(u.eligible_answer_cost_microdollars)::text AS eligible_answer_cost_microdollars,
      COALESCE(SUM(u.eligible_answer_count) FILTER (WHERE ${routed}), 0)::text AS savings_answer_count,
      COALESCE(SUM(u.eligible_answer_cost_microdollars) FILTER (WHERE ${routed}), 0)::text
        AS savings_answer_cost_microdollars,
      SUM(u.classifier_cost_microdollars)::text AS classifier_cost_microdollars
    FROM routing_usage_hourly u
    WHERE (${where})
    GROUP BY 1, 2, 3, 4, 5${pickedPair}
  `;
}
