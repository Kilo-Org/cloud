import type { db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { sql } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_code_reviews } from '@kilocode/db/schema';
import { CODE_REVIEW_BENIGN_TERMINAL_REASONS } from '@kilocode/db/schema-types';
import { codeReviewActivityTimestampSql } from '@/lib/code-reviews/dispatch/dispatch-constants';
import { modelNotFoundSqlCondition } from '@/lib/code-reviews/model-not-found';
import {
  ERROR_SPIKE_RATE_THRESHOLD,
  ERROR_SPIKE_WINDOW_MINUTES,
  SLOW_REVIEW_DURATION_MINUTES,
  SLOW_REVIEW_RATE_THRESHOLD,
  SLOW_REVIEW_WINDOW_MINUTES,
} from './thresholds';

type AlertingDb = Pick<typeof defaultDb, 'execute'>;
type CountValue = string | number | bigint | null | undefined;

export type SlowReviewsAlertDetails = {
  kind: 'slow_reviews';
  rate: number;
  startedCount: number;
  slowCount: number;
  windowMinutes: number;
  durationMinutes: number;
};

export type ErrorSpikeAlertDetails = {
  kind: 'error_spike';
  rate: number;
  startedCount: number;
  errorCount: number;
  windowMinutes: number;
  topReason?: string;
  topReasonCount?: number;
};

export type CodeReviewAlertDetails = SlowReviewsAlertDetails | ErrorSpikeAlertDetails;

export type CodeReviewAlertEvaluation =
  | { tripped: false }
  | { tripped: true; details: CodeReviewAlertDetails };

type SlowReviewsRow = {
  started_count: CountValue;
  slow_count: CountValue;
};

type ErrorSpikeRow = {
  started_count: CountValue;
  error_count: CountValue;
  top_reason: string | null;
  top_reason_count: CountValue;
};

const benignTerminalReasonsSql = sql`(${sql.join(
  CODE_REVIEW_BENIGN_TERMINAL_REASONS.map(reason => sql`${reason}`),
  sql.raw(', ')
)})`;
const systemFailureSql = sql`(
  status IN ('failed', 'interrupted')
  OR (status = 'cancelled' AND terminal_reason IS NOT NULL)
)`;
const modelNotFoundSql = modelNotFoundSqlCondition(sql`terminal_reason`, sql`error_message`);

function startedReviewsCteSql(windowMinutes: number) {
  return sql`
    started_reviews AS (
      SELECT
        status,
        terminal_reason,
        error_message,
        ${codeReviewActivityTimestampSql()} AS started_at_effective,
        COALESCE(completed_at, updated_at) AS completed_at_effective
      FROM ${cloud_agent_code_reviews}
      WHERE status NOT IN ('pending', 'queued')
        AND COALESCE(terminal_reason, '') <> 'abandoned'
        AND ${codeReviewActivityTimestampSql()} >= NOW() - (${windowMinutes} * INTERVAL '1 minute')
    )
  `;
}

function toNumber(value: CountValue): number {
  if (value === null || value === undefined) return 0;
  return Number(value) || 0;
}

function rate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return numerator / denominator;
}

export async function evaluateSlowReviews(
  database: AlertingDb
): Promise<CodeReviewAlertEvaluation> {
  const result = await database.execute<SlowReviewsRow>(sql`
    WITH ${startedReviewsCteSql(SLOW_REVIEW_WINDOW_MINUTES)}
    SELECT
      COUNT(*) AS started_count,
      COUNT(*) FILTER (
        WHERE CASE
          WHEN status = 'running'
            THEN NOW() - started_at_effective > (${SLOW_REVIEW_DURATION_MINUTES} * INTERVAL '1 minute')
          ELSE completed_at_effective - started_at_effective > (${SLOW_REVIEW_DURATION_MINUTES} * INTERVAL '1 minute')
        END
      ) AS slow_count
    FROM started_reviews
  `);

  const row = result.rows[0];
  const startedCount = toNumber(row?.started_count);
  const slowCount = toNumber(row?.slow_count);
  const currentRate = rate(slowCount, startedCount);

  if (startedCount === 0 || currentRate < SLOW_REVIEW_RATE_THRESHOLD) {
    return { tripped: false };
  }

  return {
    tripped: true,
    details: {
      kind: 'slow_reviews',
      rate: currentRate,
      startedCount,
      slowCount,
      windowMinutes: SLOW_REVIEW_WINDOW_MINUTES,
      durationMinutes: SLOW_REVIEW_DURATION_MINUTES,
    },
  };
}

export async function evaluateErrorSpike(database: AlertingDb): Promise<CodeReviewAlertEvaluation> {
  const result = await database.execute<ErrorSpikeRow>(sql`
    WITH ${startedReviewsCteSql(ERROR_SPIKE_WINDOW_MINUTES)}, top_reason AS (
      SELECT COALESCE(NULLIF(terminal_reason, ''), 'unknown') AS reason, COUNT(*) AS count
      FROM started_reviews
      WHERE ${systemFailureSql}
        AND COALESCE(terminal_reason, '') NOT IN ${benignTerminalReasonsSql}
        AND NOT ${modelNotFoundSql}
      GROUP BY 1
      ORDER BY 2 DESC, 1 ASC
      LIMIT 1
    )
    SELECT
      COUNT(*) AS started_count,
      COUNT(*) FILTER (
        WHERE ${systemFailureSql}
          AND COALESCE(terminal_reason, '') NOT IN ${benignTerminalReasonsSql}
          AND NOT ${modelNotFoundSql}
      ) AS error_count,
      (SELECT reason FROM top_reason) AS top_reason,
      (SELECT count FROM top_reason) AS top_reason_count
    FROM started_reviews
  `);

  const row = result.rows[0];
  const startedCount = toNumber(row?.started_count);
  const errorCount = toNumber(row?.error_count);
  const currentRate = rate(errorCount, startedCount);

  if (startedCount === 0 || currentRate < ERROR_SPIKE_RATE_THRESHOLD) {
    return { tripped: false };
  }

  return {
    tripped: true,
    details: {
      kind: 'error_spike',
      rate: currentRate,
      startedCount,
      errorCount,
      windowMinutes: ERROR_SPIKE_WINDOW_MINUTES,
      ...(row?.top_reason ? { topReason: row.top_reason } : {}),
      ...(toNumber(row?.top_reason_count) > 0
        ? { topReasonCount: toNumber(row?.top_reason_count) }
        : {}),
    },
  };
}
