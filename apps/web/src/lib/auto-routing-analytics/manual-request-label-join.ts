import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  kilocode_users,
  manual_request_label_attempts,
  manual_request_labels,
} from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { isAutoRoutingUsageCohort } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';

function codesParam(codes: Record<string, number>): SQL {
  return sql`${sql.param(Object.values(codes))}::smallint[]`;
}

/**
 * The labelled manual usage rows of a half-open slice: every column of
 * `usageHourlyRequestSource`, plus `label_task_type` and `label_subtask_type`
 * from the request's manual label.
 *
 * Manual means no saved Auto alias and not the routing classifier; Auto rows
 * keep their routing label and never join, and empty-alias rows stay unknown.
 * Each usage row joins its own gateway attempt by usage id, the attempt's
 * partition key, and then its label by claim, the label's partition key, so each
 * lookup reads one partition of each table. The attempt and label must belong to
 * the usage row's user by numeric id, so an attempt recorded under another user
 * attaches no label. A usage row matches at most one label, so the rows
 * are a subset of the slice's manual usage and never fan out. Only labelled
 * requests with a known task code are returned; an unknown subtask code reads
 * as null. Everything else, including requests without an attempt, reads as
 * unknown to callers.
 *
 * `scope` is a condition on the request source aliased `source`, such as an
 * authorized organization or user filter, and applies before the label join.
 * The rows carry session and usage ids: aggregate them before they leave the
 * server.
 */
export function manualRequestLabelJoinSql(
  start: string,
  end: string,
  { scope, metadataWindow }: { scope?: SQL; metadataWindow?: { start: string; end: string } } = {}
): SQL {
  return sql`
    SELECT
      source.*,
      label.task_type AS label_task_type,
      CASE WHEN label.subtask_type = ANY(${codesParam(SUBTASK_TYPE_CODES)})
        THEN label.subtask_type END AS label_subtask_type
    FROM (${usageHourlyRequestSource(start, end, metadataWindow)}) AS source
    JOIN ${kilocode_users} usr ON usr.id = source.kilo_user_id
    JOIN ${manual_request_label_attempts} attempt
      ON attempt.usage_id = source.usage_id
      AND attempt.user_numeric_id = usr.user_numeric_id
    JOIN ${manual_request_labels} label
      ON label.request_claim = attempt.request_claim
      AND label.user_numeric_id = attempt.user_numeric_id
    WHERE NOT ${isAutoRoutingUsageCohort(sql`source.auto_model_id`, sql`source.is_classifier`)}
      AND label.status = ${MANUAL_REQUEST_LABEL_STATUS_CODES.labelled}
      AND label.task_type = ANY(${codesParam(TASK_TYPE_CODES)})
      ${scope ? sql`AND (${scope})` : sql``}
  `;
}
