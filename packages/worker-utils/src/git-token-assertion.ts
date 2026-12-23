import {
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
  STS_GIT_TOKEN_SERVICE_ROUTES,
  StsEnvironmentSchema,
} from '@kilocode/sts-contracts';
import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
} from './internal-service-token-audiences';

export const GIT_TOKEN_REQUEST_MAX_BYTES = 16_000;
const ISSUER = 'kilo-web';
const TYPE = 'kilo-git-user+jwt';
const LIFETIME_SECONDS = 60;
const KEY_ID = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const KEY_BYTES = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const publicKey = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  kid: KEY_ID,
  x: KEY_BYTES,
});
const privateKey = publicKey.extend({ d: KEY_BYTES });
const protectedHeader = z.strictObject({
  alg: z.literal('EdDSA'),
  typ: z.literal(TYPE),
  kid: KEY_ID,
});
const date = z.number().int().nonnegative();
const claims = z.strictObject({
  iss: z.literal(ISSUER),
  aud: z.literal(STS_GIT_TOKEN_SERVICE_AUDIENCE),
  sub: z.string().min(1).max(256),
  org: z.uuid().optional(),
  scope: z.string(),
  env: StsEnvironmentSchema,
  body_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  fallback: z.literal('unenrolled').optional(),
  enrollment: z.literal(true).optional(),
  iat: date,
  exp: date,
});

export const GIT_TOKEN_LEGACY_AUDIENCES = {
  '/internal/github-user-authorizations/disconnect': GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  '/internal/github-user-authorizations/token': GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
  '/internal/gitlab/credentials': GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  '/internal/bitbucket/repositories': BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  '/internal/bitbucket/workspace-access-token': BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  '/internal/bitbucket/code-review/pull-request': BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  '/internal/bitbucket/code-review/pull-request-summary':
    BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  '/internal/bitbucket/code-review/webhooks/ensure': BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  '/internal/bitbucket/code-review/webhooks/delete': BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
} as const satisfies Record<keyof typeof STS_GIT_TOKEN_SERVICE_ROUTES, string>;

export type GitTokenRoute = keyof typeof GIT_TOKEN_LEGACY_AUDIENCES;

/**
 * The rollout-safe fallback twin of a git token route. An older worker has no prefix handling, so
 * it answers the prefixed path with 404 before admission, any database read or any mutation.
 */
export const UNENROLLED_GIT_TOKEN_ROUTE_PREFIX = '/internal/unenrolled';

/** The routes the Web app may call on the prefixed runtime fallback path. */
export const UNENROLLED_GIT_TOKEN_ROUTES: Readonly<Partial<Record<GitTokenRoute, true>>> = {
  '/internal/gitlab/credentials': true,
  '/internal/github-user-authorizations/token': true,
  '/internal/bitbucket/workspace-access-token': true,
  '/internal/bitbucket/code-review/pull-request': true,
  '/internal/bitbucket/code-review/pull-request-summary': true,
  '/internal/bitbucket/code-review/webhooks/ensure': true,
  '/internal/bitbucket/code-review/webhooks/delete': true,
};

export function toUnenrolledGitTokenPath(route: GitTokenRoute): string {
  return `${UNENROLLED_GIT_TOKEN_ROUTE_PREFIX}/${route.slice('/internal/'.length)}`;
}
export type GitAssertionActor = { kiloUserId: string; organizationId?: string };
type Binding = {
  route: GitTokenRoute;
  environment: z.infer<typeof StsEnvironmentSchema>;
  /** Signed by a Web fallback call; canonical calls never set it. */
  fallback?: 'unenrolled';
  /** Signed by a Web enrollment call over the canonical route. */
  enrollment?: true;
  /** Required by the receiver for the route family it admitted. */
  expectedFallback?: 'unenrolled';
};
type SigningKey = { kid: string; key: CryptoKey };
type VerifyingKeys = ReadonlyMap<string, CryptoKey>;

export async function sha256GitRequestBody(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(hash).toString('hex');
}

export async function readGitAssertionSigningKey(value: string): Promise<SigningKey> {
  const { kid, ...jwk } = privateKey.parse(JSON.parse(value));
  const key = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']);
  return { kid, key };
}

export async function readGitAssertionVerifyingKeys(value: string): Promise<VerifyingKeys> {
  const { keys } = z
    .strictObject({ keys: z.array(publicKey).min(1).max(4) })
    .parse(JSON.parse(value));
  const result = new Map<string, CryptoKey>();
  for (const { kid, ...jwk } of keys) {
    if (result.has(kid)) throw new Error('Duplicate Git assertion key ID');
    result.set(kid, await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['verify']));
  }
  return result;
}

export async function signGitUserAssertion(
  key: SigningKey,
  actor: GitAssertionActor,
  binding: Binding,
  bytes: Uint8Array<ArrayBuffer>
): Promise<string> {
  if (bytes.byteLength > GIT_TOKEN_REQUEST_MAX_BYTES) throw new Error('Git request body too large');
  const now = Math.floor(Date.now() / 1000);
  const payload = claims.parse({
    iss: ISSUER,
    aud: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    sub: actor.kiloUserId,
    ...(actor.organizationId === undefined ? {} : { org: actor.organizationId }),
    env: binding.environment,
    scope: STS_GIT_TOKEN_SERVICE_ROUTES[binding.route].scope,
    body_sha256: await sha256GitRequestBody(bytes),
    ...(binding.fallback === undefined ? {} : { fallback: binding.fallback }),
    ...(binding.enrollment === undefined ? {} : { enrollment: binding.enrollment }),
    iat: now,
    exp: now + LIFETIME_SECONDS,
  });
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'EdDSA', typ: TYPE, kid: key.kid })
    .sign(key.key);
}

export async function verifyGitUserAssertion(
  token: string,
  keys: VerifyingKeys,
  binding: Binding
): Promise<{
  actor: GitAssertionActor;
  bodyDigest: string;
  expiresAt: number;
  enrollment?: true;
} | null> {
  if (token.length > 2048) throw new Error('Invalid Git assertion size');
  const { kid } = protectedHeader.parse(decodeProtectedHeader(token));
  const key = keys.get(kid);
  if (!key) throw new Error('Unknown Git assertion key');
  const { payload } = await jwtVerify(token, key, {
    algorithms: ['EdDSA'],
    issuer: ISSUER,
    audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    typ: TYPE,
  });
  const parsed = claims.parse(payload);
  if (
    parsed.env !== binding.environment ||
    parsed.scope !== STS_GIT_TOKEN_SERVICE_ROUTES[binding.route].scope ||
    parsed.iat > Math.floor(Date.now() / 1000) ||
    parsed.exp <= parsed.iat ||
    parsed.exp - parsed.iat > LIFETIME_SECONDS ||
    (parsed.fallback !== undefined && parsed.enrollment !== undefined) ||
    (parsed.enrollment !== undefined && binding.route !== '/internal/gitlab/credentials')
  )
    throw new Error('Invalid Git assertion binding');
  // The route family is part of the signed proof: a fallback assertion cannot be replayed on a
  // canonical route, and a canonical assertion cannot be replayed on a fallback route.
  if ((parsed.fallback ?? undefined) !== binding.expectedFallback) return null;
  return {
    actor: { kiloUserId: parsed.sub, organizationId: parsed.org },
    bodyDigest: parsed.body_sha256,
    expiresAt: parsed.exp,
    ...(parsed.enrollment === true ? { enrollment: true as const } : {}),
  };
}
