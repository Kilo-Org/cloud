/**
 * Shared orchestration for the durable Bouncer event outboxes: reclaim, bounded claim, owner
 * soft-delete recheck, payload validation, delivery, claim-fenced marks, and terminal purge.
 */
import 'server-only';

import { eq, inArray } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import type { BouncerDeliveryResult } from '@kilocode/web-shared/lib/bouncer/client';
import { kilocode_users } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';

/** Rows claimed per batch, so a pass that hits its budget strands at most one batch. */
const CLAIM_BATCH_SIZE = 10;
/** Wall-clock budget for one pass; each delivery has its own 5s timeout. */
export const DURABLE_OUTBOX_DEFAULT_BUDGET_MS = 45_000;

type Database = typeof db;
type Log = (message: string, extra: Record<string, unknown>) => void;
type Source = 'immediate' | 'cron';
type Outcome = 'delivered' | 'retried' | 'failed';
type Claim = { id: string; claimedAt: string };
type MutationInput = Claim & { error?: string | null };
type RetryResult = { outcome: 'retried' | 'failed' };
type PurgeResult = { deliveredPurged: number; failedPurged: number };
type OutboxRow = {
  id: string;
  user_id: string;
  status: string;
  attempts: number;
  claimed_at: string | null;
  payload: unknown;
};

export type DurableOutboxSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  deliveredPurged: number;
  failedPurged: number;
};

export type DurableOutboxConfig<Row extends OutboxRow, Body> = {
  /** Table-specific state transitions and bounded queries; called with the shared `db`. */
  operations: {
    reclaimStale(database: Database, limit: number): Promise<Row[]>;
    claimDue(database: Database, limit: number): Promise<Row[]>;
    markDelivered(database: Database, input: Claim): Promise<Row | null>;
    markFailed(database: Database, input: MutationInput): Promise<Row | null>;
    markRetry(database: Database, input: MutationInput): Promise<RetryResult | null>;
    deleteClaimed(database: Database, input: Claim): Promise<boolean>;
    purgeExpired(database: Database, limit: number): Promise<PurgeResult>;
  };
  parsePayload: (payload: unknown) => Body | null;
  deliver: (body: Body, source: Source) => Promise<BouncerDeliveryResult>;
  /** Event slug used in log messages, e.g. "usage-event". */
  eventName: string;
  logFields: (row: Row, source: Source) => Record<string, unknown>;
  /** Supplying `logInfo` logs successful deliveries and skipped delivery marks. */
  logInfo?: Log;
  logWarning: Log;
  logError: Log;
  /** Logs a retry failure before the mark so a mark error cannot hide the transport error. */
  logRetryFailure: (row: Row, source: Source, error: string) => void;
  /** Also logs exhaustion with `logError` when the retry mark reaches the attempt cap. */
  logRetryExhausted?: boolean;
  /** Groups rows into sequential lanes drained concurrently; `orderRows` sets lane order. */
  laneKey?: (row: Row) => string;
  orderRows?: (rows: Row[]) => Row[];
};

/**
 * Delivers one claimed row and drives its claim-fenced mark. Marks are fenced on `claimed_at`,
 * so a late mark from a reclaimed claim is a no-op that leaves the row to the newer claim.
 */
export async function dispatchDurableOutboxRow<Row extends OutboxRow, Body>(
  row: Row,
  source: Source,
  config: DurableOutboxConfig<Row, Body>,
  ownerBlockedReasons?: ReadonlyMap<string, string | null>
): Promise<Outcome> {
  const { operations, eventName, logFields } = config;
  const fields = logFields(row, source);
  const claimedAt = row.claimed_at;
  if (!claimedAt) {
    // Unreachable through the claim functions, which always stamp the claim.
    config.logError(`Bouncer ${eventName} outbox row claimed without a claim token`, fields);
    return 'failed';
  }

  // A soft delete after enqueue must not send the deleted account's PII: recheck the owner here and
  // drop the claim instead. The delete is fenced on this claim, so it never removes a newer claim.
  const blockedReason = await ownerBlockedReasonForRow(row, ownerBlockedReasons);
  if (blockedReason && isGoneOrDeletingBlockedReason(blockedReason)) {
    config.logWarning(
      `Dropping bouncer ${eventName.replace('-', ' ')} for a soft-deleted user`,
      fields
    );
    await operations.deleteClaimed(db, { id: row.id, claimedAt });
    return 'failed';
  }

  // Persisted JSON is untrusted at this boundary; fail a malformed row visibly, never silently.
  const body = config.parsePayload(row.payload);
  if (!body) {
    config.logError(`Bouncer ${eventName} outbox row has an invalid payload`, fields);
    const failed = await operations.markFailed(db, {
      id: row.id,
      claimedAt,
      error: 'invalid_payload',
    });
    return failed ? 'failed' : 'retried';
  }

  const result = await config.deliver(body, source);
  if (result.delivered) {
    const markedRow = await operations.markDelivered(db, { id: row.id, claimedAt });
    if (config.logInfo) {
      if (markedRow) {
        config.logInfo(
          `Delivered bouncer ${eventName.replace('-', ' ')}`,
          logFields(markedRow, source)
        );
      } else {
        // The claim was reclaimed and re-claimed mid-flight; the newer claim owns the row now.
        config.logWarning(
          `Bouncer ${eventName} delivery mark skipped: claim already transitioned`,
          fields
        );
      }
    }
    return 'delivered';
  }

  const error = result.status === null ? result.error : `${result.error} (status ${result.status})`;
  if (result.permanent) {
    config.logError(`Bouncer ${eventName} delivery permanently failed`, { ...fields, error });
    const failed = await operations.markFailed(db, { id: row.id, claimedAt, error });
    return failed ? 'failed' : 'retried';
  }

  config.logRetryFailure(row, source, error);
  const retry = await operations.markRetry(db, { id: row.id, claimedAt, error });
  const outcome = retry?.outcome === 'failed' ? 'failed' : 'retried';
  if (outcome === 'failed' && config.logRetryExhausted) {
    config.logError(`Bouncer ${eventName} delivery exhausted retries`, { ...fields, error });
  }
  return outcome;
}

/**
 * Drains one outbox in a bounded pass and returns a per-step summary. With `laneKey`, rows are
 * grouped into sequential lanes drained concurrently up to `concurrency` (default 1).
 */
export async function dispatchDurableOutboxPass<Row extends OutboxRow, Body>(
  config: DurableOutboxConfig<Row, Body>,
  params: { limit: number; budgetMs: number; concurrency?: number }
): Promise<DurableOutboxSummary> {
  const { operations, eventName, logFields, logWarning } = config;
  const { limit, budgetMs } = params;
  const startedAt = Date.now();

  // Reclaim `sending` claims left behind by crashed drainers.
  const reclaimed = await operations.reclaimStale(db, limit);
  for (const row of reclaimed) {
    logWarning(`Reclaimed stale bouncer ${eventName} outbox claim`, logFields(row, 'cron'));
  }

  // Claim due `pending` rows in bounded batches and deliver each.
  const counts: Record<Outcome, number> = { delivered: 0, retried: 0, failed: 0 };
  const stoppedPayers = new Set<string>();
  let claimedTotal = 0;
  let remaining = limit;
  while (remaining > 0 && Date.now() - startedAt < budgetMs) {
    const claimed = await operations.claimDue(db, Math.min(remaining, CLAIM_BATCH_SIZE));
    if (claimed.length === 0) break;
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    const laneKey = config.laneKey;
    if (laneKey) {
      await dispatchLaneBatch(claimed, {
        config,
        laneKey,
        counts,
        budgetMs,
        startedAt,
        concurrency: params.concurrency ?? 1,
        stoppedPayers,
      });
    } else {
      const first = claimed[0];
      if (first && Date.now() - startedAt >= budgetMs) {
        logWarning(`Bouncer ${eventName} outbox pass hit its budget`, logFields(first, 'cron'));
        break;
      }
      const ownerBlockedReasons = await prefetchOwnerBlockedReasons(claimed);
      for (const row of claimed) {
        if (Date.now() - startedAt >= budgetMs) {
          logWarning(`Bouncer ${eventName} outbox pass hit its budget`, logFields(row, 'cron'));
          break;
        }
        counts[await dispatchDurableOutboxRow(row, 'cron', config, ownerBlockedReasons)] += 1;
      }
    }
  }

  const purge = await operations.purgeExpired(db, limit);
  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts, ...purge };
}

/**
 * Dispatches one claimed batch across payer lanes with bounded concurrency, keeping each lane
 * sequential and oldest-first. A per-row error stops only its payer lane.
 */
async function dispatchLaneBatch<Row extends OutboxRow, Body>(
  claimed: Row[],
  context: {
    config: DurableOutboxConfig<Row, Body>;
    laneKey: (row: Row) => string;
    counts: Record<Outcome, number>;
    budgetMs: number;
    startedAt: number;
    concurrency: number;
    stoppedPayers: Set<string>;
  }
): Promise<void> {
  const { config, laneKey, counts, budgetMs, startedAt, concurrency, stoppedPayers } = context;
  const { eventName, logFields, logWarning, logError } = config;
  const ordered = config.orderRows ? config.orderRows(claimed) : claimed;
  const lanesByPayer = new Map<string, Row[]>();
  for (const row of ordered) {
    const key = laneKey(row);
    const lane = lanesByPayer.get(key);
    if (lane) lane.push(row);
    else lanesByPayer.set(key, [row]);
  }
  const lanes = [...lanesByPayer.entries()];
  const budgetExhausted = () => Date.now() - startedAt >= budgetMs;
  const logBudget = (row: Row) =>
    logWarning(`Bouncer ${eventName} outbox pass hit its budget`, logFields(row, 'cron'));
  const workerCount = Math.min(concurrency, lanes.length);

  // Prefetch only the owners whose first row can actually consume the snapshot: the first row of
  // each eligible lane that starts in the initial worker wave. Later lanes and deferred rows
  // recheck freshness individually.
  const snapshotRows: Row[] = [];
  if (!budgetExhausted()) {
    for (const [key, rows] of lanes) {
      if (snapshotRows.length >= workerCount) break;
      if (stoppedPayers.has(key)) continue;
      const first = rows[0];
      if (first) snapshotRows.push(first);
    }
  }
  const snapshotRowIds = new Set(snapshotRows.map(row => row.id));
  const ownerBlockedReasons = await prefetchOwnerBlockedReasons(snapshotRows);

  let nextLane = 0;
  const runWorker = async () => {
    while (nextLane < lanes.length) {
      const lane = lanes[nextLane];
      if (!lane) return;
      const [key, rows] = lane;
      if (stoppedPayers.has(key)) {
        // A payer that threw earlier in this pass remains stopped across later batches so newer
        // rows cannot overtake the rows its failure left claimed.
        nextLane += 1;
        continue;
      }
      const first = rows[0];
      if (budgetExhausted()) {
        if (first) logBudget(first);
        return;
      }
      nextLane += 1;
      for (const row of rows) {
        if (budgetExhausted()) {
          logBudget(row);
          break;
        }
        // Only rows that start in the first wave may use the batch snapshot; any deferred row
        // rechecks its owner so a deletion that lands while earlier work is in flight still
        // suppresses the send.
        const ownerSnapshot = snapshotRowIds.has(row.id) ? ownerBlockedReasons : undefined;
        try {
          counts[await dispatchDurableOutboxRow(row, 'cron', config, ownerSnapshot)] += 1;
        } catch (error) {
          stoppedPayers.add(key);
          logError(`Bouncer ${eventName} dispatch failed; leaving row for retry`, {
            ...logFields(row, 'cron'),
            error: error instanceof Error ? error.name : String(error),
          });
          break;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

/**
 * Prefetches owner soft-delete verdicts for the first worker wave in one query. Deferred rows
 * recheck per row; absent owners count as not soft-deleted, matching the per-row lookup.
 */
async function prefetchOwnerBlockedReasons(rows: OutboxRow[]): Promise<Map<string, string | null>> {
  const userIds = [...new Set(rows.map(row => row.user_id))];
  if (userIds.length === 0) return new Map();
  const owners = await db
    .select({ id: kilocode_users.id, blockedReason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, userIds));
  return new Map(owners.map(owner => [owner.id, owner.blockedReason]));
}

async function ownerBlockedReasonForRow(
  row: OutboxRow,
  ownerBlockedReasons?: ReadonlyMap<string, string | null>
): Promise<string | null | undefined> {
  if (ownerBlockedReasons) {
    return ownerBlockedReasons.get(row.user_id);
  }
  const [owner] = await db
    .select({ blockedReason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, row.user_id))
    .limit(1);
  return owner?.blockedReason;
}
