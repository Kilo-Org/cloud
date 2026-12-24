import 'server-only';

import {
  BenchmarkUsageReceiptRequestSchema,
  parseBenchmarkProjectId,
  BENCHMARK_PLATFORM_PROJECT_ID,
  type BenchmarkUsageReceipt,
} from '@kilocode/auto-routing-contracts';
import { inArray, sql } from 'drizzle-orm';
import { microdollar_usage } from '@kilocode/db/schema';
import {
  MAX_CONTROL_REQUEST_BYTES,
  readRequestJson,
} from '@kilocode/web-shared/lib/ai-gateway/bounded-request-body';
import { requestTooLargeResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { db } from '@kilocode/web-shared/lib/drizzle';

/** Bounded below the route's 30 s `maxDuration` so a stall answers 503 before Vercel kills it. */
export const USAGE_RECEIPTS_AUTH_TIMEOUT_MS = 8_000;
export const USAGE_RECEIPTS_DB_TIMEOUT_MS = 10_000;
export const USAGE_RECEIPTS_DB_STATEMENT_TIMEOUT_MS = 8_000;
export const USAGE_RECEIPTS_RETRY_AFTER_SECONDS = 5;

type ReceiptsPhase = 'auth' | 'db';

class ReceiptsPhaseTimeoutError extends Error {
  constructor(
    readonly phase: ReceiptsPhase,
    readonly timeoutMs: number
  ) {
    super(`usage receipts ${phase} phase timed out after ${timeoutMs}ms`);
    this.name = 'ReceiptsPhaseTimeoutError';
  }
}

async function runPhase<T>(
  phase: ReceiptsPhase,
  timeoutMs: number,
  operation: () => Promise<T>
): Promise<T> {
  const work = operation();
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new ReceiptsPhaseTimeoutError(phase, timeoutMs)),
    timeoutMs
  );
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    // A stalled operation may still reject after the phase returned; never leave it unhandled.
    void work.catch(() => {});
  }
}

function postgresSqlState(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      /^[0-9A-Z]{5}$/.test(current.code)
    ) {
      return current.code;
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return null;
}

function phaseTimeoutResponse(phase: ReceiptsPhase, timeoutMs: number): Response {
  console.warn(
    JSON.stringify({
      event: 'usage_receipts_phase_timeout',
      phase,
      timeout_ms: timeoutMs,
      status: 503,
    })
  );
  return Response.json(
    { error: 'Usage receipts temporarily unavailable' },
    {
      status: 503,
      headers: {
        'cache-control': 'no-store',
        'retry-after': String(USAGE_RECEIPTS_RETRY_AFTER_SECONDS),
      },
    }
  );
}

/**
 * The authenticated read that turns a deferred usage id into an actual charge.
 *
 * The gateway knows `microdollar_usage.id` before the provider call, but the write is deferred
 * with `after()`, so a 200 does not prove a committed row. This route answers by primary key
 * against the primary: `recorded` means the row exists with its cost, `pending` means it does
 * not. A missing row is never free and is never retried here — the caller only discloses it.
 *
 * Because the read is keyed by a caller-supplied id, it only answers for a row the benchmark
 * path wrote: the project must be the platform value or a canonical pool id. Any other row is
 * reported `pending` without its cost, payer or project, so the endpoint cannot be used to read
 * unrelated usage and cannot become a second billing path.
 *
 * `authorize` is the route's authentication: it runs first, before the body is read, and any
 * response it returns is sent as is. There is no default.
 */
export async function handleBenchmarkUsageReceipts(
  request: Request,
  authorize: (request: Request) => Promise<Response | null>
): Promise<Response> {
  let unauthorized: Response | null;
  try {
    unauthorized = await runPhase('auth', USAGE_RECEIPTS_AUTH_TIMEOUT_MS, () => authorize(request));
  } catch (error) {
    if (error instanceof ReceiptsPhaseTimeoutError) {
      return phaseTimeoutResponse(error.phase, error.timeoutMs);
    }
    throw error;
  }
  if (unauthorized) return unauthorized;

  const body = await readRequestJson(request, MAX_CONTROL_REQUEST_BYTES);
  if (!body.ok && body.reason === 'too_large') return requestTooLargeResponse();
  const parsed = BenchmarkUsageReceiptRequestSchema.safeParse(body.ok ? body.value : null);
  if (!parsed.success) {
    return Response.json({ error: 'Invalid request' }, { status: 400 });
  }

  let rows: UsageReceiptRow[];
  try {
    rows = await runPhase('db', USAGE_RECEIPTS_DB_TIMEOUT_MS, () =>
      readUsageRows(parsed.data.usageIds)
    );
  } catch (error) {
    if (error instanceof ReceiptsPhaseTimeoutError) {
      return phaseTimeoutResponse(error.phase, error.timeoutMs);
    }
    if (postgresSqlState(error) === '57014') {
      return phaseTimeoutResponse('db', USAGE_RECEIPTS_DB_STATEMENT_TIMEOUT_MS);
    }
    throw error;
  }

  const byId = new Map(rows.map(row => [row.id, row]));
  const receipts: BenchmarkUsageReceipt[] = parsed.data.usageIds.map(usageId => {
    const row = byId.get(usageId);
    // A row outside the reserved benchmark namespace is not this endpoint's to disclose.
    const project = row ? parseBenchmarkProjectId(row.project_id) : null;
    const isBenchmarkRow = row?.project_id === BENCHMARK_PLATFORM_PROJECT_ID || project !== null;
    if (!row || !isBenchmarkRow) {
      return {
        usageId,
        status: 'pending',
        microdollars: null,
        payerType: null,
        payerId: null,
        projectId: null,
        requestedModel: null,
        model: null,
        createdAt: null,
      };
    }
    return {
      usageId,
      status: 'recorded',
      microdollars: Math.max(0, row.cost),
      payerType: row.organization_id ? 'organization' : 'user',
      payerId: row.organization_id ?? row.kilo_user_id,
      projectId: row.project_id ?? null,
      // `requested_model` is what the case signed; `model` is what the provider reported.
      requestedModel: row.requested_model ?? null,
      model: row.model ?? null,
      // PostgreSQL renders `timestamptz` as `+00`, which is not strict ISO 8601.
      createdAt: new Date(row.created_at).toISOString(),
    };
  });

  return Response.json({ receipts });
}

interface UsageReceiptRow {
  id: string;
  cost: number;
  kilo_user_id: string;
  organization_id: string | null;
  project_id: string | null;
  model: string | null;
  requested_model: string | null;
  created_at: string;
}

async function readUsageRows(usageIds: string[]): Promise<UsageReceiptRow[]> {
  return db.transaction(async tx => {
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = '${USAGE_RECEIPTS_DB_STATEMENT_TIMEOUT_MS}'`)
    );
    return tx
      .select({
        id: microdollar_usage.id,
        cost: microdollar_usage.cost,
        kilo_user_id: microdollar_usage.kilo_user_id,
        organization_id: microdollar_usage.organization_id,
        project_id: microdollar_usage.project_id,
        model: microdollar_usage.model,
        requested_model: microdollar_usage.requested_model,
        created_at: microdollar_usage.created_at,
      })
      .from(microdollar_usage)
      .where(inArray(microdollar_usage.id, usageIds));
  });
}
