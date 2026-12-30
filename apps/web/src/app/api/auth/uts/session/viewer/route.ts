import { handleBrowserSessionCheck } from '../response';

/**
 * The browser's verified status beside its sanitized client user, resolved from one browser
 * session read. The session status keeps its own status-only contract; this route serves page
 * identity without a second serial account request. It writes no cookie of either family and
 * keeps the same status answers, `Retry-After`, and optional DBSC registration header as
 * `GET /api/auth/uts/session`.
 */
export async function GET(request?: Request): Promise<Response> {
  return handleBrowserSessionCheck(request, true);
}
