import {
  PaidBenchmarkCaseStatusSchema,
  type AutoRouter,
  type PaidBenchmarkAdminCase,
  type PaidBenchmarkAdminListResponse,
  type PaidBenchmarkAdminPayer,
  type PaidBenchmarkAdminProgressResponse,
  type PaidBenchmarkAdminRequest,
} from '@kilocode/auto-routing-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { drainPaidBillingOutbox, type PaidBillingEnv } from './paid-billing';
import { deliverPaidCaseCancellations } from './run';
import {
  decodeProgressCursor,
  encodeProgressCursor,
  paidCaseRunId,
  pausePaidBenchmarkRequestStatements,
  perCaseUsageCoverageSql,
  readPaidBenchmarkRequest,
  wireCaseReason,
  type PaidBenchmarkRequestRow,
} from './paid-case-store';

/**
 * Admin reads over the just-in-time paid-request tables. Native billing writes the usage
 * receipt (`paid_attempt_usage`) per model request and the payer assignment
 * (`benchmark_case_payers`) that carried it, so the console reports actual billed model
 * requests and their spend, and the platform cover Kilo took from its join onward. Nothing
 * here holds or settles money: D1 only observes what native billing already charged.
 */

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

const ADMIN_REQUEST_COLUMNS = `id, owner_type, owner_id, organization_id, router, router_id,
  status, created_at, activated_at, paused_at, completed_at, estimate_microdollars,
  maximum_microdollars, charged_microdollars, pause_reason, actor_user_id, failure_reason,
  failure_retryable`;

type AdminRequestRow = Omit<
  PaidBenchmarkRequestRow,
  'quote_id' | 'pool_version' | 'engine_identity' | 'context' | 'updated_at' | 'last_staged_at'
>;

type AdminCaseCounts = PaidBenchmarkAdminRequest['counts'];

type UsageTotalsRow = {
  request_id: string;
  billed: number;
  spend: number;
  kilo_covered_requests: number;
  kilo_covered_spend: number;
};

/** This request's own user-billed receipts. */
type UserUsageRow = { request_id: string; billed: number; spend: number };

/** Kilo's cover of the cases this request staged, by exact case key. */
type CoverageRow = {
  request_id: string;
  kilo_covered_requests: number;
  kilo_covered_spend: number;
};

/** One request's totals: its own user charge plus Kilo's cover of its staged cases. */
function usageTotals(
  user: UserUsageRow | null | undefined,
  cover: CoverageRow | null | undefined
): UsageTotalsRow {
  return {
    request_id: user?.request_id ?? cover?.request_id ?? '',
    billed: Number(user?.billed ?? 0),
    spend: Number(user?.spend ?? 0),
    kilo_covered_requests: Number(cover?.kilo_covered_requests ?? 0),
    kilo_covered_spend: Number(cover?.kilo_covered_spend ?? 0),
  };
}

type PayerRow = {
  request_id: string;
  owner_type: 'user' | 'organization' | null;
  owner_id: string | null;
  billed: number;
  spend: number;
};

type DetachRow = {
  request_id: string;
  owner_type: 'user' | 'organization' | null;
  owner_id: string | null;
  detach_reason: string | null;
};

function detachKey(requestId: string, ownerType: string | null, ownerId: string | null) {
  return JSON.stringify([requestId, ownerType, ownerId]);
}

function emptyCounts(): AdminCaseCounts {
  return { queued: 0, running: 0, reused: 0, done: 0, failed: 0, paused: 0 };
}

/** Adds one grouped count to a bucket, ignoring a status the contract does not know. */
function applyStatusCount(counts: AdminCaseCounts, status: string, count: number): void {
  const parsed = PaidBenchmarkCaseStatusSchema.safeParse(status);
  if (parsed.success) counts[parsed.data] = count;
}

/**
 * Payer rows from the assignments of this request's case runs, joined to the usage receipt
 * each assignment produced. A detached payer keeps the requests it already billed, which is
 * exactly the retained pre-join spend an admin has to see; the platform cover is reported
 * separately from the usage rows Kilo took over.
 */
function payerBreakdown(
  payers: readonly PayerRow[],
  usage: UsageTotalsRow,
  detachReasons: ReadonlyMap<string, string | null>
): PaidBenchmarkAdminPayer[] {
  const rows: PaidBenchmarkAdminPayer[] = [];
  if (usage.kilo_covered_requests > 0) {
    rows.push({
      kind: 'platform',
      kiloCoveredModelRequests: Number(usage.kilo_covered_requests),
      kiloCoveredMicrodollars: Number(usage.kilo_covered_spend),
    });
  }
  const seen = new Set<string>();
  for (const payer of payers) {
    if (payer.owner_id === null) continue;
    const key = detachKey(payer.request_id, payer.owner_type, payer.owner_id);
    seen.add(key);
    rows.push({
      kind: payer.owner_type === 'organization' ? 'org' : 'user',
      ownerId: payer.owner_id,
      billedModelRequests: Number(payer.billed),
      chargedMicrodollars: Number(payer.spend),
      detachReason: detachReasons.get(key) ?? null,
      ownerLabel: null,
    });
  }
  // An account that was tried for this request and refused before any later account won
  // billed nothing here, so no receipt names it — yet the admin still has to see why this
  // request's payer set shrank. Report it at zero, never as a charge.
  for (const [key, reason] of detachReasons) {
    if (seen.has(key)) continue;
    const [requestId, ownerType, ownerId] = JSON.parse(key) as [
      string,
      'user' | 'organization' | null,
      string | null,
    ];
    if (requestId !== usage.request_id || ownerId === null) continue;
    rows.push({
      kind: ownerType === 'organization' ? 'org' : 'user',
      ownerId,
      billedModelRequests: 0,
      chargedMicrodollars: 0,
      detachReason: reason,
      ownerLabel: null,
    });
  }
  return rows;
}

function requestFields(
  row: AdminRequestRow,
  counts: AdminCaseCounts,
  usage: Omit<UsageTotalsRow, 'request_id'>,
  payers: readonly PayerRow[],
  detachReasons: ReadonlyMap<string, string | null>
): PaidBenchmarkAdminRequest {
  return {
    id: row.id,
    router: row.router as AutoRouter,
    routerId: row.router_id,
    organizationId: row.organization_id,
    requester: {
      kind: row.owner_type === 'organization' ? 'org' : 'user',
      ownerId: row.owner_id,
      actorUserId: row.actor_user_id,
      ownerLabel: null,
    },
    status: row.status,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
    pausedAt: row.paused_at,
    completedAt: row.completed_at,
    estimateMicrodollars: row.estimate_microdollars,
    maximumMicrodollars: row.maximum_microdollars,
    chargedMicrodollars: Number(usage.spend),
    billedModelRequests: Number(usage.billed),
    kiloCoveredModelRequests: Number(usage.kilo_covered_requests),
    kiloCoveredMicrodollars: Number(usage.kilo_covered_spend),
    pauseReason: row.pause_reason,
    counts,
    // `request_id` last: the totals row carries the empty id when a request billed nothing
    // (a fully refused or fully covered request), and the detach-only payer rows are
    // matched against the row actually being rendered.
    payers: payerBreakdown(payers, { ...usage, request_id: row.id }, detachReasons),
    poolName: null,
    failureReason: row.failure_reason,
    failureRetryable: row.failure_retryable === 1,
  };
}

/**
 * This request's own billed model requests and spend. Keyed by `request_id`, which native
 * billing writes as the paying pool request, so a shared case's user debit is never
 * duplicated onto a sibling.
 */
const USER_USAGE_SQL = `SELECT u.request_id AS request_id,
  COUNT(u.model_request_id) AS billed,
  COALESCE(SUM(u.microdollars), 0) AS spend
FROM paid_attempt_usage u
WHERE u.platform_covered = 0`;

/**
 * Kilo's cover of the cases these requests staged, keyed by the exact case rather than by
 * `request_id`: a platform-covered receipt deliberately carries no paying pool request
 * (`request_id = ''`), so it can never be found by `request_id`.
 *
 * First skip-scan each request's distinct `(engine_identity, model, variant)` tuples over
 * `paid_benchmark_request_cases`'s primary key and materialize only pairs that have both a
 * non-`reused` staged row (covering index probe) and at least one covered receipt (covering
 * index probe). For those surviving pairs only, drive from `paid_benchmark_request_cases`
 * into `IX_paid_attempt_usage_covered_case` by all five case-key columns so sparse or
 * reused-only requests never scan unrelated historical receipts for the same pair. Kilo
 * spend is reported apart and never credits `charged_microdollars`.
 */
function platformCoverageSql(requestFilterSql: string): string {
  return `WITH RECURSIVE req_pairs(request_id, engine_identity, model, variant) AS (
  SELECT r.id, first_rc.engine_identity, first_rc.model, first_rc.variant
  FROM paid_benchmark_requests r
  JOIN paid_benchmark_request_cases first_rc ON first_rc.rowid = (
    SELECT rc0.rowid FROM paid_benchmark_request_cases rc0
    WHERE rc0.request_id = r.id
    ORDER BY rc0.engine_identity, rc0.model, rc0.variant
    LIMIT 1
  )
  WHERE ${requestFilterSql}
  UNION ALL
  SELECT next_rc.request_id, next_rc.engine_identity, next_rc.model, next_rc.variant
  FROM req_pairs p
  JOIN paid_benchmark_request_cases next_rc ON next_rc.rowid = COALESCE(
    (SELECT rc2.rowid FROM paid_benchmark_request_cases rc2
     WHERE rc2.request_id = p.request_id
       AND rc2.engine_identity = p.engine_identity
       AND rc2.model = p.model
       AND rc2.variant > p.variant
     ORDER BY rc2.variant LIMIT 1),
    (SELECT rc2.rowid FROM paid_benchmark_request_cases rc2
     WHERE rc2.request_id = p.request_id
       AND rc2.engine_identity = p.engine_identity
       AND rc2.model > p.model
     ORDER BY rc2.model, rc2.variant LIMIT 1),
    (SELECT rc2.rowid FROM paid_benchmark_request_cases rc2
     WHERE rc2.request_id = p.request_id
       AND rc2.engine_identity > p.engine_identity
     ORDER BY rc2.engine_identity, rc2.model, rc2.variant LIMIT 1)
  )
),
covered_pairs(request_id, engine_identity, model, variant) AS MATERIALIZED (
  SELECT p.request_id, p.engine_identity, p.model, p.variant
  FROM req_pairs p
  WHERE EXISTS (
    SELECT 1 FROM paid_benchmark_request_cases live
    WHERE live.request_id = p.request_id
      AND live.model = p.model
      AND live.variant = p.variant
      AND live.status IN ('queued', 'running', 'done', 'failed', 'paused')
  )
  AND EXISTS (
    SELECT 1 FROM paid_attempt_usage u0
    WHERE u0.platform_covered = 1
      AND u0.engine_identity = p.engine_identity
      AND u0.model = p.model
      AND u0.variant = p.variant
  )
)
SELECT rc.request_id AS request_id,
  COUNT(u.model_request_id) AS kilo_covered_requests,
  COALESCE(SUM(u.microdollars), 0) AS kilo_covered_spend
FROM covered_pairs p
CROSS JOIN paid_benchmark_request_cases rc
  ON rc.request_id = p.request_id
  AND rc.engine_identity = p.engine_identity
  AND rc.model = p.model
  AND rc.variant = p.variant
  AND rc.status <> 'reused'
  AND rc.generation IS NOT NULL
CROSS JOIN paid_attempt_usage u
  ON u.platform_covered = 1
  AND u.engine_identity = rc.engine_identity
  AND u.model = rc.model
  AND u.variant = rc.variant
  AND u.rep = rc.rep
  AND u.case_id = rc.case_id
  -- The generation THIS request's row joined, never the run's current one. A cancelled
  -- generation that was later reclaimed bumps the run's counter, so the old request's
  -- paused row must not pick up cover billed to the newer generation, and the newer
  -- generation's request must not inherit the old one's receipts. A row that joined no
  -- generation (staged before the column existed) matches nothing.
  AND u.generation = rc.generation
GROUP BY rc.request_id`;
}

/**
 * Payer split from the one-time model-request assignment. `paid_model_requests` pins each
 * native call to the request that pays it (`pool_request_id`) and one account
 * (`assignment_id`), and `UQ_paid_attempt_usage_model_request` guarantees at most one
 * receipt per model request. Driving from `IX_paid_model_requests_pool_payer` reads only
 * the page's paying model requests instead of scanning `paid_benchmark_request_cases`.
 */
const PAYER_SPLIT_SQL = `SELECT m.pool_request_id AS request_id, m.owner_type AS owner_type,
  m.owner_id AS owner_id, COUNT(r.model_request_id) AS billed,
  COALESCE(SUM(r.microdollars), 0) AS spend
FROM paid_model_requests m
LEFT JOIN paid_attempt_usage r
  ON r.model_request_id = m.id AND r.platform_covered = 0
WHERE m.pool_request_id IS NOT NULL AND m.owner_id IS NOT NULL AND m.platform_covered = 0`;

/** Refused candidates of a payer, aggregated apart so a receipt is never multiplied. */
const PAYER_DETACH_SQL = `SELECT rc.request_id AS request_id, a.owner_type AS owner_type,
  a.owner_id AS owner_id, MAX(a.reason) AS detach_reason
FROM paid_benchmark_request_cases rc
JOIN (
  -- The attempt's OWN pool_request_id scopes the trail, never whichever account the model
  -- request later won the slot with: a refusal keeps pointing at the request it was tried
  -- for, so an admin sees why that payer set shrank.
  SELECT m.engine_identity, m.model, m.variant, m.rep, m.case_id,
    a.owner_type, a.owner_id, a.pool_request_id, a.reason
  FROM paid_model_request_attempts a
  JOIN paid_model_requests m ON m.id = a.model_request_id
  WHERE a.status = 'refused'
) AS a
  ON a.pool_request_id = rc.request_id
  AND a.engine_identity = rc.engine_identity
  AND a.model = rc.model AND a.variant = rc.variant
  AND a.rep = rc.rep AND a.case_id = rc.case_id`;

/**
 * One request in the console's shape. `poolName` and owner labels stay null: the worker has
 * no PostgreSQL, so the web admin route resolves them.
 */
export async function readPaidBenchmarkAdminRequest(
  db: D1Database,
  requestId: string
): Promise<PaidBenchmarkAdminRequest | null> {
  const row = await db
    .prepare(`SELECT ${ADMIN_REQUEST_COLUMNS} FROM paid_benchmark_requests WHERE id = ?`)
    .bind(requestId)
    .first<AdminRequestRow>();
  if (!row) return null;
  const [counts, user, cover, payers, detachRows] = await Promise.all([
    db
      .prepare(
        `SELECT status, COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? GROUP BY status`
      )
      .bind(requestId)
      .all<{ status: string; count: number }>(),
    db
      .prepare(`${USER_USAGE_SQL} AND u.request_id = ? GROUP BY u.request_id`)
      .bind(requestId)
      .first<UserUsageRow>(),
    db.prepare(platformCoverageSql('r.id = ?')).bind(requestId).first<CoverageRow>(),
    db
      .prepare(`${PAYER_SPLIT_SQL} AND m.pool_request_id = ?
      GROUP BY m.owner_type, m.owner_id`)
      .bind(requestId)
      .all<Omit<PayerRow, 'request_id'>>(),
    db
      .prepare(`${PAYER_DETACH_SQL} AND rc.request_id = ?
      GROUP BY rc.request_id, a.owner_type, a.owner_id`)
      .bind(requestId)
      .all<DetachRow>(),
  ]);
  const statusCounts = emptyCounts();
  for (const entry of counts.results) {
    applyStatusCount(statusCounts, entry.status, Number(entry.count));
  }
  const totals = usageTotals(user, cover);
  return requestFields(
    row,
    statusCounts,
    totals,
    payers.results.map(entry => ({ ...entry, request_id: requestId })),
    new Map(
      detachRows.results.map(entry => [
        detachKey(entry.request_id, entry.owner_type, entry.owner_id),
        entry.detach_reason,
      ])
    )
  );
}

function encodeListCursor(row: { updated_at: string; id: string }): string {
  return encodeURIComponent(JSON.stringify([row.updated_at, row.id]));
}

function decodeListCursor(cursor: string): [string, string] {
  const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string'
  ) {
    throw new Error('invalid paid benchmark request cursor');
  }
  return [parsed[0], parsed[1]];
}

/**
 * Newest-first page of paid requests for one router. Usage totals, case counts and payer
 * splits are grouped reads keyed by request id, so a page stays five statements.
 */
export async function listPaidBenchmarkAdminRequests(
  db: D1Database,
  input: {
    router: AutoRouter;
    statuses?: readonly PaidBenchmarkAdminRequest['status'][];
    limit?: number;
    cursor?: string;
  }
): Promise<PaidBenchmarkAdminListResponse> {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const cursor = input.cursor ? decodeListCursor(input.cursor) : null;
  const statuses = input.statuses ?? [];
  const statusClause =
    statuses.length > 0 ? `AND status IN (${statuses.map(() => '?').join(', ')})` : '';
  const cursorClause = cursor ? `AND (updated_at < ? OR (updated_at = ? AND id < ?))` : '';
  const page = await db
    .prepare(
      `SELECT ${ADMIN_REQUEST_COLUMNS}, updated_at FROM paid_benchmark_requests
      WHERE router = ? ${statusClause} ${cursorClause}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`
    )
    .bind(
      input.router,
      ...statuses,
      ...(cursor ? [cursor[0], cursor[0], cursor[1]] : []),
      limit + 1
    )
    .all<AdminRequestRow & { updated_at: string }>();
  const rows = page.results.slice(0, limit);
  if (rows.length === 0) return { requests: [], nextCursor: null };
  const requestIds = rows.map(row => row.id);
  const placeholders = requestIds.map(() => '?').join(', ');
  const [counts, user, cover, payers, detachRows] = await Promise.all([
    db
      .prepare(
        `SELECT request_id, status, COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id IN (${placeholders}) GROUP BY request_id, status`
      )
      .bind(...requestIds)
      .all<{ request_id: string; status: string; count: number }>(),
    db
      .prepare(`${USER_USAGE_SQL} AND u.request_id IN (${placeholders}) GROUP BY u.request_id`)
      .bind(...requestIds)
      .all<UserUsageRow>(),
    db
      .prepare(platformCoverageSql(`r.id IN (${placeholders})`))
      .bind(...requestIds)
      .all<CoverageRow>(),
    db
      .prepare(`${PAYER_SPLIT_SQL} AND m.pool_request_id IN (${placeholders})
      GROUP BY m.pool_request_id, m.owner_type, m.owner_id`)
      .bind(...requestIds)
      .all<PayerRow>(),
    db
      .prepare(`${PAYER_DETACH_SQL} AND rc.request_id IN (${placeholders})
      GROUP BY rc.request_id, a.owner_type, a.owner_id`)
      .bind(...requestIds)
      .all<DetachRow>(),
  ]);
  const countBuckets = new Map<string, AdminCaseCounts>();
  for (const entry of counts.results) {
    const bucket = countBuckets.get(entry.request_id) ?? emptyCounts();
    applyStatusCount(bucket, entry.status, Number(entry.count));
    countBuckets.set(entry.request_id, bucket);
  }
  const userBuckets = new Map(user.results.map(entry => [entry.request_id, entry]));
  const coverBuckets = new Map(cover.results.map(entry => [entry.request_id, entry]));
  const detachReasons = new Map(
    detachRows.results.map(entry => [
      detachKey(entry.request_id, entry.owner_type, entry.owner_id),
      entry.detach_reason,
    ])
  );
  const payerBuckets = new Map<string, PayerRow[]>();
  for (const entry of payers.results) {
    const bucket = payerBuckets.get(entry.request_id) ?? [];
    bucket.push(entry);
    payerBuckets.set(entry.request_id, bucket);
  }
  return {
    requests: rows.map(row =>
      requestFields(
        row,
        countBuckets.get(row.id) ?? emptyCounts(),
        usageTotals(userBuckets.get(row.id), coverBuckets.get(row.id)),
        payerBuckets.get(row.id) ?? [],
        detachReasons
      )
    ),
    nextCursor:
      page.results.length > limit && rows.length > 0
        ? encodeListCursor(rows[rows.length - 1])
        : null,
  };
}

type AdminProgressCaseRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  status: PaidBenchmarkAdminCase['status'];
  covered_by_kilo: number;
  reason: string | null;
};

type AdminProgressUsageRow = {
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  billed: number;
  billed_microdollars: number;
  covered: number;
  covered_microdollars: number;
};

/**
 * One request plus a page of its case rows, with each case's billed model requests and
 * spend. One D1 batch reads the request row, status counts, case page, per-case usage and
 * coverage, payer split and detach trail from a single atomic snapshot: six statements in
 * one round trip, with the request row, counts, user receipts and recursive coverage CTE
 * each executed once.
 */
export async function readPaidBenchmarkAdminProgress(
  db: D1Database,
  input: { requestId: string; cursor?: string; limit?: number }
): Promise<PaidBenchmarkAdminProgressResponse> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  // A malformed cursor on a missing request must still answer `empty` (a 404), not a 500: the
  // decode error only means something once the request is known to exist.
  let cursor: ReturnType<typeof decodeProgressCursor> | null = null;
  if (input.cursor) {
    try {
      cursor = decodeProgressCursor(input.cursor);
    } catch (error) {
      const exists = await readPaidBenchmarkRequest(db, input.requestId);
      if (!exists) return { status: 'empty', request: null, cases: [], nextCursor: null };
      throw error;
    }
  }
  const cursorPredicate = cursor
    ? `AND (
        engine_identity > ? OR
        (engine_identity = ? AND (
          model > ? OR
          (model = ? AND (
            variant > ? OR
            (variant = ? AND (rep > ? OR (rep = ? AND case_id > ?)))
          ))
        ))
      )`
    : '';
  const cursorBindings = cursor
    ? [
        cursor[0],
        cursor[0],
        cursor[1],
        cursor[1],
        cursor[2],
        cursor[2],
        cursor[3],
        cursor[3],
        cursor[4],
      ]
    : [];
  const batchResults = await db.batch([
    db
      .prepare(`SELECT ${ADMIN_REQUEST_COLUMNS} FROM paid_benchmark_requests WHERE id = ?`)
      .bind(input.requestId),
    db
      .prepare(
        `SELECT status, COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? GROUP BY status`
      )
      .bind(input.requestId),
    db
      .prepare(
        `SELECT engine_identity, model, variant, rep, case_id, status, covered_by_kilo, reason
        FROM paid_benchmark_request_cases
        WHERE request_id = ? ${cursorPredicate}
        ORDER BY engine_identity, model, variant, rep, case_id LIMIT ?`
      )
      .bind(input.requestId, ...cursorBindings, limit + 1),
    db.prepare(perCaseUsageCoverageSql('r.id = ?1')).bind(input.requestId),
    db
      .prepare(
        `${PAYER_SPLIT_SQL} AND m.pool_request_id = ?
        GROUP BY m.owner_type, m.owner_id`
      )
      .bind(input.requestId),
    db
      .prepare(
        `${PAYER_DETACH_SQL} AND rc.request_id = ?
        GROUP BY rc.request_id, a.owner_type, a.owner_id`
      )
      .bind(input.requestId),
  ]);
  const row = batchResults[0]?.results[0] as AdminRequestRow | undefined;
  if (!row) return { status: 'empty', request: null, cases: [], nextCursor: null };
  const counts = emptyCounts();
  const countRows = batchResults[1] as { results: { status: string; count: number }[] } | undefined;
  for (const entry of countRows?.results ?? []) {
    applyStatusCount(counts, entry.status, Number(entry.count));
  }
  const caseRows =
    (batchResults[2] as { results: AdminProgressCaseRow[] } | undefined)?.results ?? [];
  const usageRows =
    (batchResults[3] as { results: AdminProgressUsageRow[] } | undefined)?.results ?? [];
  const payerRows =
    (batchResults[4] as { results: Omit<PayerRow, 'request_id'>[] } | undefined)?.results ?? [];
  const detachRows = (batchResults[5] as { results: DetachRow[] } | undefined)?.results ?? [];
  // The aggregate is two indexed branches (own charges, shared Kilo coverage), so a case
  // can appear twice: merge by case, summing the disjoint counters.
  const usageByCase = new Map<string, AdminProgressUsageRow>();
  for (const entry of usageRows) {
    const id = paidCaseRunId({
      engineIdentity: entry.engine_identity,
      model: entry.model,
      variant: entry.variant,
      rep: entry.rep,
      caseId: entry.case_id,
    });
    const existing = usageByCase.get(id);
    if (!existing) {
      usageByCase.set(id, { ...entry });
      continue;
    }
    existing.billed += Number(entry.billed);
    existing.billed_microdollars += Number(entry.billed_microdollars);
    existing.covered += Number(entry.covered);
    existing.covered_microdollars += Number(entry.covered_microdollars);
  }
  let billed = 0;
  let spend = 0;
  let covered = 0;
  let coveredSpend = 0;
  for (const entry of usageByCase.values()) {
    billed += Number(entry.billed);
    spend += Number(entry.billed_microdollars);
    covered += Number(entry.covered);
    coveredSpend += Number(entry.covered_microdollars);
  }
  const page = caseRows.slice(0, limit);
  return {
    status: row.status,
    request: requestFields(
      row,
      counts,
      {
        billed,
        spend,
        kilo_covered_requests: covered,
        kilo_covered_spend: coveredSpend,
      },
      payerRows.map(entry => ({ ...entry, request_id: input.requestId })),
      new Map(
        detachRows.map(entry => [
          detachKey(entry.request_id, entry.owner_type, entry.owner_id),
          entry.detach_reason,
        ])
      )
    ),
    cases: page.map(entry => {
      const id = paidCaseRunId({
        engineIdentity: entry.engine_identity,
        model: entry.model,
        variant: entry.variant,
        rep: entry.rep,
        caseId: entry.case_id,
      });
      const totals = usageByCase.get(id);
      return {
        id,
        model: entry.model,
        variant: entry.variant === '' ? null : entry.variant,
        caseId: entry.case_id,
        repetition: entry.rep,
        status: entry.status,
        coveredByKilo: entry.covered_by_kilo === 1 || Number(totals?.covered ?? 0) > 0,
        billedModelRequests: Number(totals?.billed ?? 0),
        chargedMicrodollars: Number(totals?.billed_microdollars ?? 0),
        reason: wireCaseReason(entry.reason),
      };
    }),
    nextCursor:
      caseRows.length > limit && page.length > 0
        ? encodeProgressCursor(page[page.length - 1])
        : null,
  };
}

export type AdminPauseOutcome = 'paused' | 'already_paused' | 'not_active' | 'not_found';

/**
 * Stop one paid request at once: no new model request is assigned to it, and the case runs
 * it alone pays for are cancelled. Idempotent; the conditional batch decides whether this
 * call changed anything. Usage already billed stays billed — the pause cannot unspend it.
 */
export async function pausePaidBenchmarkAdminRequest(
  env: PaidBillingEnv & Pick<Env, 'BENCH_RUNNER'>,
  requestId: string,
  options: { fetchImpl?: typeof fetch; ctx?: SecretsExecutionContext } = {}
): Promise<AdminPauseOutcome> {
  const db = env.BENCH_DB;
  const before = await readPaidBenchmarkRequest(db, requestId);
  if (!before) return 'not_found';
  if (before.status === 'paused') return 'already_paused';
  if (before.status !== 'preparing' && before.status !== 'active') return 'not_active';
  const [closed] = await db.batch(
    pausePaidBenchmarkRequestStatements(db, { requestId, reason: 'owner' })
  );
  const paused = (closed.meta.changes ?? 0) > 0;
  // The pause is already committed: the batch fenced the payer set and wrote the durable
  // cancellation intents. Signal the live runners now, scoped to this request, so an admin
  // pause stops a running container without waiting for the next cron or wake dispatch.
  // Delivery is best effort; a failure leaves the intent pending for the next pass and never
  // fails the committed pause.
  if (paused) {
    try {
      await deliverPaidCaseCancellations(env, { requestId });
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'benchmark_paid_pause_cancel_delivery_failed',
          requestId,
          error: error instanceof Error ? error.message : 'unknown',
        })
      );
    }
  }
  await drainPaidBillingOutbox(env, {
    requestId,
    fetchImpl: options.fetchImpl,
    ctx: options.ctx,
  });
  if (paused) return 'paused';
  const after = await readPaidBenchmarkRequest(db, requestId);
  return after?.status === 'paused' ? 'already_paused' : 'not_active';
}

/** The immutable pool context the request's quote was bound to. */
export async function readPaidBenchmarkAdminContext(
  db: D1Database,
  requestId: string
): Promise<string | null> {
  const row = await db
    .prepare('SELECT context FROM paid_benchmark_requests WHERE id = ?')
    .bind(requestId)
    .first<{ context: string }>();
  return row?.context ?? null;
}
