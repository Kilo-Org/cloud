import { Buffer } from 'node:buffer';
import type { z } from 'zod';
import { readBoundedJsonResult } from '../request-body';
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

/** The connection card an IdP-initiated confirmation form posts back. */
export type IdpConfirmationCard = {
  connectionId: string;
  organizationId: string;
  domains: string[];
  appOrganizationId: string;
};

const IDP_CONFIRMATION_PREFIX = 'v1.';
const BASE64URL_TEXT = /^[A-Za-z0-9_-]+$/;

function idpConfirmationDigest(sessionId: string, payload: string, request: Request) {
  return sha256(JSON.stringify([sessionId, payload, request.url]));
}

/**
 * The IdP-initiated confirmation card's binding: the card the page showed, the request URL and
 * the browser session the card was rendered for (`'anonymous'` without one). The token carries
 * the card so a POST can verify the form and hand the confirmed card to the start without a
 * mapping read; the start then re-reads the live authority and refuses a card that no longer
 * matches it. A browser that signed into another issuer account in another tab fails this check.
 */
export async function idpConfirmationBinding(
  view: {
    connectionId: string;
    organizationId: string;
    domains: readonly string[];
    appOrganizationId: string;
    sessionId: string;
  },
  request: Request
): Promise<string> {
  const payload = base64url(
    Buffer.from(
      JSON.stringify([
        view.connectionId,
        view.organizationId,
        view.domains,
        view.appOrganizationId,
      ]),
      'utf8'
    )
  );
  const digest = base64url(await idpConfirmationDigest(view.sessionId, payload, request));
  return `${IDP_CONFIRMATION_PREFIX}${payload}.${digest}`;
}

function idpConfirmationCardOf(text: string): IdpConfirmationCard | null {
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value) || value.length !== 4) return null;
    const items: unknown[] = value;
    const [connectionId, organizationId, domains, appOrganizationId] = items;
    if (
      typeof connectionId !== 'string' ||
      connectionId === '' ||
      typeof organizationId !== 'string' ||
      organizationId === '' ||
      typeof appOrganizationId !== 'string' ||
      appOrganizationId === '' ||
      !Array.isArray(domains) ||
      domains.length === 0
    )
      return null;
    const cardDomains: string[] = [];
    for (const domain of domains) {
      if (typeof domain !== 'string' || domain === '') return null;
      cardDomains.push(domain);
    }
    return { connectionId, organizationId, domains: cardDomains, appOrganizationId };
  } catch {
    return null;
  }
}

/** The card a posted IdP confirmation token carries, or null when the token is not this form's. */
export async function readIdpConfirmation(
  value: string,
  sessionId: string,
  request: Request
): Promise<IdpConfirmationCard | null> {
  if (!value.startsWith(IDP_CONFIRMATION_PREFIX)) return null;
  const parts = value.slice(IDP_CONFIRMATION_PREFIX.length).split('.');
  if (parts.length !== 2) return null;
  const [payload, digest] = parts;
  if (!BASE64URL_TEXT.test(payload) || !BASE64URL_TEXT.test(digest)) return null;
  const expected = base64url(await idpConfirmationDigest(sessionId, payload, request));
  if (digest !== expected) return null;
  return idpConfirmationCardOf(Buffer.from(payload, 'base64url').toString('utf8'));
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
  const body = await readBoundedJsonResult(request, maxBytes, { requireJsonContentType: true });
  if (body.status === 'wrong_type') return jsonResponse({ error: 'invalid_request' }, 415);
  if (body.status === 'too_large') return jsonResponse({ error: 'invalid_request' }, 413);
  if (body.status !== 'ok') return jsonResponse({ error: 'invalid_request' }, 400);
  const parsed = schema.safeParse(body.value);
  return parsed.success ? parsed.data : jsonResponse({ error: 'invalid_request' }, 400);
}
