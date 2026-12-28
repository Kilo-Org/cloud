import { UTS_EXCHANGE_LIMITS } from '@kilocode/uts-contracts';
import { type Window, windowRetryAfter } from '../windows';

/**
 * Per-isolate exchange attempt budgets of 60 a minute on the `subject` bucket and 600 a minute on
 * the `caller` bucket, defined by `UTS_EXCHANGE_LIMITS` and used by the broker exchange and the
 * other routes that pair a workload with an action, grant, or runtime token (bot-token mint,
 * session-ingest runtime, bot-runtime issue, worktree runtime, workspace-sidebar grants,
 * workflow-grant derive/revoke/verify/token). Each route or route group owns its own
 * `ExchangeWindows` maps, so spending a budget on one route does not consume another route's
 * budget, except that worktree runtime and workspace-sidebar grants share the workspace map and
 * separate their buckets by `workload:action`. Key derivation differs by route: the
 * access-token exchange keys `subject` by the verified subject token's `sid` and `caller` by the
 * verified STS workload; the work-grant exchange keys `subject` by `${actor}:${grantId}` before
 * downstream ownership is checked so one workload cannot spend another's subject slot with a
 * guessed grant id; bot-runtime issue keys `caller` by the verified workload and `subject` by the
 * verified launch token's `sid`; the bot-token mint and session-ingest runtime routes key only
 * `caller` by the verified workload; worktree runtime and workspace-sidebar grants key `caller`
 * by `${workload}:${action}`; and workflow-grant routes key `caller` by the verified workload
 * and, where they charge a subject bucket, `subject` by `${workload}:${grantId}`. Every attempt
 * that reaches its budget check counts, a refused one included, so retrying a refused subject
 * spends the budget too. Each budget is a fixed one-minute window held in isolate memory, not
 * shared across isolates: a caller spread over many UTS isolates can pass either in total, and
 * the identity store's pool and the feed stay the real bounds. A 429 counts nothing and costs no
 * SQL or signing.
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
