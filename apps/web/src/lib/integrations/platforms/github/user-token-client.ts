import 'server-only';

import { z } from 'zod';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import {
  isUnenrolledGitForgeFallbackEnabled,
  logUnenrolledGitForgeFallback,
  mintGitForgeToken,
} from '../git-forge-grants';
import { GITHUB_USER_TOKEN_SCOPE, resolveGitHubForgeGrant } from './forge-grant';

export const GitHubUserAccessTokenOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('fetch') }).strict(),
  z
    .object({
      op: z.literal('rotate'),
      staleAuthorizationId: z.string().min(1),
      staleCredentialVersion: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      op: z.literal('reportRejected'),
      authorizationId: z.string().min(1),
      credentialVersion: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type GitHubUserAccessTokenOp = z.infer<typeof GitHubUserAccessTokenOpSchema>;

const GitHubUserAccessTokenConnectedSchema = z
  .object({
    connected: z.literal(true),
    token: z.string().min(1),
    expiresAtEpochMs: z.number().int().positive().nullable(),
    credentialSource: z.enum(['github_app', 'provided_token']).optional(),
    refreshSupported: z.boolean().optional(),
    githubLogin: z.string().min(1),
    authorizationId: z.string().min(1),
    credentialVersion: z.number().int().nonnegative(),
  })
  .strict()
  .refine(value => {
    if (value.credentialSource === undefined && value.refreshSupported === undefined) {
      return value.expiresAtEpochMs !== null;
    }
    return value.credentialSource === 'provided_token'
      ? value.refreshSupported === false
      : value.credentialSource === 'github_app' &&
          value.refreshSupported === true &&
          value.expiresAtEpochMs !== null;
  });

const GitHubUserAccessTokenDisconnectedSchema = z
  .object({
    connected: z.literal(false),
    reason: z.enum(['not_connected', 'revoked']),
  })
  .strict();

export const GitHubUserAccessTokenResponseSchema = z.union([
  GitHubUserAccessTokenConnectedSchema,
  GitHubUserAccessTokenDisconnectedSchema,
]);
export type GitHubUserAccessTokenResponse = z.infer<typeof GitHubUserAccessTokenResponseSchema>;

export type GitHubUserAccessTokenConnected = z.infer<typeof GitHubUserAccessTokenConnectedSchema>;

const GitHubTokenRefusalSchema = z.object({ error: z.string() }).loose();

export type GitHubUserAccessTokenResult =
  | { status: 'connected'; credential: GitHubUserAccessTokenConnected }
  | { status: 'disconnected'; reason: 'not_connected' | 'revoked' }
  | { status: 'temporarily_unavailable' };

const REQUEST_TIMEOUT_MS = 30_000;

const queue = new Map<string, Promise<unknown>>();

async function enqueueForUser<T>(userId: string, op: () => Promise<T>): Promise<T> {
  const previous = queue.get(userId);
  const next = (async () => {
    if (previous) {
      try {
        await previous;
      } catch {
        // A failed earlier op must not poison the queue.
      }
    }
    return op();
  })() as Promise<T>;
  const queueEntry = next.catch(() => undefined);
  queue.set(userId, queueEntry);
  try {
    return await next;
  } finally {
    if (queue.get(userId) === queueEntry) {
      queue.delete(userId);
    }
  }
}

async function callTokenService(
  userId: string,
  body: GitHubUserAccessTokenOp
): Promise<GitHubUserAccessTokenResult> {
  if (!GIT_TOKEN_SERVICE_API_URL) {
    return { status: 'temporarily_unavailable' };
  }
  const path = '/internal/github-user-authorizations/token';
  const requestBody = JSON.stringify(body);
  // The user assertion is a token minted from the user's `git-forge` grant; every refusal is the
  // answer, never a retry on a legacy credential. The one exception is a connection that never
  // enrolled: it keeps the Web STS caller token plus the Ed25519 web user assertion.
  const resolution = await resolveGitHubForgeGrant(userId).catch(() => undefined);
  if (resolution === undefined) return { status: 'temporarily_unavailable' };
  if (resolution.kind === 'not_connected')
    return { status: 'disconnected', reason: 'not_connected' };
  // A binding that names another environment is final: this deployment cannot mint it and must
  // never downgrade the connection to the legacy assertion.
  if (resolution.kind === 'refused') return { status: 'disconnected', reason: 'not_connected' };
  let utsBearer: string | undefined;
  let unenrolledFallback = false;
  if (resolution.kind === 'bound') {
    const mint = await mintGitForgeToken({
      grantId: resolution.grantId,
      scope: GITHUB_USER_TOKEN_SCOPE,
      userId,
      org: null,
      destination: GIT_TOKEN_SERVICE_API_URL,
    });
    if (mint.kind === 'refused') return { status: 'disconnected', reason: 'revoked' };
    if (mint.kind !== 'ok') return { status: 'temporarily_unavailable' };
    utsBearer = mint.token;
  } else {
    if (!isUnenrolledGitForgeFallbackEnabled()) {
      return { status: 'disconnected', reason: 'not_connected' };
    }
    logUnenrolledGitForgeFallback({
      platform: 'github',
      resourceId: resolution.authorizationId,
    });
    unenrolledFallback = true;
  }
  let response: Response;
  try {
    const { headers, redirect } = await gitTokenServiceAuth(
      path,
      userId,
      undefined,
      requestBody,
      utsBearer
    );
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...headers,
      },
      body: requestBody,
      ...(redirect === undefined ? {} : { redirect }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  if (response.status === 403) {
    // Only the receiver's grant-specific refusal means the connection lost its grant. Every other
    // 403 is a pre-dispatch STS/UTS refusal and must stay retryable.
    const refusal = await response
      .json()
      .then((body: unknown) => GitHubTokenRefusalSchema.safeParse(body).data?.error)
      .catch(() => undefined);
    return refusal === 'grant_not_bound'
      ? { status: 'disconnected', reason: 'revoked' }
      : { status: 'temporarily_unavailable' };
  }
  if (response.status === 401) {
    // A 401 is the admission gate refusing the caller credential, not the GitHub connection.
    await response.body?.cancel().catch(() => undefined);
    return { status: 'temporarily_unavailable' };
  }
  if (!response.ok) {
    return { status: 'temporarily_unavailable' };
  }
  // An older worker released the fallback before the fence existed: never accept that credential.
  if (unenrolledFallback && response.headers.get('x-kilo-unenrolled-fenced') !== '1') {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'temporarily_unavailable' };
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  const parsed = GitHubUserAccessTokenResponseSchema.safeParse(json);
  if (!parsed.success) {
    return { status: 'temporarily_unavailable' };
  }
  if (parsed.data.connected) {
    return { status: 'connected', credential: parsed.data };
  }
  return { status: 'disconnected', reason: parsed.data.reason };
}

export async function getGitHubUserAccessToken(
  kiloUserId: string,
  op: GitHubUserAccessTokenOp
): Promise<GitHubUserAccessTokenResult> {
  // Every operation reaches the token service: the grant, not a process cache, is the
  // authority, so a revocation in UTS takes effect on the next call.
  return enqueueForUser(kiloUserId, () => callTokenService(kiloUserId, op));
}

/**
 * Test-only helper: drain the per-user queue. NOT exported via the module's
 * public API surface — only consumed by jest tests in the same package.
 *
 * Queued work is settled before the reset returns, so an operation a test
 * started cannot run during the next test.
 */
export async function __resetGitHubUserAccessTokenClientForTests(): Promise<void> {
  while (queue.size > 0) {
    await Promise.allSettled([...queue.values()]);
  }
  queue.clear();
}
