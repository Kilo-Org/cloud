import { UTS_EXCHANGE_LIMITS } from '@kilocode/uts-contracts';
import { type Window, windowRetryAfter } from '../windows';

/**
 * The broker exchange's limits in each UTS isolate (design 3, "Kilo MCP exchange"): attempt
 * budgets of 60 a minute per subject `sid` and 600 a minute per calling workload, both keyed by
 * verified values (the subject token's `sid`, the STS token's workload). Every attempt after its
 * key is verified counts, a refused one included, so retrying a refused subject spends the budget
 * too. Each is a fixed one-minute window held in isolate memory, not shared across isolates: a
 * caller spread over many UTS isolates can pass either in total, and the identity store's pool and
 * the feed stay the real bounds. A 429 counts nothing and costs no SQL or signing.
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


