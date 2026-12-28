import 'server-only';

import { sql, type SQL } from 'drizzle-orm';
import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/app-shared/organizations/model-access';
import { BENCHMARK_PROJECT_PREFIX } from '@kilocode/auto-routing-contracts';
import { usageIdTimestampSql } from '@kilocode/db/manual-request-label-time';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  api_kind,
  auto_model,
  kilocode_users,
  manual_request_label_attempts,
  manual_request_labels,
} from '@kilocode/db/schema';
import {
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
  type GatewayApiKind,
} from '@kilocode/usage-contracts';
import {
  MODEL_REWRITE_EXEMPT_MODELS,
  MODEL_REWRITE_EXEMPT_PREFIXES,
} from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';

function codesParam(codes: Record<string, number>): SQL {
  return sql`${sql.param(Object.values(codes))}::smallint[]`;
}

// First full UTC day when benchmark requests carry the reserved project prefix.
const DIRECT_SELECTION_START = '2026-11-24T00:00:00.000Z';
const ANSWER_API_KINDS = [
  'chat_completions',
  'messages',
  'responses',
  'generate_content',
] satisfies GatewayApiKind[];

// Only a resolved, space-trimmed empty alias needs direct-selection evidence.
// The request source caps names at 256 characters, well beyond all these prefixes and exact ids.
function directWithBlankAlias(): SQL {
  const routed = [KILO_AUTO_MODEL_PREFIX, ...MODEL_REWRITE_EXEMPT_PREFIXES].map(
    prefix => sql`starts_with(source.requested_model, ${prefix})`
  );
  return sql`(
    btrim(am.auto_model) = ''
    AND source.created_at >= ${DIRECT_SELECTION_START}
    AND ak.api_kind = ANY(${sql.param(ANSWER_API_KINDS)}::text[])
    AND starts_with(source.project, ${`${BENCHMARK_PROJECT_PREFIX} `}) IS NOT TRUE
    AND source.requested_model <> ''
    AND NOT (${sql.join(routed, sql` OR `)})
    AND source.requested_model <> ALL(${sql.param([...MODEL_REWRITE_EXEMPT_MODELS])}::text[])
  )`;
}

/**
 * At most one labelled row per non-classifier manual usage in [start, end).
 * The attempt is keyed by UUIDv7 mint time, independent of billing time. A retry
 * can point back to a different label month. Missing links remain unknown.
 * Apply the caller's authorized scope to `source` and aggregate on the server
 * before returning results, since the source includes usage and session ids.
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
      AND attempt.created_at = ${usageIdTimestampSql(sql`source.usage_id`)}
      AND attempt.user_numeric_id = usr.user_numeric_id
    JOIN ${manual_request_labels} label
      ON label.request_claim = attempt.request_claim
      AND label.created_at = attempt.label_created_at
      AND label.user_numeric_id = attempt.user_numeric_id
    LEFT JOIN ${auto_model} am ON am.auto_model_id = source.auto_model_id
    LEFT JOIN ${api_kind} ak ON ak.api_kind_id = source.api_kind_id
    WHERE NOT source.is_classifier
      AND (source.auto_model_id IS NULL OR ${directWithBlankAlias()})
      AND label.status = ${MANUAL_REQUEST_LABEL_STATUS_CODES.labelled}
      AND label.task_type = ANY(${codesParam(TASK_TYPE_CODES)})
      ${scope ? sql`AND (${scope})` : sql``}
  `;
}
