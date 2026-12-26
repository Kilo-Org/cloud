/**
 * Cron drainer for the durable Bouncer credit-event outbox. The shared pipeline lives in
 * `@kilocode/web-shared/lib/bouncer/outbox-dispatch`; this module supplies credit-event operations,
 * parsing, transport, logging, and payer-lane concurrency (sequential oldest-first per payer).
 */
import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  bouncerAccountId,
  deliverCreditEventWireBody,
} from '@kilocode/web-shared/lib/bouncer/client';
import { parseBouncerCreditEventBody } from '@kilocode/web-shared/lib/bouncer/credit-event-schema';
import {
  DURABLE_OUTBOX_DEFAULT_BUDGET_MS,
  dispatchDurableOutboxPass,
  dispatchDurableOutboxRow,
  type DurableOutboxConfig,
  type DurableOutboxSummary,
} from '@kilocode/web-shared/lib/bouncer/outbox-dispatch';
import {
  BOUNCER_ADMISSION_WAIT,
  BOUNCER_CREDIT_EVENT_OUTBOX_WAIT,
  primeBouncerAuth,
} from '@kilocode/web-shared/lib/bouncer/sts-auth';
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
import { type BouncerCreditEventOutboxRow } from '@kilocode/db/schema';

const logInfo = sentryLogger('bouncer-credit-event-outbox', 'info');
const logWarning = sentryLogger('bouncer-credit-event-outbox', 'warning');
const logError = sentryLogger('bouncer-credit-event-outbox', 'error');

/** Total rows one pass may claim; also bounds the reclaim and purge batches. */
const DEFAULT_CLAIM_LIMIT = 100;
/** Default number of distinct payer lanes delivered concurrently in one pass. */
const DEFAULT_CONCURRENCY = 5;

export type BouncerCreditEventOutboxDispatchSummary = DurableOutboxSummary;

/** Normalizes optional concurrency so a non-finite value can never yield zero workers. */
function normalizeConcurrency(value = DEFAULT_CONCURRENCY): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : DEFAULT_CONCURRENCY;
}

const creditOutboxConfig: DurableOutboxConfig<
  BouncerCreditEventOutboxRow,
  Record<string, unknown>
> = {
  operations: {
    reclaimStale: reclaimStaleBouncerCreditEvents,
    claimDue: claimDueBouncerCreditEvents,
    markDelivered: markBouncerCreditEventDelivered,
    markFailed: markBouncerCreditEventFailed,
    markRetry: markBouncerCreditEventRetry,
    deleteClaimed: deleteBouncerCreditEvent,
    purgeExpired: purgeExpiredBouncerCreditEvents,
  },
  parsePayload: parseBouncerCreditEventBody,
  deliver: (body, source) =>
    source === 'immediate'
      ? deliverCreditEventWireBody(body, undefined, BOUNCER_ADMISSION_WAIT)
      : deliverCreditEventWireBody(body, undefined, BOUNCER_CREDIT_EVENT_OUTBOX_WAIT),
  eventName: 'credit-event',
  logFields: outboxLogFields,
  logInfo,
  logWarning,
  logError,
  logRetryFailure: (row, source, error) => {
    logError('Bouncer credit-event delivery failed', { ...outboxLogFields(row, source), error });
  },
  laneKey: payerKey,
  orderRows: sortOldestFirst,
};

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
    return (await dispatchDurableOutboxRow(row, 'immediate', creditOutboxConfig)) === 'delivered';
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
  const budgetMs = params?.budgetMs ?? DURABLE_OUTBOX_DEFAULT_BUDGET_MS;
  const concurrency = normalizeConcurrency(params?.concurrency);
  primeBouncerAuth('bouncer:usage.write');
  return dispatchDurableOutboxPass(creditOutboxConfig, { limit, budgetMs, concurrency });
}

/** Payer lane key: an organization payer when the payload carries a non-empty `orgId`, else user. */
function payerKey(row: BouncerCreditEventOutboxRow): string {
  const orgId = (row.payload as { orgId?: unknown } | null | undefined)?.orgId;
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

function outboxLogFields(
  row: BouncerCreditEventOutboxRow,
  source: 'immediate' | 'cron'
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
