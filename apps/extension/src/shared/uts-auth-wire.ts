import {
  FirstPartyRefreshTokenSchema,
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_EXTENSION_CALLBACK_PATH,
  KILO_EXTENSION_CLIENT_ID,
  OAuthErrorSchema,
  TokenResponseSchema,
  UTS_AUTHORIZE_PATH,
  UTS_REVOKE_PATH,
  UTS_TOKEN_PATH,
  UtsAccessTokenClaimsSchema,
  decodeBase64Url,
  encodeBase64Url,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { UtsTarget } from './uts-target';
import { acceptsCallback } from './uts-target';

const encoder = new TextEncoder();
const nonce = () => encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (text: string) =>
  encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
const encodeJson = (data: unknown) => encodeBase64Url(encoder.encode(JSON.stringify(data)));
const publicJwkSchema = z.object({
  crv: z.literal('P-256'),
  kty: z.literal('EC'),
  // eslint-disable-next-line id-length -- RFC 7518 JWK member.
  x: z.base64url().length(43),
  // eslint-disable-next-line id-length -- RFC 7518 JWK member.
  y: z.base64url().length(43),
});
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
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function publicJwk(keys: DeviceKeys) {
  return publicJwkSchema.parse(await crypto.subtle.exportKey('jwk', keys.publicKey));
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

// eslint-disable-next-line max-params -- the target, browser identity, device key and abort signal are separate boundary inputs
export async function authorize(
  target: UtsTarget,
  identity: IdentityApi,
  keys: DeviceKeys,
  signal: AbortSignal
) {
  const redirect = identity.getRedirectURL(KILO_EXTENSION_CALLBACK_PATH);
  if (!acceptsCallback(target, redirect)) {
    throw new UtsAuthError('callback');
  }
  const state = nonce();
  const verifier = nonce();
  // RFC 7638: the schema emits these public members in lexicographic order.
  const jwk = await publicJwk(keys);
  const url = new URL(`${target.issuer}${UTS_AUTHORIZE_PATH}`);
  url.search = new URLSearchParams({
    client_id: KILO_EXTENSION_CLIENT_ID,
    code_challenge: await digest(verifier),
    code_challenge_method: 'S256',
    dpop_jkt: await digest(JSON.stringify(jwk)),
    redirect_uri: redirect,
    resource: target.resource,
    response_type: 'code',
    scope: KILO_API_PROFILE_READ_SCOPE,
    state,
  }).toString();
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

async function tokenProof(target: UtsTarget, keys: DeviceKeys): Promise<string> {
  const header = encodeJson({ alg: 'ES256', jwk: await publicJwk(keys), typ: 'dpop+jwt' });
  const claims = encodeJson({
    htm: 'POST',
    htu: `${target.issuer}${UTS_TOKEN_PATH}`,
    iat: Math.floor(Date.now() / 1000),
    jti: nonce(),
  });
  const payload = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { hash: 'SHA-256', name: 'ECDSA' },
    keys.privateKey,
    encoder.encode(payload)
  );
  return `${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
}

// eslint-disable-next-line max-params -- the target, path, form fields and optional proof header are separate boundary inputs
function post(
  target: UtsTarget,
  path: string,
  fields: Record<string, string>,
  headers?: HeadersInit
): Promise<Response> {
  return fetch(`${target.issuer}${path}`, {
    body: new URLSearchParams({ ...fields, client_id: KILO_EXTENSION_CLIENT_ID }),
    cache: 'no-store',
    credentials: 'omit',
    ...(headers === undefined ? {} : { headers }),
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
}

function accountOf(
  target: UtsTarget,
  accessToken: string
): AccountIdentity & { expiresAt: number } {
  // The token comes directly from the pinned issuer. The API receiver checks its signature.
  const [, encoded] = accessToken.split('.');
  if (encoded === undefined) {
    throw new UtsAuthError('issuer');
  }
  const payload: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(encoded)));
  const claims = UtsAccessTokenClaimsSchema.safeParse(payload);
  if (
    !claims.success ||
    claims.data.iss !== target.issuer ||
    claims.data.env !== target.environment ||
    claims.data.client_id !== KILO_EXTENSION_CLIENT_ID ||
    claims.data.aud !== KILO_API_AUDIENCE ||
    claims.data.scope !== KILO_API_PROFILE_READ_SCOPE ||
    claims.data.org !== undefined ||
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

export async function mintProfileToken(target: UtsTarget, keys: DeviceKeys, fields: GrantRequest) {
  const response = await post(
    target,
    UTS_TOKEN_PATH,
    { ...fields, resource: target.resource, scope: KILO_API_PROFILE_READ_SCOPE },
    { DPoP: await tokenProof(target, keys) }
  );
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const refusal = OAuthErrorSchema.safeParse(body);
    throw new UtsAuthError(
      fields.grant_type === 'refresh_token' &&
        refusal.success &&
        refusal.data.error === 'invalid_grant'
        ? 'expired'
        : 'issuer'
    );
  }
  const result = TokenResponseSchema.safeParse(body);
  if (!result.success) {
    throw new UtsAuthError('issuer');
  }
  const { access_token, issued_tokens, refresh_token } = result.data;
  const refreshToken =
    refresh_token === undefined
      ? undefined
      : FirstPartyRefreshTokenSchema.safeParse(refresh_token).data;
  if (refresh_token !== undefined && refreshToken === undefined) {
    throw new UtsAuthError('issuer');
  }
  try {
    if (
      issued_tokens.length !== 1 ||
      issued_tokens[0]?.audience !== KILO_API_AUDIENCE ||
      result.data.scope !== KILO_API_PROFILE_READ_SCOPE ||
      (fields.grant_type === 'authorization_code') !== (refreshToken !== undefined)
    ) {
      throw new UtsAuthError('issuer');
    }
    const { expiresAt, ...account } = accountOf(target, access_token);
    return { accessToken: access_token, account, expiresAt, refreshToken };
  } catch (error) {
    if (fields.grant_type === 'authorization_code' && refreshToken !== undefined) {
      await revokeGrant(target, refreshToken);
    }
    throw error;
  }
}

const profileSchema = z.object({ user: z.object({ email: z.email(), id: z.string() }) });

export async function readProfile(
  target: UtsTarget,
  token: string,
  account: AccountIdentity
): Promise<string> {
  const response = await fetch(`${target.resource}/api/profile`, {
    cache: 'no-store',
    credentials: 'omit',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new UtsAuthError('profile');
  }
  const body: unknown = await response.json();
  const result = profileSchema.safeParse(body);
  if (!result.success || result.data.user.id !== account.subject) {
    throw new UtsAuthError('profile');
  }
  return result.data.user.email;
}

export async function revokeGrant(target: UtsTarget, refreshToken: string): Promise<void> {
  const response = await post(target, UTS_REVOKE_PATH, {
    token: refreshToken,
    token_type_hint: 'refresh_token',
  });
  if (response.status !== 200) {
    throw new UtsAuthError('issuer');
  }
}
