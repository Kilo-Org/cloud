import 'server-only';
import type { BrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import { BROWSER_SESSION_CHECK_HEADER, isBrowserSessionCheckReason } from './browser-session-check';

/** Stable, countable outcomes of a marked browser-session check. */
export type BrowserSessionCheckOutcome =
  | 'signed_in'
  | 'signed_out'
  | 'ended'
  | 'refused'
  | 'unavailable'
  | 'route_unavailable';

export function browserSessionCheckOutcome(
  state: Extract<BrowserSessionState, { status: 'signed_out' }>
): 'signed_out' | 'ended';
export function browserSessionCheckOutcome(state: BrowserSessionState): BrowserSessionCheckOutcome;
export function browserSessionCheckOutcome(state: BrowserSessionState): BrowserSessionCheckOutcome {
  return state.status === 'signed_out' && state.retirement !== undefined ? 'ended' : state.status;
}

/**
 * One structured line for a marked check (Axiom `vercel` dataset). An unmarked
 * check, or one whose client already disconnected, writes nothing.
 */
export function logBrowserSessionCheck(
  request: Request | undefined,
  outcome: BrowserSessionCheckOutcome
): void {
  const reason = request?.headers.get(BROWSER_SESSION_CHECK_HEADER) ?? null;
  if (!isBrowserSessionCheckReason(reason)) return;
  if (request?.signal.aborted === true) return;
  console.warn(JSON.stringify({ event: 'browser_session_check', reason, outcome }));
}
