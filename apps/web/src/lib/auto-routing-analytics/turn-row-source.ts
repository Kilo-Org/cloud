import { sql, type SQL } from 'drizzle-orm';

import { MANUAL_REQUEST_LABEL_STATUS_CODES } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';
import { timedUsageQuery } from '@/lib/usage-query';
import type { CostSource } from '@/routers/usage-analytics-schemas';
import {
  buildTurnComparison,
  type TurnComparison,
  type TurnComparisonRules,
} from './turn-comparison';
import type {
  ClosedTurnInput,
  ClosedTurnReason,
  LabelAttemptInput,
  RequestLabelInput,
  RequestLabelStatus,
  TurnGroupingInput,
  UsageAttemptInput,
} from './turn-grouping';

/**
 * The database read behind the turn comparison: the closed turns of one organization and
 * period, its usage attempts from the shared usage request source, and the manual label of
 * each attempt, as the inputs of `buildTurnComparison`. Callers authorize the organization;
 * every statement here is scoped to it.
 */

/** Longest period one read accepts, until a replica plan for larger windows is recorded. */
export const TURN_COMPARISON_MAX_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

/** How long before the period start a turn's usage may begin. */
export const TURN_USAGE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

const ISO_MS_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

export type TurnRowsInput = {
  organizationId: string;
  /** Turns closed in [start, end), as ISO times. */
  period: { start: string; end: string };
  /** Billed `cost` by default; `market` reads the market cost, zero when not recorded. */
  costSource?: CostSource;
};

export type TurnRows = Pick<
  TurnGroupingInput,
  'closedTurns' | 'usage' | 'labelAttempts' | 'requestLabels'
>;

const LABEL_STATUS_BY_CODE = new Map<number, RequestLabelStatus>(
  Object.entries(MANUAL_REQUEST_LABEL_STATUS_CODES).map(([status, code]) => [
    code,
    status as RequestLabelStatus,
  ])
);

function iso(column: SQL): SQL {
  return sql`to_char(${column} AT TIME ZONE 'UTC', ${ISO_MS_FORMAT})`;
}

/** Checks the period and returns its usage window, which starts one lookback earlier. */
export function turnReadWindow(period: TurnRowsInput['period']): {
  usageStart: string;
  start: string;
  end: string;
} {
  const startMs = Date.parse(period.start);
  const endMs = Date.parse(period.end);
  if (!(startMs < endMs)) throw new Error('period start must be before its end');
  if (endMs - startMs > TURN_COMPARISON_MAX_PERIOD_MS) {
    throw new Error('period must not be longer than 7 days');
  }
  return {
    usageStart: new Date(startMs - TURN_USAGE_LOOKBACK_MS).toISOString(),
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
  };
}

type ClosedTurnRow = {
  kilo_user_id: string;
  session_id: string;
  turn_message_id: string;
  organization_id: string | null;
  closed_at: string;
  reason: ClosedTurnReason;
  auto: boolean | null;
  continuation_message_ids: string[];
};

type UsageRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
  cost: string | number;
  has_error: boolean;
  model: string | null;
  auto_model: string | null;
  session_id: string | null;
  client_request_id: string | null;
  task_type: number | null;
  label_user_id: string | null;
  request_claim: string | null;
  label_status: number | null;
  label_task_type: number | null;
};

/**
 * The usage of the organization in the window, one row per billed attempt, with the label
 * attempt of its usage id and the request label of that attempt's claim and user. The label
 * attempt's user is returned as stored, read from its numeric id, so the grouping core rejects
 * one that names another user.
 */
export function turnUsageSql(
  organizationId: string,
  window: { usageStart: string; end: string },
  costSource: CostSource
): SQL {
  const cost = costSource === 'market' ? sql`COALESCE(r.market_cost, 0)` : sql`r.cost_microdollars`;
  return sql`
    SELECT
      r.usage_id::text AS id,
      r.kilo_user_id,
      r.organization_id::text AS organization_id,
      ${iso(sql`r.created_at`)} AS created_at,
      ${cost} AS cost,
      r.has_error,
      r.model,
      am.auto_model,
      r.session_id,
      r.client_request_id,
      r.task_type,
      u.id AS label_user_id,
      a.request_claim,
      l.status AS label_status,
      l.task_type AS label_task_type
    FROM (${usageHourlyRequestSource(window.usageStart, window.end)}) r
    LEFT JOIN auto_model am ON am.auto_model_id = r.auto_model_id
    LEFT JOIN manual_request_label_attempts a ON a.usage_id = r.usage_id
    LEFT JOIN kilocode_users u ON u.user_numeric_id = a.user_numeric_id
    LEFT JOIN manual_request_labels l
      ON l.request_claim = a.request_claim AND l.user_numeric_id = a.user_numeric_id
    WHERE r.organization_id = ${organizationId}
  `;
}

/**
 * The organization's turns closed in the period. A resumed session closes a continuation of an
 * earlier turn under its own row, keyed by the continuation's message id, which the earlier row
 * already lists. Such a row is part of that turn, not a new one: it is left out, and its
 * continuation ids, and those of any row it continues in turn, are added to the turn's own.
 * The turn keeps its own close time and reason. The fold stays within the organization, and
 * of two rows that list each other, the earlier close is kept.
 */
export function closedTurnsSql(
  organizationId: string,
  window: { start: string; end: string }
): SQL {
  return sql`
    WITH RECURSIVE turns AS (
      SELECT t.*
      FROM session_closed_turns t
      WHERE t.organization_id = ${organizationId}
        AND t.closed_at >= ${window.start}
        AND t.closed_at < ${window.end}
        AND NOT EXISTS (
          SELECT 1
          FROM session_closed_turns earlier
          WHERE earlier.kilo_user_id = t.kilo_user_id
            AND earlier.session_id = t.session_id
            AND earlier.organization_id IS NOT DISTINCT FROM t.organization_id
            AND t.turn_message_id = ANY(earlier.continuation_message_ids)
            AND (earlier.closed_at, earlier.turn_message_id) < (t.closed_at, t.turn_message_id)
        )
    ),
    resumed AS (
      SELECT t.kilo_user_id, t.session_id, t.turn_message_id AS turn_id,
        t.continuation_message_ids AS ids
      FROM turns t
      UNION
      SELECT r.kilo_user_id, r.session_id, r.turn_id, c.continuation_message_ids
      FROM resumed r
      JOIN session_closed_turns c
        ON c.kilo_user_id = r.kilo_user_id
        AND c.session_id = r.session_id
        AND c.organization_id IS NOT DISTINCT FROM ${organizationId}
        AND c.turn_message_id = ANY(r.ids)
    )
    SELECT
      t.kilo_user_id,
      t.session_id,
      t.turn_message_id,
      t.organization_id::text AS organization_id,
      ${iso(sql`t.closed_at`)} AS closed_at,
      t.reason,
      t.auto,
      ARRAY(
        SELECT DISTINCT id
        FROM resumed r, unnest(r.ids) AS id
        WHERE r.kilo_user_id = t.kilo_user_id
          AND r.session_id = t.session_id
          AND r.turn_id = t.turn_message_id
        ORDER BY id
      ) AS continuation_message_ids
    FROM turns t
  `;
}

export function mapTurnRows(closed: ClosedTurnRow[], usageRows: UsageRow[]): TurnRows {
  const closedTurns: ClosedTurnInput[] = closed.map(row => ({
    kiloUserId: row.kilo_user_id,
    sessionId: row.session_id,
    turnMessageId: row.turn_message_id,
    organizationId: row.organization_id,
    closedAt: row.closed_at,
    reason: row.reason,
    auto: row.auto,
    continuationMessageIds: row.continuation_message_ids,
  }));
  const usage: UsageAttemptInput[] = [];
  const labelAttempts: LabelAttemptInput[] = [];
  const requestLabels = new Map<string, RequestLabelInput>();
  for (const row of usageRows) {
    usage.push({
      id: row.id,
      kiloUserId: row.kilo_user_id,
      organizationId: row.organization_id,
      createdAt: row.created_at,
      costMicrodollars: Number(row.cost),
      hasError: row.has_error,
      model: row.model,
      autoModel: row.auto_model,
      sessionId: row.session_id,
      clientRequestId: row.client_request_id,
      taskTypeCode: row.task_type,
    });
    if (row.label_user_id === null || row.request_claim === null) continue;
    labelAttempts.push({
      usageId: row.id,
      kiloUserId: row.label_user_id,
      requestClaim: row.request_claim,
    });
    const status =
      row.label_status === null ? undefined : LABEL_STATUS_BY_CODE.get(row.label_status);
    if (status === undefined) continue;
    requestLabels.set(`${row.label_user_id}\u0000${row.request_claim}`, {
      kiloUserId: row.label_user_id,
      requestClaim: row.request_claim,
      status,
      taskTypeCode: row.label_task_type,
    });
  }
  return { closedTurns, usage, labelAttempts, requestLabels: [...requestLabels.values()] };
}

/**
 * The earliest close time of the organization's closed turns, as an ISO time, or null when it
 * has none. It reads every closed turn of the organization, whatever the period.
 */
export function closedTurnsAvailableSinceSql(organizationId: string): SQL {
  return sql`
    SELECT ${iso(sql`min(t.closed_at)`)} AS since
    FROM session_closed_turns t
    WHERE t.organization_id = ${organizationId}
  `;
}

export type TurnRowsRead = TurnRows & { closedTurnsAvailableSince: string | null };

/**
 * Reads the comparison inputs of one organization and period, and when its closed turns start,
 * in one read-only snapshot.
 */
export async function readTurnRows(input: TurnRowsInput, route: string): Promise<TurnRowsRead> {
  const window = turnReadWindow(input.period);
  return timedUsageQuery(
    {
      db: readDb,
      route,
      queryLabel: 'turn_comparison_rows',
      scope: 'org',
      period: `${window.start}/${window.end}`,
      omitErrorMessage: true,
      snapshot: true,
    },
    async tx => {
      const since = await tx.execute<{ since: string | null }>(
        closedTurnsAvailableSinceSql(input.organizationId)
      );
      const closed = await tx.execute<ClosedTurnRow>(closedTurnsSql(input.organizationId, window));
      const usage = await tx.execute<UsageRow>(
        turnUsageSql(input.organizationId, window, input.costSource ?? 'cost')
      );
      return {
        ...mapTurnRows(closed.rows, usage.rows),
        closedTurnsAvailableSince: since.rows[0]?.since ?? null,
      };
    }
  );
}

/**
 * The turn comparison of one authorized organization and period, with the start of its closed
 * turns.
 */
export async function getTurnComparison(
  input: TurnRowsInput & { rules?: Partial<TurnComparisonRules> },
  route: string
): Promise<TurnComparison & { closedTurnsAvailableSince: string | null }> {
  const { closedTurnsAvailableSince, ...rows } = await readTurnRows(input, route);
  const comparison = buildTurnComparison({
    organizationId: input.organizationId,
    period: input.period,
    usageLookbackMs: TURN_USAGE_LOOKBACK_MS,
    rules: input.rules,
    ...rows,
  });
  return { ...comparison, closedTurnsAvailableSince };
}
