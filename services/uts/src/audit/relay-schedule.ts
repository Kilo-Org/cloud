import { IdentityStoreError } from '../db/client';
import { AuditRowTooLargeError, WatermarkMovedError, type RelayRunResult } from './relay';

/** A run that sent every row it found runs again after this (design 8.1). */
export const RELAY_INTERVAL_MS = 5_000;
/** After a retryable failure: 5 s doubling per failed run, capped here. */
export const RELAY_MAX_BACKOFF_MS = 60_000;

/**
 * The delay after the first, second, third and later idle runs in a row. An idle run's only work
 * is one identity-store read, so a shard with nothing to send opens a connection every 5 seconds
 * for nothing; each idle run in a row waits longer, and a run that sends rows resets the count.
 * The longest delay is a third of the relay-lag alert's 60 seconds (`UNRELAYED_ALERT_SECONDS`): a
 * row committed just after an idle run is read and sent well before the alert's check, and a row
 * that becomes readable just after one leaves 40 seconds for the run that sends it. The count stops
 * at the longest delay, so an idle shard writes it only until it reaches the cap and then sends
 * nothing. A shard whose read reports a committed row behind the transaction horizon never takes
 * these delays: it keeps the base interval until the row can be sent.
 */
export const RELAY_IDLE_DELAYS_MS = [5_000, 10_000, 20_000] as const;

/**
 * What a run's failure means for the next run.
 * * `retryable`: the database, the connection or the queue failed; back off and try again.
 * * `superseded`: another runner moved the shard's watermark; nothing failed, so the next run
 *   comes at the usual interval and the failure count stays as it was.
 * * `permanent`: the database refused the statement or a row cannot be sent; retrying soon cannot
 *   help, so the next run waits the longest backoff, and the failure log line pages.
 */
export type RelayFailure =
  | { kind: 'retryable'; reason: string }
  | { kind: 'superseded' }
  | { kind: 'permanent'; reason: string };

export function classifyRelayFailure(error: unknown): RelayFailure {
  if (error instanceof WatermarkMovedError) return { kind: 'superseded' };
  if (error instanceof AuditRowTooLargeError) return { kind: 'permanent', reason: error.name };
  if (error instanceof IdentityStoreError) {
    const reason = error.message;
    return error.failure === 'retryable'
      ? { kind: 'retryable', reason }
      : { kind: 'permanent', reason };
  }
  // A queue send that threw: the queue may or may not hold the message, and a resend is deduped.
  return { kind: 'retryable', reason: error instanceof Error ? error.name : 'unknown' };
}

export type RelayRunOutcome =
  | { kind: 'ran'; result: RelayRunResult }
  | { kind: 'failed'; failure: RelayFailure };

/**
 * When the next run starts, and the counts of failed and of idle runs in a row after this one. The
 * idle count is stored with the failed count, so the backoff survives an eviction between alarms;
 * it stops at the last idle delay so a shard that stays idle stops writing it.
 */
export type NextRelayRun = { delayMs: number; failedRuns: number; idleRuns: number };

function idleDelayMs(idleRuns: number): number {
  const index = Math.min(Math.max(idleRuns, 1), RELAY_IDLE_DELAYS_MS.length) - 1;
  return RELAY_IDLE_DELAYS_MS[index] ?? RELAY_INTERVAL_MS;
}

export function nextRelayRun(
  outcome: RelayRunOutcome,
  failedBefore: number,
  idleBefore: number
): NextRelayRun {
  if (outcome.kind === 'ran') {
    const { result } = outcome;
    if (result.status === 'more') return { delayMs: 0, failedRuns: 0, idleRuns: 0 };
    // A committed row waits behind the oldest open transaction: never back off while one does.
    if (result.status === 'waiting_horizon') {
      return { delayMs: RELAY_INTERVAL_MS, failedRuns: 0, idleRuns: 0 };
    }
    if (result.sent > 0) return { delayMs: RELAY_INTERVAL_MS, failedRuns: 0, idleRuns: 0 };
    const idleRuns = Math.min(idleBefore + 1, RELAY_IDLE_DELAYS_MS.length);
    return { delayMs: idleDelayMs(idleRuns), failedRuns: 0, idleRuns };
  }
  switch (outcome.failure.kind) {
    case 'superseded':
      return { delayMs: RELAY_INTERVAL_MS, failedRuns: failedBefore, idleRuns: idleBefore };
    case 'permanent':
      return { delayMs: RELAY_MAX_BACKOFF_MS, failedRuns: failedBefore + 1, idleRuns: idleBefore };
    case 'retryable': {
      const failedRuns = failedBefore + 1;
      return {
        delayMs: Math.min(
          RELAY_INTERVAL_MS * 2 ** Math.min(failedRuns - 1, 16),
          RELAY_MAX_BACKOFF_MS
        ),
        failedRuns,
        idleRuns: idleBefore,
      };
    }
  }
}
