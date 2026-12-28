/**
 * A marked browser-session check lets the server count why a page needed the
 * answer, without an account, a cookie or a request id. Only a known reason is
 * accepted; an unknown value is treated as an unmarked check.
 */
export const BROWSER_SESSION_CHECK_HEADER = 'x-kilo-browser-session-check';

/** The Cloud Agent chat asked after its stream ticket was refused with 401. */
export const STREAM_TICKET_REAUTH_CHECK = 'cloud_agent_stream_ticket_reauth';

export const BROWSER_SESSION_CHECK_REASONS = [STREAM_TICKET_REAUTH_CHECK] as const;

export type BrowserSessionCheckReason = (typeof BROWSER_SESSION_CHECK_REASONS)[number];

export function isBrowserSessionCheckReason(
  value: string | null
): value is BrowserSessionCheckReason {
  return value !== null && (BROWSER_SESSION_CHECK_REASONS as readonly string[]).includes(value);
}
