import { sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';

type DbInstance = typeof db;

type UsageQueryParams = {
  db: DbInstance;
  route: string;
  queryLabel: string;
  scope: 'user' | 'org' | 'admin';
  period: string | null;
  timeoutMs?: number;
  /** Leaves the database error message, which names the query's bound parameters, out of the log. */
  omitErrorMessage?: boolean;
  /** Runs every statement of `queryFn` in one read-only snapshot. */
  snapshot?: boolean;
  /**
   * Ignores the active read scope's deadline, for a lookup cached across
   * requests whose shared promise must not inherit one caller's deadline.
   */
  ignoreReadScopeDeadline?: boolean;
};

function parseTimeoutEnv(envKey: string, fallback: number): number {
  const raw = getEnvVariable(envKey);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function defaultTimeoutForScope(scope: 'user' | 'org' | 'admin'): number {
  if (scope === 'admin') return parseTimeoutEnv('USAGE_QUERY_TIMEOUT_ADMIN_MS', 20_000);
  if (scope === 'org') return parseTimeoutEnv('USAGE_QUERY_TIMEOUT_ORG_MS', 10_000);
  return parseTimeoutEnv('USAGE_QUERY_TIMEOUT_USER_MS', 5_000);
}

const QUERY_CANCELED = '57014';

/** Whether `error`, or an error it wraps, is PostgreSQL cancelling a statement, as `statement_timeout` does. */
function isStatementTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && current.code === QUERY_CANCELED) return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

function clampTimeoutMs(timeoutMs: number, remainingMs: number): number {
  const bounded = timeoutMs === 0 ? remainingMs : Math.min(timeoutMs, remainingMs);
  return Math.max(1, Math.trunc(bounded));
}

export async function timedUsageQuery<T>(
  params: UsageQueryParams,
  queryFn: (tx: DbInstance, options: { timeoutMs: number }) => Promise<T>
): Promise<T> {
  const rawTimeout = params.timeoutMs ?? defaultTimeoutForScope(params.scope);
  let timeoutMs = Math.max(0, Math.trunc(rawTimeout));
  if (!Number.isFinite(timeoutMs)) {
    throw new Error(`Invalid statement_timeout: ${String(rawTimeout)}`);
  }
  const readScope = params.ignoreReadScopeDeadline ? undefined : currentUsageReadScope();
  const bounded = readScope?.remainingTimeoutMs() !== undefined;
  const start = performance.now();
  let rowCount = 0;

  try {
    const remainingBefore = readScope?.remainingTimeoutMs();
    if (remainingBefore !== undefined) {
      if (remainingBefore <= 0) {
        timeoutMs = 0;
        throw new TRPCError({
          code: 'TIMEOUT',
          message: 'Usage data temporarily unavailable',
        });
      }
      timeoutMs = clampTimeoutMs(timeoutMs, remainingBefore);
    }
    const config = params.snapshot
      ? ({ isolationLevel: 'repeatable read', accessMode: 'read only' } as const)
      : undefined;
    const result = await params.db.transaction(async tx => {
      // Waiting for a pooled connection can consume the remaining budget, so
      // re-read the deadline now and abort before running any statement.
      const remainingInTx = readScope?.remainingTimeoutMs();
      if (remainingInTx !== undefined) {
        if (remainingInTx <= 0) {
          timeoutMs = 0;
          throw new TRPCError({
            code: 'TIMEOUT',
            message: 'Usage data temporarily unavailable',
          });
        }
        timeoutMs = clampTimeoutMs(timeoutMs, remainingInTx);
      }
      // SET doesn't accept parameterized values in PostgreSQL; timeoutMs is
      // validated as a finite integer above, so raw interpolation is safe here.
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeoutMs}'`));
      return queryFn(tx as unknown as DbInstance, { timeoutMs });
    }, config);

    rowCount = Array.isArray(result) ? result.length : 1;
    return result;
  } catch (error) {
    const deadlineTimedOut = error instanceof TRPCError && error.code === 'TIMEOUT';
    const statementTimedOut = isStatementTimeout(error);
    console.error(
      JSON.stringify({
        type: 'usage_query_error',
        route: params.route,
        queryLabel: params.queryLabel,
        scope: params.scope,
        period: params.period,
        reason: statementTimedOut || deadlineTimedOut ? 'timeout' : 'query_failed',
        ...(!params.omitErrorMessage && {
          message: error instanceof Error ? error.message : String(error),
        }),
      })
    );
    if (deadlineTimedOut || (bounded && statementTimedOut)) {
      throw new TRPCError({
        code: 'TIMEOUT',
        message: 'Usage data temporarily unavailable',
      });
    }
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Usage data temporarily unavailable',
    });
  } finally {
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    console.log(
      JSON.stringify({
        type: 'usage_query',
        route: params.route,
        queryLabel: params.queryLabel,
        scope: params.scope,
        period: params.period,
        durationMs,
        rowCount,
        timeoutMs,
      })
    );
  }
}
