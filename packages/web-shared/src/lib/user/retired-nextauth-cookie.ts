import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

const REPORT_KEY = 'retired-nextauth-cookie';

/** The requests this process already counted, as their own request headers objects. */
let countedRequests = new WeakSet<object>();

let requestsSinceReport = 0;

/**
 * Counts a request whose NextAuth session cookie this deployment did not decode because it is
 * the retired browser credential, and reports the count at most once per report window in a
 * process. A request is counted once however many times it reads the session. Without this line
 * such a request leaves only the generic 401, so a sign-in ramp that retires browsers is visible
 * only in the sign-in traffic it causes.
 *
 * `requestKey` identifies exactly one request: pass its headers object, which Next returns
 * unchanged for every `headers()` call in that request. A line carries the number of counted
 * requests since the previous line and nothing else: no cookie, account or token value. Every
 * request is counted exactly once, except the requests after the last line a process emitted.
 */
export function reportRetiredNextAuthCookieIgnored(
  requestKey: object,
  now: number = Date.now()
): void {
  if (countedRequests.has(requestKey)) return;
  countedRequests.add(requestKey);
  requestsSinceReport += 1;
  if (!claimReportWindow(REPORT_KEY, now)) return;
  const count = requestsSinceReport;
  requestsSinceReport = 0;
  console.warn(JSON.stringify({ event: 'retired_nextauth_cookie_ignored', count }));
}

/** Tests start from a clean count and no counted requests; the report window resets separately. */
export function resetRetiredNextAuthCookieReportForTest(): void {
  countedRequests = new WeakSet<object>();
  requestsSinceReport = 0;
}
