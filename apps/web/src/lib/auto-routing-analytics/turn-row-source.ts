import { sql, type SQL } from 'drizzle-orm';

import { usageIdTimestampSql } from '@kilocode/db/manual-request-label-time';
import { MANUAL_REQUEST_LABEL_STATUS_CODES } from '@kilocode/db/schema';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { readDb, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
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

/**
 * How long before the period start a turn's usage may begin, and how long before its earliest
 * continuation's close the usage of a turn with continuations may begin.
 */
export const TURN_USAGE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * How long before the period start the usage of a turn with continuations may begin at most, so
 * the whole usage read stays within this span plus the period. Older continuation usage is not
 * read.
 */
export const TURN_USAGE_WIDENING_CAP_MS = 7 * 24 * 60 * 60 * 1000;

const CUT_OFF_TIMEOUT_MS = 1_000;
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

/**
 * Checks the period and returns its usage window, which starts one lookback earlier. Turns with
 * continuations may widen the usage read further back (`turnUsageStartAt`).
 */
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
  /** Earliest close of the rows folded into the turn, as an ISO time; null without any. */
  continuations_closed_from: string | null;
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

type TurnCutOffRow = { kilo_user_id: string; session_id: string; turn_message_id: string };

/** A user and session whose usage a widened read is limited to. */
export type TurnSession = { kiloUserId: string; sessionId: string };

/**
 * The usage of the organization in the window, one row per billed attempt, with the label
 * attempt keyed by usage id and UUIDv7 mint time. Billing time can differ. Follow the attempt's
 * exact label key even when a retry crossed a month boundary. Keep both parts in the grouping
 * key so a missing label cannot pick up another attempt's label for the same claim. The label
 * attempt's user is returned as stored, read from its numeric id, so the grouping core rejects
 * one that names another user.
 *
 * With `sessions`, only the usage of those users and sessions is read. The session ids are
 * matched on `microdollar_usage_metadata.session_id` within the metadata window, and the users and
 * sessions as pairs, bound as array parameters. These range and tuple predicates allow a selective
 * plan, such as one on `idx_microdollar_usage_metadata_session_id`; the planner chooses it.
 */
export function turnUsageSql(
  organizationId: string,
  window: { usageStart: string; end: string },
  costSource: CostSource,
  sessions?: readonly TurnSession[],
  metadataWindow = { start: window.usageStart, end: window.end }
): SQL {
  const cost = costSource === 'market' ? sql`COALESCE(r.market_cost, 0)` : sql`r.cost_microdollars`;
  const sessionFilter =
    sessions === undefined
      ? sql``
      : sql`
      AND r.usage_id IN (
        SELECT m.id
        FROM microdollar_usage_metadata m
        WHERE m.session_id = ANY(${sql.param([...new Set(sessions.map(s => s.sessionId))])}::text[])
          AND m.created_at >= ${metadataWindow.start}
          AND m.created_at < ${metadataWindow.end}
      )
      AND (r.kilo_user_id, r.session_id) IN (
        SELECT *
        FROM unnest(
          ${sql.param(sessions.map(s => s.kiloUserId))}::text[],
          ${sql.param(sessions.map(s => s.sessionId))}::text[]
        )
      )`;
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
      encode(a.request_claim, 'hex') || ':' || extract(epoch FROM a.label_created_at)::text
        AS request_claim,
      l.status AS label_status,
      l.task_type AS label_task_type
    FROM (${usageHourlyRequestSource(window.usageStart, window.end, metadataWindow)}) r
    LEFT JOIN auto_model am ON am.auto_model_id = r.auto_model_id
    LEFT JOIN manual_request_label_attempts a
      ON a.usage_id = r.usage_id
      AND a.created_at = ${usageIdTimestampSql(sql`r.usage_id`)}
    LEFT JOIN kilocode_users u ON u.user_numeric_id = a.user_numeric_id
    LEFT JOIN manual_request_labels l
      ON l.request_claim = a.request_claim
      AND l.created_at = a.label_created_at
      AND l.user_numeric_id = a.user_numeric_id
    WHERE r.organization_id = ${organizationId}${sessionFilter}
  `;
}

/**
 * The organization's turns closed in the period. A resumed session closes a continuation of an
 * earlier turn under its own row, keyed by the continuation's message id, which the earlier row
 * already lists. Such a row is part of that turn, not a new one: a row that another row of the
 * same organization, user and session lists, directly or through a chain of such rows, is left
 * out whatever the close times and message ids, and its continuation ids, and those of any row
 * it continues in turn, are added to the turn's own. The turn keeps its own close time and
 * reason. Of rows that list each other in a cycle that no other row lists, the earliest close,
 * then the lowest message id, is kept, so each isolated cycle returns one row.
 *
 * The turns are derived from the listings without building every ancestor pair. A row that no
 * other row lists is a turn, and every row a walk from those rows reaches is folded. The rows
 * left are reached only through cycles. Of those, a row that no row with an earlier close (then a
 * lower message id) lists is followed for as long as the rows it reaches close later, so a row
 * that this walk reaches from another row is not the earliest of its ancestors. Of the rows that
 * are, a row that another of them reaches has an ancestor outside its cycle and is folded; the
 * others are the turns of the isolated cycles. Membership between these steps is checked with set
 * operations, and each turn's continuation ids are gathered along the same listings.
 *
 * Each turn is counted once, in the period of its own close, and returns the earliest close of
 * the rows folded into it, from which its usage read is widened (`turnUsageStartAt`). A
 * continuation row closed outside the period can be read for the fold and still be left out of
 * the returned turns. Coverage of separate periods can overlap: when a continuation's eligible
 * usage matches its turn in the turn's period and is unmatched in an earlier period, which has no
 * turn for it, summing coverage over those periods counts that usage twice. Usage older than
 * `TURN_USAGE_WIDENING_CAP_MS` before the turn's period is not read for that turn, so it is
 * counted only in its own period. Turns are never counted twice.
 *
 * `session_rows` reads every row of the organization in each user and session that has a row in
 * the period, whatever its close time: the fold is limited to those sessions, not by time. A
 * lower bound of `closedTurnsAvailableSince` would exclude no row, since it is the earliest close
 * of the organization's rows, and a fixed horizon would count again, as its own turn, a
 * continuation whose turn closed before it.
 *
 * Those rows, and each listed row, are looked up by the primary key (`kilo_user_id`, `session_id`,
 * `turn_message_id`), and the organization of each matched row is checked afterwards. `OFFSET 0`
 * keeps the organization predicate out of the lookups, so the planner can use the key for them
 * even when the table statistics do not cover the organization yet and estimate its rows at one;
 * with the predicate inside, it can scan the organization's rows once per lookup instead.
 *
 * `lists` is ordered by user, session and lister, the key each walk joins it on, so a merge join
 * in a walk can use that order instead of sorting the listings again at each step of a long
 * chain. The order only affects the plan: every step joins on the key and the result is a set.
 */
export function closedTurnsSql(
  organizationId: string,
  window: { start: string; end: string }
): SQL {
  return sql`
    WITH RECURSIVE in_period AS (
      SELECT t.kilo_user_id, t.session_id, t.turn_message_id
      FROM session_closed_turns t
      WHERE t.organization_id = ${organizationId}
        AND t.closed_at >= ${window.start}
        AND t.closed_at < ${window.end}
    ),
    session_rows AS (
      SELECT s.kilo_user_id, s.session_id, c.turn_message_id, c.closed_at,
        c.continuation_message_ids
      FROM (SELECT DISTINCT kilo_user_id, session_id FROM in_period) s
      CROSS JOIN LATERAL (
        SELECT k.turn_message_id, k.closed_at, k.continuation_message_ids, k.organization_id
        FROM session_closed_turns k
        WHERE k.kilo_user_id = s.kilo_user_id
          AND k.session_id = s.session_id
        OFFSET 0
      ) c
      WHERE c.organization_id = ${organizationId}
    ),
    listings AS MATERIALIZED (
      SELECT p.kilo_user_id, p.session_id, p.turn_message_id AS lister,
        p.closed_at AS lister_closed_at, listed_id
      FROM session_rows p
      CROSS JOIN LATERAL unnest(p.continuation_message_ids) AS listed_id
      WHERE listed_id <> p.turn_message_id
    ),
    lists AS (
      SELECT p.kilo_user_id, p.session_id, p.lister, p.lister_closed_at,
        c.turn_message_id AS listed, c.closed_at AS listed_closed_at,
        c.continuation_message_ids AS listed_ids
      FROM listings p
      CROSS JOIN LATERAL (
        SELECT k.turn_message_id, k.closed_at, k.continuation_message_ids, k.organization_id
        FROM session_closed_turns k
        WHERE k.kilo_user_id = p.kilo_user_id
          AND k.session_id = p.session_id
          AND k.turn_message_id = p.listed_id
        OFFSET 0
      ) c
      WHERE c.organization_id = ${organizationId}
      ORDER BY p.kilo_user_id, p.session_id, p.lister
    ),
    unlisted AS (
      SELECT kilo_user_id, session_id, turn_message_id AS row_id, closed_at
      FROM session_rows
      EXCEPT
      SELECT kilo_user_id, session_id, listed, listed_closed_at
      FROM lists
    ),
    unlisted_reaches AS (
      SELECT kilo_user_id, session_id, row_id, closed_at
      FROM unlisted
      UNION
      SELECT l.kilo_user_id, l.session_id, l.listed, l.listed_closed_at
      FROM unlisted_reaches r
      JOIN lists l
        ON l.kilo_user_id = r.kilo_user_id
        AND l.session_id = r.session_id
        AND l.lister = r.row_id
    ),
    cyclic AS (
      SELECT kilo_user_id, session_id, listed AS row_id, listed_closed_at AS closed_at
      FROM lists
      EXCEPT
      SELECT kilo_user_id, session_id, row_id, closed_at
      FROM unlisted_reaches
    ),
    local_minima AS (
      SELECT kilo_user_id, session_id, row_id, closed_at
      FROM cyclic
      EXCEPT
      SELECT kilo_user_id, session_id, listed, listed_closed_at
      FROM lists
      WHERE (lister_closed_at, lister) < (listed_closed_at, listed)
    ),
    smaller_ancestors AS (
      SELECT kilo_user_id, session_id, row_id AS low_id, closed_at AS low_closed_at, row_id
      FROM local_minima
      UNION
      SELECT a.kilo_user_id, a.session_id, a.low_id, a.low_closed_at, l.listed
      FROM smaller_ancestors a
      JOIN lists l
        ON l.kilo_user_id = a.kilo_user_id
        AND l.session_id = a.session_id
        AND l.lister = a.row_id
      WHERE (a.low_closed_at, a.low_id) < (l.listed_closed_at, l.listed)
    ),
    least_rows AS (
      SELECT kilo_user_id, session_id, row_id
      FROM local_minima
      EXCEPT
      SELECT kilo_user_id, session_id, row_id
      FROM smaller_ancestors
      WHERE low_id <> row_id
    ),
    least_reaches AS (
      SELECT kilo_user_id, session_id, row_id AS from_id, row_id
      FROM least_rows
      UNION
      SELECT r.kilo_user_id, r.session_id, r.from_id, l.listed
      FROM least_reaches r
      JOIN lists l
        ON l.kilo_user_id = r.kilo_user_id
        AND l.session_id = r.session_id
        AND l.lister = r.row_id
    ),
    roots AS (
      SELECT kilo_user_id, session_id, row_id
      FROM unlisted
      UNION ALL
      (
        SELECT kilo_user_id, session_id, row_id
        FROM least_rows
        EXCEPT
        SELECT kilo_user_id, session_id, row_id
        FROM least_reaches
        WHERE from_id <> row_id
      )
    ),
    turns AS (
      SELECT t.*
      FROM (
        SELECT kilo_user_id, session_id, turn_message_id
        FROM in_period
        INTERSECT
        SELECT kilo_user_id, session_id, row_id
        FROM roots
      ) k
      JOIN session_closed_turns t
        ON t.kilo_user_id = k.kilo_user_id
        AND t.session_id = k.session_id
        AND t.turn_message_id = k.turn_message_id
    ),
    resumed AS (
      SELECT t.kilo_user_id, t.session_id, t.turn_message_id AS turn_id, t.organization_id,
        t.closed_at AS turn_closed_at, t.reason, t.auto, t.turn_message_id AS row_id,
        t.closed_at, t.continuation_message_ids AS ids
      FROM turns t
      UNION
      SELECT r.kilo_user_id, r.session_id, r.turn_id, r.organization_id, r.turn_closed_at,
        r.reason, r.auto, l.listed, l.listed_closed_at, l.listed_ids
      FROM resumed r
      JOIN lists l
        ON l.kilo_user_id = r.kilo_user_id
        AND l.session_id = r.session_id
        AND l.lister = r.row_id
    )
    SELECT
      r.kilo_user_id,
      r.session_id,
      r.turn_id AS turn_message_id,
      r.organization_id::text AS organization_id,
      ${iso(sql`r.turn_closed_at`)} AS closed_at,
      r.reason,
      r.auto,
      COALESCE(
        array_agg(DISTINCT id ORDER BY id) FILTER (WHERE id IS NOT NULL),
        '{}'::text[]
      ) AS continuation_message_ids,
      ${iso(sql`min(r.closed_at) FILTER (WHERE r.row_id <> r.turn_id)`)}
        AS continuations_closed_from
    FROM resumed r
    LEFT JOIN LATERAL unnest(r.ids) AS id ON true
    GROUP BY r.kilo_user_id, r.session_id, r.turn_id, r.organization_id, r.turn_closed_at,
      r.reason, r.auto
  `;
}

type TurnReadWindow = ReturnType<typeof turnReadWindow>;

/**
 * Where the usage of a turn with continuations starts, when that is before the period's usage
 * window: one lookback before its earliest continuation's close, and not before
 * `TURN_USAGE_WIDENING_CAP_MS` before the period start, which is included. A turn without
 * continuations, or whose continuations closed late enough, keeps the period's window (undefined).
 */
export function turnUsageStartAt(row: ClosedTurnRow, window: TurnReadWindow): string | undefined {
  if (row.continuations_closed_from === null) return undefined;
  const startMs = Math.max(
    Date.parse(row.continuations_closed_from) - TURN_USAGE_LOOKBACK_MS,
    Date.parse(window.start) - TURN_USAGE_WIDENING_CAP_MS
  );
  if (!(startMs < Date.parse(window.usageStart))) return undefined;
  return new Date(startMs).toISOString();
}

/**
 * Where the usage of a turn would start without `TURN_USAGE_WIDENING_CAP_MS`, when that is before
 * the cap: one lookback before its earliest continuation's close. Null for a turn whose usage
 * window stays within the cap.
 */
function turnCutOffStart(row: ClosedTurnRow, window: TurnReadWindow): string | null {
  if (row.continuations_closed_from === null) return null;
  const startMs = Date.parse(row.continuations_closed_from) - TURN_USAGE_LOOKBACK_MS;
  if (!(startMs < Date.parse(window.start) - TURN_USAGE_WIDENING_CAP_MS)) return null;
  return new Date(startMs).toISOString();
}

/** A turn of a cut-off check: its key, one message id it matches, and where its usage starts. */
export type TurnCutOffProbe = TurnSession & {
  turnMessageId: string;
  clientRequestId: string;
  usageFrom: string;
};

/**
 * The turns that have usage older than the cap, before `cutOffEnd`: a request of the
 * organization, not a classifier charge, by the turn's user in its session, named by one of the
 * turn's message ids, and created from the turn's uncapped start. Each probe is one turn and one
 * of its message ids, bound as array parameters. Each probed user and session is scanned once,
 * from its earliest probe start and not before `cutOffStart`, the earliest of all; only rows of
 * an exact probed user, session and message id are kept, as one row per such key with the latest
 * of each row's earlier creation time, which is then compared with each probe's start. It
 * only checks that such usage exists; the usage is not read.
 */
export function turnUsageCutOffSql(
  organizationId: string,
  cutOffStart: string,
  cutOffEnd: string,
  probes: readonly TurnCutOffProbe[]
): SQL {
  return sql`
    WITH c AS (
      SELECT *
      FROM unnest(
        ${sql.param(probes.map(p => p.kiloUserId))}::text[],
        ${sql.param(probes.map(p => p.sessionId))}::text[],
        ${sql.param(probes.map(p => p.turnMessageId))}::text[],
        ${sql.param(probes.map(p => p.clientRequestId))}::text[],
        ${sql.param(probes.map(p => p.usageFrom))}::timestamptz[]
      ) AS c(kilo_user_id, session_id, turn_message_id, client_request_id, usage_from)
    ),
    k AS (
      -- ANY over a per-session array scans the IDs for every candidate request.
      -- JSONB object keys support binary search, even for a set built at query time.
      SELECT kilo_user_id, session_id, jsonb_object_agg(client_request_id, true) AS ids,
        min(usage_from) AS usage_from
      FROM c
      GROUP BY kilo_user_id, session_id
    ),
    older AS MATERIALIZED (
      SELECT k.kilo_user_id, k.session_id, meta.client_request_id,
        max(least(meta.created_at, mu.created_at)) AS latest_at
      FROM k
      JOIN microdollar_usage_metadata meta
        ON meta.session_id = k.session_id
        AND k.ids ? meta.client_request_id
      JOIN microdollar_usage mu
        ON mu.id = meta.id
        AND mu.kilo_user_id = k.kilo_user_id
      WHERE meta.created_at >= ${cutOffStart}
        AND meta.created_at >= k.usage_from
        AND meta.created_at < ${cutOffEnd}
        AND mu.created_at >= ${cutOffStart}
        AND mu.created_at >= k.usage_from
        AND mu.created_at < ${cutOffEnd}
        AND mu.organization_id = ${organizationId}
        AND mu.model IS DISTINCT FROM ${ROUTING_CLASSIFIER_MODEL}
      GROUP BY k.kilo_user_id, k.session_id, meta.client_request_id
    )
    SELECT DISTINCT c.kilo_user_id, c.session_id, c.turn_message_id
    FROM c
    JOIN older o
      ON o.kilo_user_id = c.kilo_user_id
      AND o.session_id = c.session_id
      AND o.client_request_id = c.client_request_id
    WHERE o.latest_at >= c.usage_from
  `;
}

/**
 * The cut-off check of the turns whose usage window the cap shortens: one probe per turn and
 * message id, the earliest probe start as its start, and the cap's start as its end. Null when the
 * cap shortens no turn.
 */
export function turnCutOffRead(
  closed: ClosedTurnRow[],
  window: TurnReadWindow
): { cutOffStart: string; cutOffEnd: string; probes: TurnCutOffProbe[] } | null {
  const probes: TurnCutOffProbe[] = [];
  let startMs = Infinity;
  for (const row of closed) {
    const usageFrom = turnCutOffStart(row, window);
    if (usageFrom === null) continue;
    startMs = Math.min(startMs, Date.parse(usageFrom));
    for (const clientRequestId of new Set([row.turn_message_id, ...row.continuation_message_ids])) {
      probes.push({
        kiloUserId: row.kilo_user_id,
        sessionId: row.session_id,
        turnMessageId: row.turn_message_id,
        clientRequestId,
        usageFrom,
      });
    }
  }
  if (probes.length === 0) return null;
  return {
    cutOffStart: new Date(startMs).toISOString(),
    cutOffEnd: new Date(Date.parse(window.start) - TURN_USAGE_WIDENING_CAP_MS).toISOString(),
    probes,
  };
}

function turnKey(kiloUserId: string, sessionId: string, turnMessageId: string): string {
  return JSON.stringify([kiloUserId, sessionId, turnMessageId]);
}

/**
 * The older usage the turns with widened starts need: from the earliest such start to the period's
 * usage window, limited to those turns' users and sessions. Null when no turn widens.
 */
export function turnWidenedUsageRead(
  closed: ClosedTurnRow[],
  window: TurnReadWindow
): { window: { usageStart: string; end: string }; sessions: TurnSession[] } | null {
  let startMs = Infinity;
  const sessions = new Map<string, TurnSession>();
  for (const row of closed) {
    const turnStart = turnUsageStartAt(row, window);
    if (turnStart === undefined) continue;
    startMs = Math.min(startMs, Date.parse(turnStart));
    sessions.set(JSON.stringify([row.kilo_user_id, row.session_id]), {
      kiloUserId: row.kilo_user_id,
      sessionId: row.session_id,
    });
  }
  if (sessions.size === 0) return null;
  return {
    window: { usageStart: new Date(startMs).toISOString(), end: window.usageStart },
    sessions: [...sessions.values()],
  };
}

export function mapTurnRows(
  closed: ClosedTurnRow[],
  usageRows: UsageRow[],
  window: TurnReadWindow,
  cutOffTurns: readonly TurnCutOffRow[] = []
): TurnRows {
  const cutOff = new Set(
    cutOffTurns.map(row => turnKey(row.kilo_user_id, row.session_id, row.turn_message_id))
  );
  const closedTurns: ClosedTurnInput[] = closed.map(row => {
    const usageStartAt = turnUsageStartAt(row, window);
    const usageCutOff = cutOff.has(turnKey(row.kilo_user_id, row.session_id, row.turn_message_id));
    return {
      kiloUserId: row.kilo_user_id,
      sessionId: row.session_id,
      turnMessageId: row.turn_message_id,
      organizationId: row.organization_id,
      closedAt: row.closed_at,
      reason: row.reason,
      auto: row.auto,
      continuationMessageIds: row.continuation_message_ids,
      ...(usageStartAt === undefined ? {} : { usageStartAt }),
      ...(usageCutOff ? { usageCutOff } : {}),
    };
  });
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

export type TurnRowsRead = TurnRows & {
  closedTurnsAvailableSince: string | null;
  cutOffCountAvailable: boolean;
};

// Run last in a savepoint. A canceled statement aborts its transaction, so catching the
// error without a savepoint would lose the snapshot containing the report.
async function readCutOffTurns(
  tx: DrizzleConnection,
  organizationId: string,
  read: NonNullable<ReturnType<typeof turnCutOffRead>>,
  timeoutMs: number
): Promise<TurnCutOffRow[] | null> {
  const budget = Math.min(timeoutMs || CUT_OFF_TIMEOUT_MS, CUT_OFF_TIMEOUT_MS);
  try {
    return await tx.transaction(async savepoint => {
      await savepoint.execute(sql`SELECT set_config('statement_timeout', ${String(budget)}, true)`);
      const result = await savepoint.execute<TurnCutOffRow>(
        turnUsageCutOffSql(organizationId, read.cutOffStart, read.cutOffEnd, read.probes)
      );
      return result.rows;
    });
  } catch (error) {
    if (getPostgresErrorCode(error) !== '57014') throw error;
    return null;
  }
}

/** Thrown by the turn comparison read when the organization id is not a uuid. */
export class InvalidOrganizationIdError extends Error {
  constructor() {
    super('organization id must be a uuid');
    this.name = 'InvalidOrganizationIdError';
  }
}

/**
 * The organization id as PostgreSQL prints a uuid, lowercase and hyphenated, so the grouping
 * compares it with the ids the statements return. Throws `InvalidOrganizationIdError` when it is
 * not a uuid.
 */
export function canonicalOrganizationId(organizationId: string): string {
  const parsed = canonicalOrganizationIdSchema.safeParse(organizationId);
  if (!parsed.success) throw new InvalidOrganizationIdError();
  return parsed.data;
}

/**
 * Reads the comparison inputs of one organization and period, and when its closed turns start,
 * in one read-only snapshot. Each turn is counted once, in the period of its own close. The
 * organization's usage is read from one lookback before the period; a turn whose continuations
 * closed earlier also gets its own session's usage from one lookback before the earliest of those
 * closes, capped at `TURN_USAGE_WIDENING_CAP_MS` before the period start, in a second read of only
 * that older range. A turn with usage older than the cap is marked `usageCutOff`, which only the
 * internal `coverage.turnsWithUsageCutOff` counts.
 */
export async function readTurnRows(input: TurnRowsInput, route: string): Promise<TurnRowsRead> {
  return readCanonicalTurnRows(canonicalOrganizationId(input.organizationId), input, route);
}

async function readCanonicalTurnRows(
  organizationId: string,
  input: TurnRowsInput,
  route: string
): Promise<TurnRowsRead> {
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
    async (tx, { timeoutMs }) => {
      const since = await tx.execute<{ since: string | null }>(
        closedTurnsAvailableSinceSql(organizationId)
      );
      const closedTurnsAvailableSince = since.rows[0]?.since ?? null;
      const closed = await tx.execute<ClosedTurnRow>(closedTurnsSql(organizationId, window));
      const costSource = input.costSource ?? 'cost';
      const widened = turnWidenedUsageRead(closed.rows, window);
      // Billing times select disjoint slices. Legacy metadata can fall on either side of the
      // split, so both reads look up metadata across the full bounded range.
      const metadataWindow = widened
        ? { start: widened.window.usageStart, end: window.end }
        : undefined;
      const usage = await tx.execute<UsageRow>(
        turnUsageSql(organizationId, window, costSource, undefined, metadataWindow)
      );
      const widenedUsage = widened
        ? await tx.execute<UsageRow>(
            turnUsageSql(
              organizationId,
              widened.window,
              costSource,
              widened.sessions,
              metadataWindow
            )
          )
        : { rows: [] };
      const cutOffRead = turnCutOffRead(closed.rows, window);
      const cutOff = cutOffRead
        ? await readCutOffTurns(tx, organizationId, cutOffRead, timeoutMs)
        : [];
      return {
        ...mapTurnRows(closed.rows, [...widenedUsage.rows, ...usage.rows], window, cutOff ?? []),
        cutOffCountAvailable: cutOff !== null,
        closedTurnsAvailableSince,
      };
    }
  );
}

type ComparisonInternal = TurnComparison['internal'];

type TurnComparisonRead = Pick<TurnComparison, 'display'> & {
  closedTurnsAvailableSince: string | null;
  internal: Omit<ComparisonInternal, 'coverage'> & {
    coverage: Omit<ComparisonInternal['coverage'], 'turnsWithUsageCutOff'> & {
      turnsWithUsageCutOff: number | null;
    };
  };
};

/** Only the internal cutoff count can be unavailable when its statement times out. */
export async function getTurnComparison(
  input: TurnRowsInput & { rules?: Partial<TurnComparisonRules> },
  route: string
): Promise<TurnComparisonRead> {
  const organizationId = canonicalOrganizationId(input.organizationId);
  const { closedTurnsAvailableSince, cutOffCountAvailable, ...rows } = await readCanonicalTurnRows(
    organizationId,
    input,
    route
  );
  const comparison = buildTurnComparison({
    organizationId,
    period: input.period,
    usageLookbackMs: TURN_USAGE_LOOKBACK_MS,
    rules: input.rules,
    ...rows,
  });
  if (cutOffCountAvailable) return { ...comparison, closedTurnsAvailableSince };
  return {
    ...comparison,
    closedTurnsAvailableSince,
    internal: {
      ...comparison.internal,
      coverage: { ...comparison.internal.coverage, turnsWithUsageCutOff: null },
    },
  };
}
