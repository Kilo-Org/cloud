/**
 * Cron drainer for the durable Bouncer credit-event outbox.
 *
 * One pass: reclaim stale claims, claim due rows in bounded batches, validate each persisted JSON
 * body, deliver it over HTTP, and mark delivered/retry/fail; then purge terminal rows past
 * retention. The row transitions live in `@kilocode/db/bouncer-credit-event-outbox`; this module
 * orchestrates them and delivers via `deliverCreditEventWireBody`, which returns the real HTTP
 * outcome. A row is marked delivered only on a real success, so a transport error can never be
 * recorded as delivered. A permanent result (for example bouncer is not configured) fails the row
 * immediately; anything else backs off and retries up to the attempt cap before failing visibly.
 *
 * The pass is bounded so it always fits a serverless invocation: at most `limit` rows are claimed
 * and the loop stops once `budgetMs` has elapsed. Rows claimed but not finished are left `sending`
 * and are reclaimed by the stale-claim window on the next pass. Distinct payers are dispatched
 * concurrently up to a bounded worker pool while each payer's rows stay strictly sequential and
 * oldest-first, so a slow delivery for one payer cannot stall unrelated payers.
 */
import 'server-only';

import { eq, inArray } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  bouncerAccountId,
  deliverCreditEventWireBody,
} from '@kilocode/web-shared/lib/bouncer/client';
import { parseBouncerCreditEventBody } from '@kilocode/web-shared/lib/bouncer/credit-event-schema';
import { BOUNCER_ADMISSION_WAIT } from '@kilocode/web-shared/lib/bouncer/sts-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  claimBouncerCreditEventByEventId,
  claimDueBouncerCreditEvents,
  deleteBouncerCreditEvent,
  markBouncerCreditEventDelivered,
  markBouncerCreditEventFailed,
  markBouncerCreditEventRetry,
  purgeExpiredBouncerCreditEvents,
  reclaimStaleBouncerCreditEvents,
} from '@kilocode/db/bouncer-credit-event-outbox';
import { kilocode_users, type BouncerCreditEventOutboxRow } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';

const logInfo = sentryLogger('bouncer-credit-event-outbox', 'info');
const logWarning = sentryLogger('bouncer-credit-event-outbox', 'warning');
const logError = sentryLogger('bouncer-credit-event-outbox', 'error');

/** Total rows one pass may claim; also bounds the reclaim and purge batches. */
const DEFAULT_CLAIM_LIMIT = 100;
/** Rows claimed per batch, so a pass that hits its budget strands at most one batch. */
const CLAIM_BATCH_SIZE = 10;
/** Wall-clock budget for one pass; each delivery has its own 5s timeout. */
const DEFAULT_BUDGET_MS = 45_000;
/** Default number of distinct payer lanes delivered concurrently in one pass. */
const DEFAULT_CONCURRENCY = 5;

export type BouncerCreditEventOutboxDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  deliveredPurged: number;
  failedPurged: number;
};

/** Normalizes optional concurrency so a non-finite value can never yield zero workers. */
function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.max(1, Math.floor(value));
}

type OutboxDispatchOutcome = 'delivered' | 'retried' | 'failed';

type OutboxDispatchSource = 'immediate' | 'cron';

/**
 * Claims and delivers the row for `eventId` right after a webhook enqueued it, so bouncer's payer
 * standing includes this failure before the same webhook asks for a charge verdict. Resolves true
 * only when this call delivered the event. A row the drainer holds, an already terminal row, or a
 * failed delivery resolves false: the row stays with the outbox, and the cron drainer retries it.
 * Never throws.
 */
export async function deliverBouncerCreditEventNow(eventId: string): Promise<boolean> {
  let row: BouncerCreditEventOutboxRow | null;
  try {
    row = await claimBouncerCreditEventByEventId(db, eventId);
  } catch (error) {
    logError('Bouncer credit-event outbox claim failed', {
      event_id: eventId,
      error: error instanceof Error ? error.name : String(error),
    });
    return false;
  }
  if (!row) return false;
  try {
    return (await dispatchCreditEvent(row, 'immediate')) === 'delivered';
  } catch (error) {
    // The row stays claimed and the stale-claim window hands it back to the drainer.
    logError('Immediate bouncer credit-event delivery failed; the cron drainer retries it', {
      event_id: eventId,
      error: error instanceof Error ? error.name : String(error),
    });
    return false;
  }
}

/**
 * Drains the Bouncer credit-event outbox in one cron pass and returns a per-step summary for the
 * cron route. `limit` bounds the rows handled in this pass; `budgetMs` bounds its wall time.
 */
export async function dispatchQueuedBouncerCreditEvents(params?: {
  limit?: number;
  budgetMs?: number;
  concurrency?: number;
}): Promise<BouncerCreditEventOutboxDispatchSummary> {
  const limit = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  const budgetMs = params?.budgetMs ?? DEFAULT_BUDGET_MS;
  const concurrency = normalizeConcurrency(params?.concurrency);
  const startedAt = Date.now();

  // Reclaim `sending` claims left behind by crashed drainers.
  const reclaimed = await reclaimStaleBouncerCreditEvents(db, limit);
  for (const row of reclaimed) {
    logWarning('Reclaimed stale bouncer credit-event outbox claim', outboxLogFields(row, 'cron'));
  }

  // Claim due `pending` rows in bounded batches and deliver each.
  const counts: Record<OutboxDispatchOutcome, number> = { delivered: 0, retried: 0, failed: 0 };
  const stoppedPayers = new Set<string>();
  let claimedTotal = 0;
  let remaining = limit;
  while (remaining > 0 && Date.now() - startedAt < budgetMs) {
    const claimed = await claimDueBouncerCreditEvents(db, Math.min(remaining, CLAIM_BATCH_SIZE));
    if (claimed.length === 0) {
      break;
    }
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    await dispatchClaimedBatch(claimed, {
      concurrency,
      budgetMs,
      startedAt,
      counts,
      stoppedPayers,
    });
  }

  const purge = await purgeExpiredBouncerCreditEvents(db, limit);

  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts, ...purge };
}

/**
 * Delivers one claimed credit event and drives its delivery mark. Marks are claim-fenced on
 * `claimed_at`, so a late mark from a reclaimed claim is a no-op that leaves the row to the newer
 * claim.
 */
async function dispatchCreditEvent(
  row: BouncerCreditEventOutboxRow,
  source: OutboxDispatchSource,
  ownerBlockedReasons?: ReadonlyMap<string, string | null>
): Promise<OutboxDispatchOutcome> {
  const claimedAt = row.claimed_at;
  if (!claimedAt) {
    // Unreachable through `claimDueBouncerCreditEvents`, which always stamps the claim.
    logError(
      'Bouncer credit-event outbox row claimed without a claim token',
      outboxLogFields(row, source)
    );
    return 'failed';
  }

  // A soft delete after enqueue must not send the deleted account's PII: recheck the owner here and
  // drop the claim instead. This only prevents a send that has not happened; a delivery already
  // made before the deletion cannot be undone. The delete is fenced on this claim, so it never
  // removes a row a newer claim owns.
  const blockedReason = await ownerBlockedReasonForRow(row, ownerBlockedReasons);
  if (blockedReason && isGoneOrDeletingBlockedReason(blockedReason)) {
    logWarning(
      'Dropping bouncer credit event for a soft-deleted user',
      outboxLogFields(row, source)
    );
    await deleteBouncerCreditEvent(db, { id: row.id, claimedAt });
    return 'failed';
  }

  // Persisted JSON is untrusted at this boundary; fail a malformed row visibly, never silently.
  const body = parseBouncerCreditEventBody(row.payload);
  if (!body) {
    logError(
      'Bouncer credit-event outbox row has an invalid payload',
      outboxLogFields(row, source)
    );
    const failed = await markBouncerCreditEventFailed(db, {
      id: row.id,
      claimedAt,
      error: 'invalid_payload',
    });
    return failed ? 'failed' : 'retried';
  }

  const result =
    source === 'immediate'
      ? await deliverCreditEventWireBody(body, undefined, BOUNCER_ADMISSION_WAIT)
      : await deliverCreditEventWireBody(body);

  if (result.delivered) {
    const delivered = await markBouncerCreditEventDelivered(db, { id: row.id, claimedAt });
    if (!delivered) {
      // The claim was reclaimed and re-claimed mid-flight; the newer claim owns the row now.
      logWarning(
        'Bouncer credit-event delivery mark skipped: claim already transitioned',
        outboxLogFields(row, source)
      );
      return 'delivered';
    }
    logInfo('Delivered bouncer credit event', outboxLogFields(delivered, source));
    return 'delivered';
  }

  const error = result.status === null ? result.error : `${result.error} (status ${result.status})`;
  if (result.permanent) {
    logError('Bouncer credit-event delivery permanently failed', {
      ...outboxLogFields(row, source),
      error,
    });
    const failed = await markBouncerCreditEventFailed(db, { id: row.id, claimedAt, error });
    return failed ? 'failed' : 'retried';
  }

  logError('Bouncer credit-event delivery failed', { ...outboxLogFields(row, source), error });
  const retry = await markBouncerCreditEventRetry(db, { id: row.id, claimedAt, error });
  return retry?.outcome === 'failed' ? 'failed' : 'retried';
}

async function ownerBlockedReasonForRow(
  row: BouncerCreditEventOutboxRow,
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

/**
 * Prefetches the soft-delete verdict for the rows that start in the first worker wave, coalescing
 * their owner lookups into one query. Deferred rows recheck their owner per row so a deletion that
 * lands while earlier work is in flight still suppresses the send. Users absent from the map are
 * treated as not soft-deleted, matching the per-row lookup which only drops a row when an owner
 * exists with a gone/deleting reason.
 */
async function prefetchOwnerBlockedReasons(
  rows: BouncerCreditEventOutboxRow[]
): Promise<Map<string, string | null>> {
  const userIds = [...new Set(rows.map(row => row.user_id))];
  if (userIds.length === 0) return new Map();
  const owners = await db
    .select({ id: kilocode_users.id, blockedReason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, userIds));
  return new Map(owners.map(owner => [owner.id, owner.blockedReason]));
}

/** Payer lane key: an organization payer when the payload carries a non-empty `orgId`, else user. */
function payerKey(row: BouncerCreditEventOutboxRow): string {
  const payload = row.payload as unknown;
  const orgId =
    payload && typeof payload === 'object' && 'orgId' in payload
      ? (payload as { orgId?: unknown }).orgId
      : undefined;
  return bouncerAccountId(row.user_id, typeof orgId === 'string' ? orgId : undefined);
}

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const NANOSECONDS_PER_MILLISECOND = BigInt(1_000_000);
const ZERO_NANOSECONDS = BigInt(0);

/**
 * Converts a PostgreSQL/ISO timestamp string to epoch nanoseconds, preserving sub-millisecond
 * precision that `Date.parse` truncates before the ID tie-breaker runs.
 */
function timestampToNanoseconds(value: string): bigint {
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed)
      ? BigInt(parsed) * NANOSECONDS_PER_MILLISECOND
      : ZERO_NANOSECONDS;
  }
  const [, year, month, day, hour, minute, second, fraction = '', zone] = match;
  let offsetMinutes = 0;
  if (zone && zone.toUpperCase() !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const offsetRemainder = Number(digits.slice(2, 4) || '0');
    offsetMinutes = sign * (offsetHours * 60 + offsetRemainder);
  }
  const wholeMilliseconds =
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second)
    ) -
    offsetMinutes * 60_000;
  const fractionalNanoseconds = BigInt(fraction.padEnd(9, '0').slice(0, 9));
  return BigInt(wholeMilliseconds) * NANOSECONDS_PER_MILLISECOND + fractionalNanoseconds;
}

function sortOldestFirst(rows: BouncerCreditEventOutboxRow[]): BouncerCreditEventOutboxRow[] {
  return rows
    .map(row => ({ row, at: timestampToNanoseconds(row.created_at) }))
    .sort((a, b) => {
      if (a.at !== b.at) return a.at < b.at ? -1 : 1;
      return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
    })
    .map(entry => entry.row);
}

/**
 * Dispatches one claimed batch with bounded concurrency across distinct payer lanes, keeping each
 * payer's rows strictly sequential and oldest-first. Budget exhaustion leaves unstarted rows
 * `sending` for stale-claim reclaim; an unexpected per-row error logs and stops only that payer's
 * lane without aborting other lanes or skipping the terminal purge.
 */
async function dispatchClaimedBatch(
  claimed: BouncerCreditEventOutboxRow[],
  context: {
    concurrency: number;
    budgetMs: number;
    startedAt: number;
    counts: Record<OutboxDispatchOutcome, number>;
    stoppedPayers: Set<string>;
  }
): Promise<void> {
  const ordered = sortOldestFirst(claimed);
  const lanesByPayer = new Map<string, BouncerCreditEventOutboxRow[]>();
  for (const row of ordered) {
    const key = payerKey(row);
    const lane = lanesByPayer.get(key);
    if (lane) {
      lane.push(row);
    } else {
      lanesByPayer.set(key, [row]);
    }
  }
  const lanes = [...lanesByPayer.entries()];
  const { concurrency, budgetMs, startedAt, counts, stoppedPayers } = context;
  const budgetExhausted = () => Date.now() - startedAt >= budgetMs;
  const workerCount = Math.min(concurrency, lanes.length);

  // Prefetch only the owners whose first row can actually consume the snapshot: the first row of
  // each eligible lane that starts in the initial worker wave. Later lanes and deferred rows
  // recheck freshness individually.
  const snapshotRows: BouncerCreditEventOutboxRow[] = [];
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
      const laneIndex = nextLane;
      const lane = lanes[laneIndex];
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
        if (first) {
          logWarning(
            'Bouncer credit-event outbox pass hit its budget',
            outboxLogFields(first, 'cron')
          );
        }
        return;
      }
      nextLane += 1;
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        const row = rows[rowIndex];
        if (!row) break;
        if (budgetExhausted()) {
          logWarning(
            'Bouncer credit-event outbox pass hit its budget',
            outboxLogFields(row, 'cron')
          );
          break;
        }
        // Only rows that start in the first wave may use the batch snapshot; any deferred row
        // rechecks its owner so a deletion that lands while earlier work is in flight still
        // suppresses the send.
        const ownerSnapshot = snapshotRowIds.has(row.id) ? ownerBlockedReasons : undefined;
        try {
          counts[await dispatchCreditEvent(row, 'cron', ownerSnapshot)] += 1;
        } catch (error) {
          stoppedPayers.add(key);
          logError('Bouncer credit-event dispatch failed; leaving row for retry', {
            ...outboxLogFields(row, 'cron'),
            error: error instanceof Error ? error.name : String(error),
          });
          break;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

function outboxLogFields(
  row: BouncerCreditEventOutboxRow,
  source: OutboxDispatchSource
): Record<string, unknown> {
  return {
    outbox_id: row.id,
    event_id: row.event_id,
    event_type: row.event_type,
    status: row.status,
    attempts: row.attempts,
    dispatch_source: source,
  };
}
