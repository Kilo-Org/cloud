import 'server-only';

import { z } from 'zod';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import { mintGitForgeToken } from '../git-forge-grants';
import {
  GITHUB_USER_TOKEN_SCOPE,
  boundGitHubForgeGrant,
  githubUserTokenIssuer,
} from './forge-grant';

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

export type GitHubUserAccessTokenResult =
  | { status: 'connected'; credential: GitHubUserAccessTokenConnected }
  | { status: 'disconnected'; reason: 'not_connected' | 'revoked' }
  | { status: 'temporarily_unavailable' };

const CACHE_REFRESH_HEADROOM_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;

type CachedCredential = { credential: GitHubUserAccessTokenConnected; validUntil: number };

const cache = new Map<string, CachedCredential>();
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

function readCache(userId: string): GitHubUserAccessTokenConnected | undefined {
  const entry = cache.get(userId);
  if (!entry) return undefined;
  if (entry.validUntil <= Date.now()) {
    cache.delete(userId);
    return undefined;
  }
  return entry.credential;
}

/**
 * An expired entry is otherwise removed only when the same user fetches again,
 * so a user who never returns would keep a live token in memory indefinitely.
 */
function sweepExpiredCacheEntries(now: number): void {
  for (const [userId, entry] of cache) {
    if (entry.validUntil <= now) cache.delete(userId);
  }
}

function cacheForUser(userId: string, credential: GitHubUserAccessTokenConnected | null): void {
  if (credential === null) {
    cache.delete(userId);
    return;
  }
  sweepExpiredCacheEntries(Date.now());
  const validUntil =
    credential.credentialSource === 'provided_token'
      ? Math.min(Date.now() + 60_000, credential.expiresAtEpochMs ?? Infinity)
      : (credential.expiresAtEpochMs ?? 0) - CACHE_REFRESH_HEADROOM_MS;
  cache.set(userId, { credential, validUntil });
}

async function callTokenService(
  userId: string,
  body: GitHubUserAccessTokenOp,
  useUts = false
): Promise<GitHubUserAccessTokenResult> {
  if (!GIT_TOKEN_SERVICE_API_URL) {
    return { status: 'temporarily_unavailable' };
  }
  const path = '/internal/github-user-authorizations/token';
  const requestBody = JSON.stringify(body);
  // Under the `uts` selector the user assertion is a token minted from the user's `git-forge`
  // grant; every refusal on that arm is the answer, never a retry on the legacy credential.
  let utsBearer: string | undefined;
  if (useUts) {
    const grantId = await boundGitHubForgeGrant(userId).catch(() => undefined);
    if (grantId === undefined) return { status: 'temporarily_unavailable' };
    if (grantId === null) return { status: 'disconnected', reason: 'not_connected' };
    const mint = await mintGitForgeToken({
      grantId,
      scope: GITHUB_USER_TOKEN_SCOPE,
      userId,
      org: null,
      destination: GIT_TOKEN_SERVICE_API_URL,
    });
    if (mint.kind === 'refused') return { status: 'disconnected', reason: 'revoked' };
    if (mint.kind !== 'ok') return { status: 'temporarily_unavailable' };
    utsBearer = mint.token;
  }
  let response: Response;
  let sts: boolean;
  try {
    const { headers, redirect } = await gitTokenServiceAuth(
      path,
      userId,
      undefined,
      requestBody,
      utsBearer
    );
    sts = redirect === 'error';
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
  if (utsBearer !== undefined && (response.status === 401 || response.status === 403)) {
    // The service refused the grant: revoked, ended, or no longer bound to this connection.
    await response.body?.cancel().catch(() => undefined);
    return { status: 'disconnected', reason: 'revoked' };
  }
  if (!sts && (response.status === 400 || response.status === 401)) {
    // Preserve the legacy response mapping. STS errors do not describe GitHub connection state.
    return { status: 'disconnected', reason: 'not_connected' };
  }
  if (!response.ok) {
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
  if (githubUserTokenIssuer() === 'uts') {
    return enqueueForUser(kiloUserId, () => callTokenService(kiloUserId, op, true));
  }
  if (op.op === 'fetch') {
    const cached = readCache(kiloUserId);
    if (cached) {
      return { status: 'connected', credential: cached };
    }
    return enqueueForUser(kiloUserId, async () => {
      // Re-check cache after acquiring the queue slot in case a previous
      // operation populated it while we were waiting.
      const cachedAfterWait = readCache(kiloUserId);
      if (cachedAfterWait) {
        return { status: 'connected', credential: cachedAfterWait } as const;
      }
      const result = await callTokenService(kiloUserId, op);
      if (result.status === 'connected') {
        cacheForUser(kiloUserId, result.credential);
      }
      return result;
    });
  }

  if (op.op === 'rotate') {
    return enqueueForUser(kiloUserId, async () => {
      const result = await callTokenService(kiloUserId, op);
      if (result.status === 'connected') {
        cacheForUser(kiloUserId, result.credential);
      } else {
        // Rotate failed or returned disconnected/revoked: evict any prior
        // cached entry — the stale credential is no longer trustworthy.
        cacheForUser(kiloUserId, null);
      }
      return result;
    });
  }

  // reportRejected
  return enqueueForUser(kiloUserId, async () => {
    const result = await callTokenService(kiloUserId, op);
    // Always evict the matching generation so future fetches refresh.
    const cached = readCache(kiloUserId);
    if (
      cached &&
      cached.authorizationId === op.authorizationId &&
      cached.credentialVersion <= op.credentialVersion
    ) {
      cacheForUser(kiloUserId, null);
    }
    return result;
  });
}

/**
 * Drop the cached credential for a Kilo user so the next fetch re-consults the
 * token service. Call it whenever the authoritative authorization for that user
 * changes: disconnect, revocation, or a newly stored grant.
 *
 * The delete is synchronous so a fetch that starts after this call cannot be
 * served from the cache fast path, and so webhook callers never wait on another
 * in-flight token-service call for the same user. An operation that was already
 * enqueued for the user can still write the credential when it settles, so the
 * delete is also queued behind it.
 */
export function evictGitHubUserAccessTokenCache(kiloUserId: string): void {
  cache.delete(kiloUserId);
  void enqueueForUser(kiloUserId, async () => {
    cache.delete(kiloUserId);
  });
}

/**
 * Test-only helper: reset the in-process cache and per-user queue. NOT exported
 * via the module's public API surface — only consumed by jest tests in the
 * same package.
 *
 * Queued work is settled before the reset clears. An operation a test started —
 * a fetch that writes the cache, or a queued eviction — therefore cannot run
 * after the reset and reach the next test's state.
 */
export async function __resetGitHubUserAccessTokenClientForTests(): Promise<void> {
  while (queue.size > 0) {
    await Promise.allSettled([...queue.values()]);
  }
  cache.clear();
  queue.clear();
}

/** Test-only helper: the Kilo user ids that currently hold a cache entry. */
export function __cachedGitHubUserIdsForTests(): string[] {
  return [...cache.keys()];
}
