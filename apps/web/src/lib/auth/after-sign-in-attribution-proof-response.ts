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
 * A completed NextAuth sign-in that redirects to `/users/after-sign-in` carries a
 * short-lived proof bound to the signed-in user and that exact destination. The
 * attribution route only acts on a request with that proof, so a cross-site GET
 * navigation carrying an existing session cannot alter attribution.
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
