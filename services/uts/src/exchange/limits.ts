import { UTS_EXCHANGE_LIMITS } from '@kilocode/uts-contracts';
import { type Window, windowRetryAfter } from '../windows';

/**
 * Per-isolate exchange attempt budgets of 60 a minute on the `subject` bucket and 600 a minute on
 * the `caller` bucket, shared by the broker exchange and the other routes that pair a workload
 * with an action, grant, or runtime token (bot-token mint, session-ingest runtime, worktree
 * runtime, workflow-grant derive/revoke/verify/token). Key derivation differs by route: the
 * access-token exchange keys `subject` by the verified subject token's `sid` and `caller` by the
 * verified STS workload; the work-grant exchange keys `subject` by `${actor}:${grantId}` before
 * downstream ownership is checked so one workload cannot spend another's subject slot with a
 * guessed grant id, while other routes key by workload, workload + action, or workload + grant.
 * Every attempt that reaches its budget check counts, a refused one included, so retrying a
 * refused subject spends the budget too. Each budget is a fixed one-minute window held in
 * isolate memory, not shared across isolates: a caller spread over many UTS isolates can pass
 * either in total, and the identity store's pool and the feed stay the real bounds. A 429 counts
 * nothing and costs no SQL or signing.
 */

export type ExchangeLimit = keyof typeof UTS_EXCHANGE_LIMITS;

/** Per isolate: the open windows of each limit, by key. */
export type ExchangeWindows = Record<ExchangeLimit, Map<string, Window>>;

export function newExchangeWindows(): ExchangeWindows {
  return { subject: new Map(), caller: new Map() };
}

/**
 * Null when `key` may exchange now under `limit` (and counts the exchange); otherwise the whole
 * seconds until its window resets, 1 to 60, for `Retry-After`.
 */
export function exchangeRetryAfter(
  windows: ExchangeWindows,
  limit: ExchangeLimit,
  key: string,
  now: number
): number | null {
  const open = windows[limit];
  return windowRetryAfter(open, UTS_EXCHANGE_LIMITS[limit], key, now);
}
