import 'server-only';
import type { NextRequest } from 'next/server';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { nextAuthSessionCookieWrite } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  claimedAfterSignInAttributionProofUser,
  createAfterSignInAttributionProofCookie,
  runWithAfterSignInAttributionProofScope,
} from '@/lib/auth/after-sign-in-attribution-proof';

export function issuesNextAuthSession(response: Response): boolean {
  return (
    response.status < 400 &&
    response.headers.getSetCookie().some(value => nextAuthSessionCookieWrite(value) === 'issue')
  );
}

async function responseDestination(
  request: NextRequest,
  response: Response
): Promise<string | null> {
  const location = response.headers.get('location');
  if (location !== null) {
    try {
      return new URL(location, request.nextUrl.origin).toString();
    } catch {
      return null;
    }
  }
  const contentType = response.headers.get('content-type');
  if (response.status >= 400 || !contentType?.includes('application/json')) {
    return null;
  }
  try {
    const body = (await response.clone().json()) as unknown;
    if (body === null || typeof body !== 'object' || !('url' in body)) return null;
    const url = (body as { url?: unknown }).url;
    if (typeof url !== 'string') return null;
    return new URL(url, request.nextUrl.origin).toString();
  } catch {
    return null;
  }
}

/**
 * Attaches a short-lived after-sign-in attribution proof cookie to `response`
 * when all of the following preconditions hold:
 * - A non-null user ID was claimed via `claimAfterSignInAttributionProofUser`
 *   (and returned by `claimedAfterSignInAttributionProofUser()`) inside the
 *   current `runWithAfterSignInAttributionProofScope` scope.
 * - `issuesNextAuthSession(response)` is true: the response status is `< 400`
 *   and its `Set-Cookie` headers write a NextAuth session cookie chunk.
 * - The destination can be resolved from the `Location` header, or from a
 *   JSON body `url` field on a `< 400` JSON response, and
 *   `canonicalAfterSignInAttributionTarget` accepts it as
 *   `/users/after-sign-in`.
 *
 * If any precondition fails, or signing the proof cookie fails, the original
 * response is returned unchanged; otherwise a copy of the response is returned
 * with the proof cookie appended to `Set-Cookie`.
 *
 * Current callers: within this module, `withAfterSignInAttributionProof` is
 * the only caller of `attachAfterSignInAttributionProof`.
 * `apps/web/src/app/api/auth/uts/callback/route.ts` calls
 * `createAfterSignInAttributionProofCookie` directly, and no production code
 * calls `claimAfterSignInAttributionProofUser`. The only remaining caller of
 * `withAfterSignInAttributionProof` is
 * `apps/web/src/app/auth/openai/callback/route.ts`, which wraps
 * `handleStandaloneOpenAiConnectCallback`; responses pass through unchanged
 * there. On `/users/after-sign-in`, the proof verified by
 * `verifyAfterSignInAttributionProofForRequest` gates Impact
 * affiliate/referral attribution side effects and the
 * `IMPACT_APP_TRACKED_CLICK_ID_COOKIE` marker cookie.
 */
export async function attachAfterSignInAttributionProof(
  request: NextRequest,
  response: Response
): Promise<Response> {
  try {
    const userId = claimedAfterSignInAttributionProofUser();
    if (userId === null || !issuesNextAuthSession(response)) return response;
    const destination = await responseDestination(request, response);
    if (destination === null) return response;
    const secure = NEXTAUTH_URL.startsWith('https://') || request.nextUrl.protocol === 'https:';
    const proofCookie = await createAfterSignInAttributionProofCookie({
      userId,
      destination,
      secure,
    });
    if (proofCookie === null) return response;
    const headers = new Headers(response.headers);
    headers.append('set-cookie', proofCookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return response;
  }
}

export function withAfterSignInAttributionProof(
  request: NextRequest,
  handler: () => Promise<Response>
): Promise<Response> {
  return runWithAfterSignInAttributionProofScope(async () =>
    attachAfterSignInAttributionProof(request, await handler())
  );
}
