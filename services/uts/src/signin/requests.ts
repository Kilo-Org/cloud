import type { z } from 'zod';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import { base64url, sha256 } from '../token/credentials';

/**
 * The JSON calls of the sign-in pages. Each is a `fetch` from a page on the issuer origin, so it
 * must carry that exact `Origin` (and, where the browser sends it, `Sec-Fetch-Site:
 * same-origin`) and a JSON body. A form post or a request from another site, including another
 * host of the same registrable domain, which `SameSite=Lax` would let carry the cookie, is
 * refused before any statement runs.
 */

/**
 * True for a POST from a page on this origin: the browser's `Origin` is this origin and, where
 * sent, `Sec-Fetch-Site` is `same-origin`. A page on another site cannot forge either.
 */
export function isSameOriginPost(request: Request): boolean {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  return (
    request.method === 'POST' &&
    request.headers.get('Origin') === new URL(request.url).origin &&
    (fetchSite === null || fetchSite === 'same-origin')
  );
}

export async function authorizationFormBinding(
  sessionId: string,
  request: Request
): Promise<string> {
  return base64url(await sha256(JSON.stringify([sessionId, request.url])));
}

/**
 * The IdP-initiated confirmation card's binding: the named connection, the request URL, the
 * browser session the card was rendered for (`'anonymous'` without one), and the organization and
 * verified domains the card showed. A POST verifies it against the same state it reads now, so a
 * browser that signed into another issuer account in another tab, and a connection whose
 * organization or domains changed, both fail the check instead of starting an unshown flow.
 */
export async function idpConfirmationBinding(
  view: {
    connectionId: string;
    sessionId: string;
    organizationId: string;
    domains: readonly string[];
  },
  request: Request
): Promise<string> {
  return base64url(
    await sha256(
      JSON.stringify([
        view.connectionId,
        view.sessionId,
        view.organizationId,
        view.domains,
        request.url,
      ])
    )
  );
}

/** The JSON body of a sign-in page call, or the error response; see `isSameOriginPost`. */
export async function readSameOriginJson<Schema extends z.ZodType>(
  request: Request,
  schema: Schema,
  maxBytes: number
): Promise<z.output<Schema> | Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (!isSameOriginPost(request)) {
    return jsonResponse({ error: 'forbidden_origin' }, 403);
  }
  const contentType = request.headers.get('Content-Type') ?? '';
  if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return jsonResponse({ error: 'invalid_request' }, 415);
  }
  if (Number(request.headers.get('Content-Length') ?? '0') > maxBytes) {
    return jsonResponse({ error: 'invalid_request' }, 413);
  }
  const text = await readBoundedText(request.body, maxBytes, request.signal);
  if (text === null) return jsonResponse({ error: 'invalid_request' }, 413);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : jsonResponse({ error: 'invalid_request' }, 400);
}
