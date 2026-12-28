import { type Window, windowRetryAfter } from '../windows';

/**
 * The per-handle limit of the browser-session API (design 3): each isolate lets one session handle
 * make at most 60 calls a minute across `read`, `token`, `tickets`, `method-add`, `end`, `end-all`,
 * `devices/list` and `devices/revoke`, counted before the statement runs. `POST
 * /account/workflow-grants` and the OAuth service's web client deps share this per-isolate map,
 * so a handle's calls across those entry points count toward one budget.
 * The BFF calls UTS only when its cached
 * session record is missing or a token for the needed audience has under 2 minutes left
 * (design 5.3), so a handle that goes past 60 a minute is a loop or abuse; the answer is 429
 * `slow_down` with the seconds until the window ends. The count is plain data in the isolate: a
 * caller spread over many isolates gets more, which the client assertion's single-use `jti` and
 * the store bound.
 */
export const CALLS_PER_MINUTE_PER_HANDLE = 60;

export type HandleWindows = Map<string, Window>;

/** The one per-isolate map of browser-session handles to their call window. */
export const browserSessionWindows: HandleWindows = new Map();

/** Null when one more call fits the handle's window (and counts it), else the `Retry-After`. */
export function handleRetryAfter(
  windows: HandleWindows,
  handleKey: string,
  now: number
): number | null {
  return windowRetryAfter(windows, CALLS_PER_MINUTE_PER_HANDLE, handleKey, now);
}
