import {
  audienceOfScope,
  KILO_MOBILE_CLIENT_ID,
  OAuthErrorSchema,
  resourceOfAudience,
  type TicketResponse,
  TicketResponseSchema,
  type TokenResponse,
  TokenResponseSchema,
  UTS_GRANT_TYPES,
  UTS_REFRESH_TOKEN_PREFIX,
  UTS_REVOKE_PATH,
  UTS_TICKETS_PATH,
  UTS_TOKEN_PATH,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';

const endpointDeadlineMs = 15_000;
export const refreshGrantSchema = z
  .string()
  .regex(new RegExp(`^${UTS_REFRESH_TOKEN_PREFIX}[A-Za-z0-9_-]{65}$`));

/**
 * POSTs `params` to the issuer with a DPoP proof for the URL. `signal` (the caller's) aborts the
 * request as the endpoint deadline does; an aborted request throws the abort, never a refusal.
 */
async function postToIssuer(
  key: string,
  path: string,
  params: URLSearchParams,
  signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted();
  const { issuer } = mobileUtsConfig();
  const url = issuer + path;
  params.set('client_id', KILO_MOBILE_CLIENT_ID);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, endpointDeadlineMs);
  const onAbort = () => {
    controller.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    // Only the native UTS transport loads the device crypto implementation.
    const { dpopProof } = await import('./uts-dpop');
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: dpopProof(key, url) },
      body: params.toString(),
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    const body: unknown = await response.json();
    signal?.throwIfAborted();
    if (!response.ok) {
      const refusal = OAuthErrorSchema.safeParse(body);
      const code = refusal.success ? refusal.data.error : 'server_error';
      if (
        (code === 'invalid_grant' || code === 'attestation_required') &&
        response.status !== 400
      ) {
        throw new MobileUtsError('server_error');
      }
      throw new MobileUtsError(code);
    }
    return body;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function requestUtsTokens(
  key: string,
  params: URLSearchParams
): Promise<TokenResponse> {
  return TokenResponseSchema.parse(await postToIssuer(key, UTS_TOKEN_PATH, params));
}

/**
 * A one-use ticket minted from the grant at `POST /tickets` (DPoP-bound like a refresh). An abort
 * of `signal` throws the abort.
 */
export async function requestUtsTicket(
  key: string,
  params: URLSearchParams,
  signal?: AbortSignal
): Promise<TicketResponse> {
  return TicketResponseSchema.parse(await postToIssuer(key, UTS_TICKETS_PATH, params, signal));
}

export async function revokeMobileGrant(refreshToken: string): Promise<void> {
  const { issuer } = mobileUtsConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, endpointDeadlineMs);
  try {
    const response = await fetch(issuer + UTS_REVOKE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: KILO_MOBILE_CLIENT_ID,
        token: refreshToken,
        token_type_hint: UTS_GRANT_TYPES.refreshToken,
      }).toString(),
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new MobileUtsError('revoke_failed');
    }
  } finally {
    clearTimeout(timer);
  }
}

export function tokenSelection(scopes: readonly string[]): URLSearchParams {
  const params = new URLSearchParams({ scope: scopes.join(' ') });
  for (const audience of new Set(scopes.map(scope => audienceOfScope(scope)))) {
    params.append('resource', resourceOfAudience(audience));
  }
  return params;
}

type Token = { value: string; expiresAt: number };
export function readScopedTokens(response: TokenResponse, expectedScopes: readonly string[]) {
  const { issuer, environment } = mobileUtsConfig();
  const received = new Map<string, Token>();
  const now = Date.now();
  let subject: { userId: string; grantId: string } | undefined = undefined;
  for (const token of response.issued_tokens) {
    // This is a consistency check on the exact issuer's TLS response, not JWT verification.
    // Every resource verifies the signature itself. The app never authorizes from these claims.
    const segments = token.access_token.split('.');
    const middle = segments[1];
    if (segments.length !== 3 || !middle) {
      throw new MobileUtsError('invalid_response');
    }
    const base64 = middle.replaceAll('-', '+').replaceAll('_', '/');
    const body: unknown = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
    const claims = UtsAccessTokenClaimsSchema.parse(body);
    const expiresAt = Math.min(claims.exp * 1000, now + token.expires_in * 1000);
    if (
      claims.iss !== issuer ||
      claims.env !== environment ||
      claims.client_id !== KILO_MOBILE_CLIENT_ID ||
      claims.aud !== token.audience ||
      claims.scope !== token.scope ||
      !claims.sid ||
      claims.org !== undefined ||
      claims.act !== undefined ||
      claims.bot_user ||
      claims.req !== undefined ||
      (subject && (subject.userId !== claims.sub || subject.grantId !== claims.sid)) ||
      !expectedScopes.includes(token.scope) ||
      received.has(token.scope) ||
      expiresAt <= now
    ) {
      throw new MobileUtsError('invalid_response');
    }
    subject ??= { userId: claims.sub, grantId: claims.sid };
    received.set(token.scope, { value: token.access_token, expiresAt });
  }
  if (!subject || received.size !== expectedScopes.length) {
    throw new MobileUtsError('invalid_response');
  }
  return { subject, tokens: received };
}
