/* eslint-disable max-lines -- one wire module: authorize, mint, profile and revoke share its claim checks */
import {
  FirstPartyRefreshTokenSchema,
  KILO_EXTENSION_CALLBACK_PATH,
  KILO_EXTENSION_CLIENT_ID,
  OAuthErrorSchema,
  TokenResponseSchema,
  UTS_AUTHORIZE_PATH,
  UTS_REVOKE_PATH,
  UTS_TOKEN_PATH,
  UtsClientAccessTokenClaimsSchema,
  audienceOfScope,
  decodeBase64Url,
  encodeBase64Url,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { ExtensionUtsScope } from './uts-scopes';
import {
  EXTENSION_ORG_AGENT_SCOPES,
  EXTENSION_UTS_SCOPE_LIST,
  isExtensionUtsScope,
} from './uts-scopes';
import type { UtsTarget } from './uts-target';
import { acceptsCallback } from './uts-target';

const encoder = new TextEncoder();
const nonce = () => encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (text: string) =>
  encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
const encodeJson = (data: unknown) => encodeBase64Url(encoder.encode(JSON.stringify(data)));
const publicJwkSchema = z.discriminatedUnion('crv', [
  z.object({
    crv: z.literal('P-384'),
    kty: z.literal('EC'),
    // eslint-disable-next-line id-length -- RFC 7518 JWK member.
    x: z.base64url().length(64),
    // eslint-disable-next-line id-length -- RFC 7518 JWK member.
    y: z.base64url().length(64),
  }),
  z.object({
    crv: z.literal('P-256'),
    kty: z.literal('EC'),
    // eslint-disable-next-line id-length -- RFC 7518 JWK member.
    x: z.base64url().length(43),
    // eslint-disable-next-line id-length -- RFC 7518 JWK member.
    y: z.base64url().length(43),
  }),
]);
const callbackSchema = z.union([
  z.strictObject({ code: z.base64url().length(43), iss: z.string(), state: z.string() }),
  OAuthErrorSchema.extend({ iss: z.string(), state: z.string() }),
]);

export type UtsAuthFailure = 'denied' | 'browser' | 'callback' | 'expired' | 'issuer' | 'profile';

export class UtsAuthError extends Error {
  readonly reason: UtsAuthFailure;

  constructor(reason: UtsAuthFailure) {
    super(reason);
    this.reason = reason;
  }
}

export interface AccountIdentity {
  subject: string;
  grantId: string;
}
export type DeviceKeys = CryptoKeyPair;

/** One minted access token and the instant it expires. */
export interface AccessToken {
  readonly expiresAt: number;
  readonly token: string;
  readonly tokenType: 'Bearer' | 'DPoP';
}

type GrantRequest =
  | { grant_type: 'authorization_code'; code: string; code_verifier: string; redirect_uri: string }
  | { grant_type: 'refresh_token'; refresh_token: string };
interface IdentityApi {
  getRedirectURL: (path: string) => string;
  launchWebAuthFlow: (options: {
    interactive: boolean;
    url: string;
  }) => Promise<string | undefined>;
}

export function generateDeviceKey(): Promise<DeviceKeys> {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, [
    'sign',
    'verify',
  ]);
}

async function publicJwk(keys: DeviceKeys) {
  return publicJwkSchema.parse(await crypto.subtle.exportKey('jwk', keys.publicKey));
}

/**
 * The origins the requested scopes belong to. UTS refuses a request that names a resource no
 * requested scope belongs to, so this is derived from the scopes every time, never fixed.
 */
export function targetResources(
  target: UtsTarget,
  scopes: readonly ExtensionUtsScope[]
): readonly string[] {
  const origins = scopes.map(scope =>
    audienceOfScope(scope) === 'kilo-gateway' ? target.gatewayResource : target.resource
  );
  return [...new Set(origins)];
}

// eslint-disable-next-line max-params -- the target, callback, redirect prefix and state are separate boundary inputs
export function authorizationCode(
  target: UtsTarget,
  callback: string,
  redirect: string,
  state: string
): string {
  const url = URL.parse(callback);
  // Compare the raw prefix as well as the parsed URL. Browsers normalize a path before exposing it.
  if (url === null || !callback.startsWith(`${redirect}?`) || callback.includes('#')) {
    throw new UtsAuthError('callback');
  }
  const entries = [...url.searchParams];
  const result = callbackSchema.safeParse(Object.fromEntries(entries));
  if (
    new Set(entries.map(([key]) => key)).size !== entries.length ||
    !result.success ||
    result.data.state !== state ||
    result.data.iss !== target.issuer
  ) {
    throw new UtsAuthError('callback');
  }
  if ('error' in result.data) {
    throw new UtsAuthError(result.data.error === 'access_denied' ? 'denied' : 'issuer');
  }
  return result.data.code;
}

// eslint-disable-next-line max-params -- the target, browser identity, device key, organization, abort signal and login hint are separate boundary inputs
export async function authorize(
  target: UtsTarget,
  identity: IdentityApi,
  keys: DeviceKeys,
  signal: AbortSignal,
  organizationId?: string,
  loginHint?: string
) {
  const redirect = identity.getRedirectURL(KILO_EXTENSION_CALLBACK_PATH);
  if (!acceptsCallback(target, redirect)) {
    throw new UtsAuthError('callback');
  }
  const state = nonce();
  const verifier = nonce();
  const scopes: readonly ExtensionUtsScope[] =
    organizationId === undefined ? EXTENSION_UTS_SCOPE_LIST : EXTENSION_ORG_AGENT_SCOPES;
  // RFC 7638: the schema emits these public members in lexicographic order.
  const jwk = await publicJwk(keys);
  const url = new URL(`${target.issuer}${UTS_AUTHORIZE_PATH}`);
  url.search = new URLSearchParams({
    client_id: KILO_EXTENSION_CLIENT_ID,
    code_challenge: await digest(verifier),
    code_challenge_method: 'S256',
    dpop_jkt: await digest(JSON.stringify(jwk)),
    redirect_uri: redirect,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    ...(organizationId === undefined ? {} : { org: organizationId }),
  }).toString();
  for (const resource of targetResources(target, scopes)) {
    url.searchParams.append('resource', resource);
  }
  const hint = loginHint?.trim();
  if (hint !== undefined && hint !== '') {
    url.searchParams.set('login_hint', hint);
  }
  signal.throwIfAborted();
  const callback = await identity
    .launchWebAuthFlow({ interactive: true, url: url.href })
    .catch(() => {
      throw new UtsAuthError('browser');
    });
  if (callback === undefined) {
    throw new UtsAuthError('browser');
  }
  return {
    code: authorizationCode(target, callback, redirect, state),
    code_verifier: verifier,
    redirect_uri: redirect,
  };
}

interface ProofRequest {
  readonly accessToken?: string;
  readonly method: string;
  readonly serverNonce?: string;
  readonly url: string;
}

async function dpopProof(keys: DeviceKeys, request: ProofRequest): Promise<string> {
  const jwk = await publicJwk(keys);
  const alg = jwk.crv === 'P-384' ? 'ES384' : 'ES256';
  const hash = jwk.crv === 'P-384' ? 'SHA-384' : 'SHA-256';
  const url = new URL(request.url);
  const header = encodeJson({ alg, jwk, typ: 'dpop+jwt' });
  const claims = encodeJson({
    ...(request.accessToken === undefined ? {} : { ath: await digest(request.accessToken) }),
    htm: request.method,
    htu: `${url.origin}${url.pathname}`,
    iat: Math.floor(Date.now() / 1000),
    jti: nonce(),
    ...(request.serverNonce === undefined ? {} : { nonce: request.serverNonce }),
  });
  const payload = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { hash, name: 'ECDSA' },
    keys.privateKey,
    encoder.encode(payload)
  );
  return `${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

function post(
  target: UtsTarget,
  path: string,
  {
    fields,
    headers,
    scopes,
  }: { fields: Record<string, string>; headers?: HeadersInit; scopes: readonly ExtensionUtsScope[] }
): Promise<Response> {
  const body = new URLSearchParams({ ...fields, client_id: KILO_EXTENSION_CLIENT_ID });
  for (const resource of targetResources(target, scopes)) {
    body.append('resource', resource);
  }
  return fetch(`${target.issuer}${path}`, {
    body,
    cache: 'no-store',
    credentials: 'omit',
    ...(headers === undefined ? {} : { headers }),
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
}

function parseTokenClaims(encoded: string) {
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(encoded)));
    return UtsClientAccessTokenClaimsSchema.safeParse(payload);
  } catch {
    throw new UtsAuthError('issuer');
  }
}

// eslint-disable-next-line max-params -- the token, its scope and the organization it must name are separate inputs
function claimsOf(
  target: UtsTarget,
  accessToken: string,
  scope: ExtensionUtsScope,
  organizationId?: string
): AccountIdentity & { expiresAt: number } {
  // The token comes directly from the pinned issuer. The API receiver checks its signature.
  const [, encoded] = accessToken.split('.');
  if (encoded === undefined) {
    throw new UtsAuthError('issuer');
  }
  const claims = parseTokenClaims(encoded);
  if (
    !claims.success ||
    claims.data.iss !== target.issuer ||
    claims.data.env !== target.environment ||
    claims.data.client_id !== KILO_EXTENSION_CLIENT_ID ||
    claims.data.aud !== audienceOfScope(scope) ||
    claims.data.scope !== scope ||
    (organizationId === undefined
      ? claims.data.org !== undefined
      : claims.data.org !== organizationId) ||
    claims.data.act !== undefined ||
    claims.data.req !== undefined ||
    claims.data.bot_user !== undefined ||
    claims.data.sid === undefined ||
    claims.data.exp * 1000 <= Date.now()
  ) {
    throw new UtsAuthError('issuer');
  }
  return { expiresAt: claims.data.exp * 1000, grantId: claims.data.sid, subject: claims.data.sub };
}

/** RFC 9449 section 8: the latest `DPoP-Nonce` each issuer's token endpoint answered with. */
const serverNonces = new Map<string, string>();

/**
 * One `/token` POST whose proof carries the issuer's latest server nonce. A `use_dpop_nonce`
 * refusal that names a fresh nonce is sent once more with it, never again.
 */
async function postToken(
  target: UtsTarget,
  keys: DeviceKeys,
  request: { fields: Record<string, string>; scopes: readonly ExtensionUtsScope[] }
): Promise<{ body: unknown; response: Response }> {
  const send = async (serverNonce: string | undefined) => {
    const response = await post(target, UTS_TOKEN_PATH, {
      ...request,
      headers: {
        DPoP: await dpopProof(keys, {
          method: 'POST',
          url: `${target.issuer}${UTS_TOKEN_PATH}`,
          ...(serverNonce === undefined ? {} : { serverNonce }),
        }),
      },
    });
    const fresh = response.headers.get('DPoP-Nonce') ?? '';
    if (fresh !== '') {
      serverNonces.set(target.issuer, fresh);
    }
    const body: unknown = await response.json().catch(() => null);
    return { body, fresh, response };
  };
  const first = await send(serverNonces.get(target.issuer));
  if (
    first.response.status !== 400 ||
    first.fresh === '' ||
    OAuthErrorSchema.safeParse(first.body).data?.error !== 'use_dpop_nonce'
  ) {
    return first;
  }
  return send(first.fresh);
}

export interface MintedTokens {
  readonly account: AccountIdentity & { expiresAt: number };
  readonly refreshToken: string | undefined;
  readonly tokens: ReadonlyMap<ExtensionUtsScope, AccessToken>;
}

/**
 * One token request: the exchange returns the grant's refresh credential, a refresh narrows the
 * granted scopes to the one the caller needs. Response checks hold for both: exactly the asked
 * scopes, each on its own audience, and no foreign claim.
 */
export async function mintTokens(
  target: UtsTarget,
  keys: DeviceKeys,
  {
    fields,
    organizationId,
    scopes,
  }: {
    fields: GrantRequest;
    organizationId?: string;
    scopes: readonly ExtensionUtsScope[];
  }
): Promise<MintedTokens> {
  const { body, response } = await postToken(target, keys, {
    fields: { ...fields, scope: scopes.join(' ') },
    scopes,
  });
  if (!response.ok) {
    const refusal = OAuthErrorSchema.safeParse(body);
    /*
     * A refresh refused for its scopes names an older, narrower opt-in grant: it cannot reach the
     * product scopes this build needs, so it must be authorized again rather than failing in the
     * mounted panel with `invalid_scope`.
     */
    throw new UtsAuthError(
      fields.grant_type === 'refresh_token' &&
        refusal.success &&
        (refusal.data.error === 'invalid_grant' || refusal.data.error === 'invalid_scope')
        ? 'expired'
        : 'issuer'
    );
  }
  const result = TokenResponseSchema.safeParse(body);
  if (!result.success) {
    throw new UtsAuthError('issuer');
  }
  const { issued_tokens, refresh_token } = result.data;
  const refreshToken =
    refresh_token === undefined
      ? undefined
      : FirstPartyRefreshTokenSchema.safeParse(refresh_token).data;
  if (refresh_token !== undefined && refreshToken === undefined) {
    throw new UtsAuthError('issuer');
  }
  const tokens = new Map<ExtensionUtsScope, AccessToken>();
  let account: MintedTokens['account'] | undefined = undefined;
  try {
    if (
      issued_tokens.length !== scopes.length ||
      (fields.grant_type === 'authorization_code' && refreshToken === undefined)
    ) {
      throw new UtsAuthError('issuer');
    }
    for (const issued of issued_tokens) {
      if (!isExtensionUtsScope(issued.scope) || !scopes.includes(issued.scope)) {
        throw new UtsAuthError('issuer');
      }
      if (issued.audience !== audienceOfScope(issued.scope) || tokens.has(issued.scope)) {
        throw new UtsAuthError('issuer');
      }
      const claims = claimsOf(target, issued.access_token, issued.scope, organizationId);
      tokens.set(issued.scope, {
        expiresAt: claims.expiresAt,
        token: issued.access_token,
        tokenType: issued.token_type,
      });
      // The grant is the same on every token; the profile scope only adds the account's email read.
      account ??= claims;
    }
    if (account === undefined) {
      throw new UtsAuthError('issuer');
    }
    return { account, refreshToken, tokens };
  } catch (error) {
    if (fields.grant_type === 'authorization_code' && refreshToken !== undefined) {
      await revokeGrant(target, refreshToken);
    }
    throw error;
  }
}

const profileSchema = z.object({ user: z.object({ email: z.email(), id: z.string() }) });

/** RFC 9449 section 9: the latest resource-server `DPoP-Nonce` per origin. */
const resourceNonces = new Map<string, string>();

async function resourceAuthHeaders(
  keys: DeviceKeys | undefined,
  token: AccessToken,
  method: string,
  url: string,
  serverNonce?: string
): Promise<Record<string, string>> {
  if (token.tokenType === 'Bearer') {
    return { Authorization: `Bearer ${token.token}` };
  }
  if (keys === undefined) {
    throw new UtsAuthError('profile');
  }
  return {
    Authorization: `DPoP ${token.token}`,
    DPoP: await dpopProof(keys, {
      accessToken: token.token,
      method,
      url,
      ...(serverNonce === undefined ? {} : { serverNonce }),
    }),
  };
}

const authParamPattern = /^\s*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*=\s*([\s\S]*)$/u;

/** Splits a `WWW-Authenticate` header on commas outside quoted strings. */
function challengeItems(header: string): string[] {
  const items: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const character of header) {
    if (escaped) {
      escaped = false;
      current += character;
      continue;
    }
    if (quoted && character === '\\') {
      escaped = true;
      current += character;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      current += character;
      continue;
    }
    if (character === ',' && !quoted) {
      items.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  items.push(current);
  return items;
}

function unquoteAuthValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll(/\\(.)/gu, '$1');
  }
  return trimmed;
}

function isNonceError(name: string, value: string): boolean {
  return (
    name.toLowerCase() === 'error' && unquoteAuthValue(value).toLowerCase() === 'use_dpop_nonce'
  );
}

/** RFC 9449 section 9: a DPoP `use_dpop_nonce` challenge on a `WWW-Authenticate` header. */
function isDpopNonceChallenge(response: Response): boolean {
  const header = response.headers.get('WWW-Authenticate') ?? '';
  let scheme: string | undefined = undefined;
  for (const item of challengeItems(header)) {
    const trimmed = item.trim();
    if (trimmed === '') {
      continue;
    }
    const attr = authParamPattern.exec(trimmed);
    if (attr !== null && scheme !== undefined) {
      if (scheme.toLowerCase() === 'dpop' && isNonceError(attr[1] ?? '', attr[2] ?? '')) {
        return true;
      }
      continue;
    }
    const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
    if (match === null) {
      scheme = undefined;
      continue;
    }
    scheme = match[1] ?? '';
    const rest = (match[2] ?? '').trim();
    if (rest === '') {
      continue;
    }
    const restAttr = authParamPattern.exec(rest);
    if (
      scheme.toLowerCase() === 'dpop' &&
      restAttr !== null &&
      isNonceError(restAttr[1] ?? '', restAttr[2] ?? '')
    ) {
      return true;
    }
  }
  return false;
}

export async function readProfile(
  target: UtsTarget,
  token: AccessToken,
  keys: DeviceKeys | undefined,
  account: AccountIdentity
): Promise<string> {
  const url = `${target.apiBaseUrl}/api/profile`;
  const origin = new URL(url).origin;
  const send = async (serverNonce: string | undefined) => {
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      headers: await resourceAuthHeaders(keys, token, 'GET', url, serverNonce),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    const fresh = response.headers.get('DPoP-Nonce') ?? '';
    if (fresh !== '' && token.tokenType === 'DPoP') {
      resourceNonces.set(origin, fresh);
    }
    return { fresh, response };
  };
  let answer = await send(token.tokenType === 'DPoP' ? resourceNonces.get(origin) : undefined);
  if (
    token.tokenType === 'DPoP' &&
    answer.response.status === 401 &&
    answer.fresh !== '' &&
    isDpopNonceChallenge(answer.response)
  ) {
    answer = await send(answer.fresh);
  }
  if (!answer.response.ok) {
    throw new UtsAuthError('profile');
  }
  const body: unknown = await answer.response.json();
  const result = profileSchema.safeParse(body);
  if (!result.success || result.data.user.id !== account.subject) {
    throw new UtsAuthError('profile');
  }
  return result.data.user.email;
}

export async function revokeGrant(target: UtsTarget, refreshToken: string): Promise<void> {
  const response = await post(target, UTS_REVOKE_PATH, {
    fields: { token: refreshToken, token_type_hint: 'refresh_token' },
    scopes: EXTENSION_UTS_SCOPE_LIST,
  });
  if (response.status !== 200) {
    throw new UtsAuthError('issuer');
  }
}
