import 'server-only';

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import {
  UTS_OPENAI_WEB_CONNECT_STATE_PREFIX,
  utsOpenAiWebConnectRedirectUri,
} from '@kilocode/uts-contracts';
import {
  OPENAI_DISCOVERY_URL,
  OPENAI_ISSUER,
  OPENAI_REDIRECT_URI,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_SHARING_SCOPE,
  openAiConnectIntentSchema,
} from '@kilocode/web-shared/lib/auth/openai/config';
import { OPENAI_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  cookieValues,
  utsBrowserSessionServingEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  parseOpenAiProfile,
  type OpenAiTokenGrant,
  type OpenAiVerifiedProfile,
  type ParsedOpenAiProfile,
} from './chatgpt-connection';
import { isOpenAiChatGptByokReturnPath } from './connect';

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const STATE_COOKIE_MAX_AGE_SECONDS = 15 * 60;
const BASE_CONNECT_COOKIE_NAME = 'kilo-openai-connect';
const SCOPED_CONNECT_COOKIE_HASH_LENGTH = 16;
const CONNECT_STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const PROVIDER_ERROR_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS = STATE_COOKIE_MAX_AGE_SECONDS;

const discoverySchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  jwks_uri: z.string().url(),
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  id_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive().optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
});

const ALLOWED_OPENAI_CONNECT_REDIRECT_URIS: ReadonlySet<string> = new Set([
  OPENAI_REDIRECT_URI,
  utsOpenAiWebConnectRedirectUri('production'),
]);

export function resolveOpenAiConnectRedirectTarget(): {
  redirectUri: string;
  statePrefix: string;
} {
  if (utsBrowserSessionServingEnvironment() === 'production') {
    return {
      redirectUri: utsOpenAiWebConnectRedirectUri('production'),
      statePrefix: UTS_OPENAI_WEB_CONNECT_STATE_PREFIX,
    };
  }
  return { redirectUri: OPENAI_REDIRECT_URI, statePrefix: '' };
}

export const standaloneOpenAiConnectFactsSchema = z.strictObject({
  standaloneConnect: z.literal(true),
  codeVerifier: z.string().min(43).max(128),
  nonce: z.string().min(16).max(128),
  redirectUri: z
    .string()
    .refine(
      value => ALLOWED_OPENAI_CONNECT_REDIRECT_URIS.has(value),
      'Invalid OpenAI connect redirect URI'
    )
    .optional(),
  returnPath: z.string().refine(isOpenAiChatGptByokReturnPath, 'Invalid ChatGPT BYOK return path'),
  openAiLink: openAiConnectIntentSchema,
});

export type StandaloneOpenAiConnectFacts = z.infer<typeof standaloneOpenAiConnectFactsSchema>;

export class OpenAiConnectOAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'OpenAiConnectOAuthError';
    this.code = code;
  }
}

type DiscoveryMetadata = z.infer<typeof discoverySchema>;

let cachedDiscovery: { url: string; expiresAt: number; metadata: DiscoveryMetadata } | undefined;
const remoteKeySets = new Map<string, JWTVerifyGetKey>();

function assertSafeEndpointUrl(raw: string, expectedOrigin: string): string {
  const url = new URL(raw);
  const expected = new URL(expectedOrigin);
  const expectedIsLocal = expected.hostname === 'localhost' || expected.hostname === '127.0.0.1';
  if (!expectedIsLocal && url.protocol !== 'https:') {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI endpoint must use HTTPS');
  }
  if (url.origin !== expected.origin) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI endpoint origin mismatch');
  }
  return url.toString();
}

async function readBoundedText(response: Response): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI response exceeded byte limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function readTokenEndpointErrorCode(response: Response): Promise<string> {
  let text: string;
  try {
    text = await readBoundedText(response);
  } catch {
    return 'OAuthCallback';
  }
  try {
    const json: unknown = JSON.parse(text);
    if (typeof json !== 'object' || json === null) return 'OAuthCallback';
    const code = (json as { error?: unknown }).error;
    return typeof code === 'string' && PROVIDER_ERROR_CODE_PATTERN.test(code)
      ? code
      : 'OAuthCallback';
  } catch {
    return 'OAuthCallback';
  }
}

export async function resolveOpenAiOidcMetadata(): Promise<DiscoveryMetadata> {
  const now = Date.now();
  if (
    cachedDiscovery !== undefined &&
    cachedDiscovery.url === OPENAI_DISCOVERY_URL &&
    cachedDiscovery.expiresAt > now
  ) {
    return cachedDiscovery.metadata;
  }

  let response: Response;
  try {
    response = await fetch(OPENAI_DISCOVERY_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'Could not reach OpenAI discovery endpoint');
  }
  if (!response.ok) {
    throw new OpenAiConnectOAuthError(
      'OAuthCallback',
      `OpenAI discovery returned status ${response.status}`
    );
  }
  const text = await readBoundedText(response);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI discovery returned invalid JSON');
  }
  const parsed = discoverySchema.safeParse(json);
  if (!parsed.success || parsed.data.issuer !== OPENAI_ISSUER) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI discovery metadata is invalid');
  }
  const metadata: DiscoveryMetadata = {
    issuer: parsed.data.issuer,
    authorization_endpoint: assertSafeEndpointUrl(
      parsed.data.authorization_endpoint,
      OPENAI_ISSUER
    ),
    token_endpoint: assertSafeEndpointUrl(parsed.data.token_endpoint, OPENAI_ISSUER),
    jwks_uri: assertSafeEndpointUrl(parsed.data.jwks_uri, OPENAI_ISSUER),
  };
  cachedDiscovery = { url: OPENAI_DISCOVERY_URL, expiresAt: now + DISCOVERY_TTL_MS, metadata };
  return metadata;
}

export function resetOpenAiOidcDiscoveryCacheForTest(): void {
  cachedDiscovery = undefined;
  remoteKeySets.clear();
}

export function openAiConnectCookieName(secure: boolean, state?: string | null): string {
  const baseName = secure ? `__Host-${BASE_CONNECT_COOKIE_NAME}` : BASE_CONNECT_COOKIE_NAME;
  if (state === undefined || state === null || state === '') return baseName;
  const stateHash = createHash('sha256')
    .update(state)
    .digest('base64url')
    .slice(0, SCOPED_CONNECT_COOKIE_HASH_LENGTH);
  return `${baseName}-${stateHash}`;
}

export function openAiConnectCorrelationKey(state: string): string {
  return `openai-connect:${state}`;
}

export type StandaloneOpenAiConnectCookieMatch = {
  state: string;
  cookieName: string;
};

function readSingleCookieState(cookieHeader: string | null, cookieName: string): string | null {
  const values = cookieValues(cookieHeader, cookieName);
  if (values.length !== 1) return null;
  const value = values[0];
  return CONNECT_STATE_PATTERN.test(value) ? value : null;
}

export function findStandaloneOpenAiConnectCookie(
  cookieHeader: string | null,
  secure: boolean,
  queryState: string | null
): StandaloneOpenAiConnectCookieMatch | null {
  if (queryState === null || queryState === '') return null;
  const scopedName = openAiConnectCookieName(secure, queryState);
  if (cookieValues(cookieHeader, scopedName).length > 0) {
    const state = readSingleCookieState(cookieHeader, scopedName);
    if (state === null || !constantTimeStringEqual(state, queryState)) return null;
    return { state, cookieName: scopedName };
  }
  const legacyName = openAiConnectCookieName(secure);
  const legacyState = readSingleCookieState(cookieHeader, legacyName);
  if (legacyState === null || !constantTimeStringEqual(legacyState, queryState)) return null;
  return { state: legacyState, cookieName: legacyName };
}

export function readStandaloneOpenAiConnectCookie(
  cookieHeader: string | null,
  secure: boolean,
  queryState?: string | null
): string | null {
  if (queryState !== undefined) {
    return findStandaloneOpenAiConnectCookie(cookieHeader, secure, queryState)?.state ?? null;
  }
  return readSingleCookieState(cookieHeader, openAiConnectCookieName(secure));
}

export function isMatchingStandaloneOpenAiConnectCallback(
  cookieHeader: string | null,
  queryState: string | null,
  secure: boolean
): boolean {
  return findStandaloneOpenAiConnectCookie(cookieHeader, secure, queryState) !== null;
}

export function setStandaloneOpenAiConnectCookie(state: string, secure: boolean): string {
  const parts = [
    `${openAiConnectCookieName(secure, state)}=${state}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${STATE_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearStandaloneOpenAiConnectCookie(secure: boolean, cookieName?: string): string {
  const parts = [
    `${cookieName ?? openAiConnectCookieName(secure)}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export type OpenAiConnectAuthorization = {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
};

export async function buildOpenAiConnectAuthorization(): Promise<OpenAiConnectAuthorization> {
  if (!OPENAI_CLIENT_ID) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OPENAI_CLIENT_ID is not configured');
  }
  const metadata = await resolveOpenAiOidcMetadata();
  const { redirectUri, statePrefix } = resolveOpenAiConnectRedirectTarget();
  const state = `${statePrefix}${randomBytes(32).toString('base64url')}`;
  const nonce = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

  const url = new URL(metadata.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', OPENAI_CLIENT_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', OPENAI_TOKEN_SHARING_SCOPE);
  url.searchParams.set('resource', OPENAI_RESOURCE);
  url.searchParams.set('force_reconsent', 'true');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');

  return { url: url.toString(), state, nonce, codeVerifier, redirectUri };
}

function getRemoteJwks(jwksUri: string): JWTVerifyGetKey {
  let jwks = remoteKeySets.get(jwksUri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUri));
    remoteKeySets.set(jwksUri, jwks);
  }
  return jwks;
}

export type OpenAiConnectExchangeResult = {
  grant: OpenAiTokenGrant;
  profile: ParsedOpenAiProfile;
  rawClaims: OpenAiVerifiedProfile;
};

export async function exchangeOpenAiConnectCode(params: {
  code: string;
  codeVerifier: string;
  expectedNonce: string;
  redirectUri?: string;
}): Promise<OpenAiConnectExchangeResult> {
  if (!OPENAI_CLIENT_ID) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OPENAI_CLIENT_ID is not configured');
  }
  const redirectUri = params.redirectUri ?? OPENAI_REDIRECT_URI;
  if (!ALLOWED_OPENAI_CONNECT_REDIRECT_URIS.has(redirectUri)) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI connect redirect URI is invalid');
  }
  const clientSecret = await readServerSecret('OPENAI_CLIENT_SECRET');
  if (!clientSecret) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OPENAI_CLIENT_SECRET is not configured');
  }
  const metadata = await resolveOpenAiOidcMetadata();

  const basic = Buffer.from(
    `${encodeURIComponent(OPENAI_CLIENT_ID)}:${encodeURIComponent(clientSecret)}`
  ).toString('base64');

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: redirectUri,
    code_verifier: params.codeVerifier,
    resource: OPENAI_RESOURCE,
  });

  let response: Response;
  try {
    response = await fetch(metadata.token_endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'Could not reach OpenAI token endpoint');
  }
  if (!response.ok) {
    const errorCode = await readTokenEndpointErrorCode(response);
    throw new OpenAiConnectOAuthError(
      errorCode,
      `OpenAI token exchange failed with status ${response.status}`
    );
  }
  const text = await readBoundedText(response);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI token response is not JSON');
  }
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI token response is missing fields');
  }

  const jwks = getRemoteJwks(metadata.jwks_uri);
  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(parsed.data.id_token, jwks, {
      issuer: OPENAI_ISSUER,
      audience: OPENAI_CLIENT_ID,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'iat', 'exp'],
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI ID token verification failed');
  }

  const tokenNonce = typeof payload.nonce === 'string' ? payload.nonce : null;
  if (tokenNonce === null || !constantTimeStringEqual(tokenNonce, params.expectedNonce)) {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI ID token nonce mismatch');
  }

  let profile: ParsedOpenAiProfile;
  try {
    profile = parseOpenAiProfile(payload);
  } catch {
    throw new OpenAiConnectOAuthError('OAuthCallback', 'OpenAI ID token claims are invalid');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const grant: OpenAiTokenGrant = {
    access_token: parsed.data.access_token,
    ...(parsed.data.refresh_token ? { refresh_token: parsed.data.refresh_token } : {}),
    expires_at:
      parsed.data.expires_in !== undefined
        ? nowSeconds + parsed.data.expires_in
        : nowSeconds + 3600,
    ...(parsed.data.scope ? { scope: parsed.data.scope } : {}),
    ...(parsed.data.token_type ? { token_type: parsed.data.token_type } : {}),
    providerAccountId: profile.id,
  };

  return { grant, profile, rawClaims: payload as OpenAiVerifiedProfile };
}
