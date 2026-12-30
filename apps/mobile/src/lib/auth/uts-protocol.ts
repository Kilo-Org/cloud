import { normalizeOrganizationId } from '@kilocode/app-shared/organizations';
import {
  audienceOfScope,
  FirstPartyRefreshTokenSchema,
  HomeWidgetGrantResponseSchema,
  KILO_API_AUDIENCE,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  OAuthErrorSchema,
  resourceOfAudience,
  type TicketResponse,
  TicketResponseSchema,
  type TokenResponse,
  TokenResponseSchema,
  UTS_ATTESTATION_REFUSAL_HEADER,
  UTS_GRANT_TYPES,
  UTS_REFRESH_TOKEN_PREFIX,
  UTS_REFRESH_TOKEN_TYPE_URN,
  UTS_REVOKE_PATH,
  UTS_TICKETS_PATH,
  UTS_TOKEN_PATH,
  UtsClientAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';
import { type LoadedDpopModule } from './uts-dpop';

const endpointDeadlineMs = 15_000;
export const refreshGrantSchema = FirstPartyRefreshTokenSchema;

let loadedDpopModule: LoadedDpopModule | undefined = undefined;

/** Clears memoized DPoP public key derivations without eagerly loading the crypto module. */
export const clearDpopKeyCache = (): void => loadedDpopModule?.clearDpopKeyCache();

export const nativeWidgetKeySchema = z
  .string()
  .regex(
    /^native:(development|production):[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  );

/**
 * RFC 9449 section 8: the latest `DPoP-Nonce` each issuer answered with. The issuer keeps one
 * nonce for its first-party endpoints, so a token and a ticket request share it.
 */
const serverNonces = new Map<string, string>();

/** The first-party endpoints the app proves a grant at, each with its own DPoP `htu`. */
type UtsGrantEndpoint = typeof UTS_TOKEN_PATH | typeof UTS_TICKETS_PATH;

/** A DPoP proof for `POST` at the endpoint, from the grant's key (device-bound or in-app). */
async function grantProof(
  key: string,
  endpoint: UtsGrantEndpoint,
  serverNonce: string | undefined
): Promise<string> {
  const { issuer, environment } = mobileUtsConfig();
  // Bootstrap and restore can load the protocol without the platform's device crypto.
  if (nativeWidgetKeySchema.safeParse(key).success) {
    const { appUtsTicketProof, appUtsTokenProof } = await import('./uts-widget-key');
    return endpoint === UTS_TOKEN_PATH
      ? appUtsTokenProof(key, environment, serverNonce)
      : appUtsTicketProof(key, environment, serverNonce);
  }
  const dpop = (loadedDpopModule ??= await import('./uts-dpop'));
  return dpop.dpopProof(key, issuer + endpoint, serverNonce);
}

/** One DPoP-proven form request to a first-party endpoint, with the grant's key. */
type UtsGrantRequest = { endpoint: UtsGrantEndpoint; key: string; params: URLSearchParams };

function parseResponse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new MobileUtsError('invalid_response');
  }
  return parsed.data;
}

async function requestUtsGrant<T>(
  { endpoint, key, params }: UtsGrantRequest,
  schema: z.ZodType<T>
): Promise<T> {
  const { issuer } = mobileUtsConfig();
  const url = issuer + endpoint;
  params.set('client_id', KILO_MOBILE_CLIENT_ID);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, endpointDeadlineMs);
  try {
    const send = async (serverNonce: string | undefined) => {
      const proof = await grantProof(key, endpoint, serverNonce);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: proof },
        body: params.toString(),
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
      const fresh = response.headers.get('DPoP-Nonce') ?? '';
      if (fresh !== '') {
        serverNonces.set(issuer, fresh);
      }
      const text = await response.text();
      let body: unknown = undefined;
      try {
        body = JSON.parse(text);
      } catch {
        throw new MobileUtsError(response.ok ? 'invalid_response' : 'server_error');
      }
      return { body, fresh, response };
    };
    const first = await send(serverNonces.get(issuer));
    // A `use_dpop_nonce` refusal is answered once, with a fresh proof naming the nonce it gave.
    const { body, response } =
      first.response.status === 400 &&
      first.fresh !== '' &&
      OAuthErrorSchema.safeParse(first.body).data?.error === 'use_dpop_nonce'
        ? await send(first.fresh)
        : first;
    if (!response.ok) {
      const refusal = OAuthErrorSchema.safeParse(body);
      const code = refusal.success ? refusal.data.error : 'server_error';
      if (
        (code === 'invalid_grant' || code === 'attestation_required') &&
        response.status !== 400
      ) {
        throw new MobileUtsError('server_error');
      }
      const refused =
        code === 'invalid_grant' && response.headers.get(UTS_ATTESTATION_REFUSAL_HEADER) === '1';
      throw new MobileUtsError(refused ? 'device_attestation_refused' : code);
    }
    return parseResponse(schema, body);
  } finally {
    clearTimeout(timer);
  }
}

export function requestUtsTokens(key: string, params: URLSearchParams): Promise<TokenResponse> {
  return requestUtsGrant({ endpoint: UTS_TOKEN_PATH, key, params }, TokenResponseSchema);
}

/** A one-time ticket from the grant at `POST /tickets` (design 5.3), proven like a refresh. */
export function requestUtsTicket(key: string, params: URLSearchParams): Promise<TicketResponse> {
  return requestUtsGrant({ endpoint: UTS_TICKETS_PATH, key, params }, TicketResponseSchema);
}

export type MobileWidgetGrant = {
  refreshToken: string;
  token: string;
  grantId: string;
  userId: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
  refreshLimited: boolean;
};

export async function exchangeHomeWidgetGrant(input: {
  key: string;
  parentRefresh: string;
  parentGrantId: string;
  userId: string;
  organizationId: string | null;
}): Promise<MobileWidgetGrant> {
  const form = tokenSelection([KILO_API_HOME_WIDGET_SCOPE]);
  form.set('grant_type', UTS_GRANT_TYPES.tokenExchange);
  form.set('subject_token', input.parentRefresh);
  form.set('subject_token_type', UTS_REFRESH_TOKEN_TYPE_URN);
  if (input.organizationId !== null) {
    form.set('org', input.organizationId);
  }
  const response = await requestUtsGrant(
    { endpoint: UTS_TOKEN_PATH, key: input.key, params: form },
    HomeWidgetGrantResponseSchema
  );
  const refreshToken = parseResponse(FirstPartyRefreshTokenSchema, response.refresh_token);
  const claims = accessTokenClaims(response.access_token);
  let idBytes = '';
  try {
    idBytes = atob(
      `${refreshToken
        .slice(UTS_REFRESH_TOKEN_PREFIX.length, UTS_REFRESH_TOKEN_PREFIX.length + 22)
        .replaceAll('-', '+')
        .replaceAll('_', '/')}==`
    );
  } catch {
    throw new MobileUtsError('invalid_response');
  }
  const refreshId = Array.from(idBytes, byte =>
    byte.codePointAt(0)?.toString(16).padStart(2, '0')
  ).join('');
  const { issuer, environment } = mobileUtsConfig();
  const now = Date.now();
  const accessExpiresAt = Math.min(claims.exp * 1000, now + response.expires_in * 1000);
  const grantExp = claims.grant_exp;
  const grantRev = claims.grant_rev;
  if (
    claims.iss !== issuer ||
    claims.env !== environment ||
    claims.client_id !== KILO_MOBILE_CLIENT_ID ||
    claims.sub !== input.userId ||
    !claims.sid ||
    claims.sid === input.parentGrantId ||
    refreshToken === input.parentRefresh ||
    claims.sid.replaceAll('-', '') !== refreshId ||
    (claims.org ?? null) !== input.organizationId ||
    claims.aud !== KILO_API_AUDIENCE ||
    response.issued_tokens[0].audience !== KILO_API_AUDIENCE ||
    claims.scope !== KILO_API_HOME_WIDGET_SCOPE ||
    claims.act !== undefined ||
    claims.bot_user ||
    claims.req !== undefined ||
    grantExp === undefined ||
    grantRev === undefined ||
    grantExp * 1000 <= now ||
    accessExpiresAt <= now
  ) {
    throw new MobileUtsError('invalid_response');
  }
  // The signed grant deadline, not the response's receipt time, bounds the local grant.
  const grantExpiresAt = grantExp * 1000;
  return {
    refreshToken,
    token: response.access_token,
    grantId: claims.sid,
    userId: input.userId,
    accessExpiresAt,
    refreshExpiresAt: grantExpiresAt,
    refreshLimited: grantExpiresAt - now < 7 * 86_400_000,
  };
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
function accessTokenClaims(token: string) {
  // Consistency check on the issuer's exact TLS response. Each resource verifies the signature.
  const segments = token.split('.');
  const middle = segments[1];
  if (segments.length !== 3 || !middle) {
    throw new MobileUtsError('invalid_response');
  }
  const base64 = middle.replaceAll('-', '+').replaceAll('_', '/');
  let body: unknown = undefined;
  try {
    body = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
  } catch {
    throw new MobileUtsError('invalid_response');
  }
  return parseResponse(UtsClientAccessTokenClaimsSchema, body);
}

export function readScopedTokens(
  response: TokenResponse,
  expectedScopes: readonly string[],
  expectedOrgId: string | null = null
) {
  const { issuer, environment } = mobileUtsConfig();
  const expectedOrg = expectedOrgId === null ? null : normalizeOrganizationId(expectedOrgId);
  const received = new Map<string, Token>();
  const now = Date.now();
  let subject: { userId: string; grantId: string } | undefined = undefined;
  for (const token of response.issued_tokens) {
    const claims = accessTokenClaims(token.access_token);
    const claimOrg = claims.org === undefined ? null : normalizeOrganizationId(claims.org);
    const expiresAt = Math.min(claims.exp * 1000, now + token.expires_in * 1000);
    if (
      claims.iss !== issuer ||
      claims.env !== environment ||
      claims.client_id !== KILO_MOBILE_CLIENT_ID ||
      claims.aud !== token.audience ||
      claims.scope !== token.scope ||
      !claims.sid ||
      // Personal refreshes carry no organization; silent org refreshes must match the requested org.
      claimOrg !== expectedOrg ||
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
