/**
 * The one trusted apps/web read that survives UTS-only authorization: whether the caller's Kilo
 * identity is a platform admin, re-checked live before an already-pending admin or debug request
 * executes. apps/web stays the user-identity provider; the worker holds no user session.
 *
 * Trust boundary: apps/web responses are trusted and never zod-validated.
 */

import { traceHeaders, type TraceContext } from '../trace';

export type KiloPairingDeps = {
  /** apps/web base URL — the user-identity provider. */
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  trace?: TraceContext;
};

/** The catalog query that answers whether the caller is a platform admin (s2). */
export const USER_ME_QUERY_PATH = 'user.getMe';

/**
 * Answer whether the paired Kilo identity is a platform admin by calling the
 * catalog `user.getMe` query with the approved Kilo bearer. This THROWS on any
 * upstream failure (transport error or non-ok status) instead of folding it into a false answer:
 * the caller has to tell 'not an admin' (a valid `false`) apart from 'could not check' (an error),
 * and both stay fail-closed. apps/web responses are trusted, so the envelope is read without zod
 * and only an explicit `true` counts as admin (missing/mistyped ⇒ false).
 */
export async function fetchUserIsAdmin(
  deps: Pick<KiloPairingDeps, 'webBaseUrl' | 'fetchImpl' | 'trace'>,
  kiloToken: string
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = new URL(`/api/trpc/${USER_ME_QUERY_PATH}`, deps.webBaseUrl);
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${kiloToken}`,
        ...traceHeaders(deps.trace),
      },
      // The admin status must come from apps/web itself; a redirect would leak the
      // live Kilo bearer or let another host answer for the identity.
      redirect: 'manual',
    });
  } catch {
    throw new Error('user.getMe upstream unreachable');
  }
  if (
    String(response.type) === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`user.getMe upstream redirected (${response.status})`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`user.getMe upstream returned ${response.status}`);
  }
  // apps/web responses are trusted: read the tRPC envelope without zod.
  const body: unknown = await response.json().catch(() => null);
  const data = (body as { result?: { data?: unknown } } | null)?.result?.data;
  return (data as { isAdmin?: unknown } | null)?.isAdmin === true;
}
