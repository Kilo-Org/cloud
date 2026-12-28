import 'server-only';
import { sql } from 'drizzle-orm';
import { getPostgresErrorCode } from '@/lib/db-errors';
export const RETENTION_TIME_BUDGET_MS = 120_000;
const MIN_BATCH_TIMEOUT_MS = 1_000;
export const MAX_STATEMENT_TIMEOUT_MS = 15_000;
export const MAX_LOCK_TIMEOUT_MS = 5_000;
// lock_not_available (lock_timeout) and query_canceled (statement_timeout).
const BATCH_TIMEOUT_SQLSTATES = new Set(['55P03', '57014']);
export type RetentionBatchResult = { deletedCount: number; hasMore: boolean };
export type RetentionBatchOutcome = RetentionBatchResult & {
  batchesRun: number;
  timedOut: boolean;
};
type BatchTimeouts = { statementTimeoutMs: number; lockTimeoutMs: number };
export function isRetentionBatchTimeout(error: unknown): boolean {
  const code = getPostgresErrorCode(error);
  return code !== null && BATCH_TIMEOUT_SQLSTATES.has(code);
}
export function resolveBatchTimeouts(
  remainingMs: number,
  caps: { maxStatementTimeoutMs?: number; maxLockTimeoutMs?: number } = {}
): BatchTimeouts {
  const clamp = (capMs = Number.POSITIVE_INFINITY) =>
    Math.max(MIN_BATCH_TIMEOUT_MS, Math.min(Math.floor(remainingMs), capMs));
  return {
    statementTimeoutMs: clamp(caps.maxStatementTimeoutMs),
    lockTimeoutMs: clamp(caps.maxLockTimeoutMs),
  };
}
export function batchTimeoutStatement(timeouts: BatchTimeouts) {
  // PostgreSQL rejects a parameterized SET; set both timeouts in one round trip.
  return sql.raw(
    `SET LOCAL statement_timeout = '${timeouts.statementTimeoutMs}'; SET LOCAL lock_timeout = '${timeouts.lockTimeoutMs}'`
  );
}
export function isRetentionRunExhausted(batchesRun: number, maxBatches: number, deadline: number) {
  return batchesRun >= maxBatches || Date.now() >= deadline;
}
export async function runRetentionBatches(params: {
  deadline: number;
  maxBatches?: number;
  runBatch: (remainingMs: number) => Promise<RetentionBatchResult>;
}): Promise<RetentionBatchOutcome> {
  const maxBatches = params.maxBatches ?? Number.POSITIVE_INFINITY;
  let deletedCount = 0;
  let batchesRun = 0;
  let hasMore = false;
  for (;;) {
    let result: RetentionBatchResult;
    try {
      result = await params.runBatch(params.deadline - Date.now());
    } catch (error) {
      if (!isRetentionBatchTimeout(error)) throw error;
      return { deletedCount, batchesRun: batchesRun + 1, hasMore: true, timedOut: true };
    }
    deletedCount += result.deletedCount;
    batchesRun++;
    if (!result.hasMore || result.deletedCount === 0) break;
    if (isRetentionRunExhausted(batchesRun, maxBatches, params.deadline)) {
      hasMore = true;
      break;
    }
  }
  return { deletedCount, batchesRun, hasMore, timedOut: false };
}
