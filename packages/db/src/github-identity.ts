import { and, eq, like, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from './client';
import { kilocode_users, oauth_refresh_exchange_leases, user_github_app_tokens } from './schema';
import { isGoneOrDeletingBlockedReason } from './user-soft-delete-reasons';

export const GitHubIdentityPreconditionSchema = z
  .object({
    authorizationId: z.string().uuid().nullable(),
    credentialVersion: z.number().int().positive().nullable(),
  })
  .strict()
  .refine(value => (value.authorizationId === null) === (value.credentialVersion === null));

export type GitHubIdentityPrecondition = z.infer<typeof GitHubIdentityPreconditionSchema>;
export type GitHubIdentityTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
export type GitHubIdentityReader = Pick<GitHubIdentityTransaction, 'select'>;

const identityWritesLockKey = (userId: string) => `github-identity:${userId}`;
const githubGrantLockKey = (githubUserId: string) =>
  `github-user-authorization:standard:${githubUserId}`;

/** Attempt ids with this prefix reserve a credential row across a GitHub disconnect. */
export const GITHUB_DISCONNECT_RESERVATION_PREFIX = 'github-disconnect:';

export const GITHUB_OAUTH_BASE_URL = 'https://github.com';
export const GITHUB_API_BASE_URL = 'https://api.github.com';

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') {
    end -= 1;
  }
  return url.slice(0, end);
}

export function buildGitHubOAuthAccessTokenUrl(baseUrl: string = GITHUB_OAUTH_BASE_URL): string {
  return `${stripTrailingSlashes(baseUrl)}/login/oauth/access_token`;
}

/**
 * Resolves the GitHub REST API base URL from an optional configured override.
 * Unset, empty, whitespace-only, and slash-only overrides fall back to the
 * public API, and surrounding whitespace and trailing slashes are stripped so
 * callers can append paths directly.
 */
export function resolveGitHubApiBaseUrl(configured?: string): string {
  const trimmed = configured?.trim();
  return (trimmed && stripTrailingSlashes(trimmed)) || GITHUB_API_BASE_URL;
}

export function buildGitHubAppGrantRevocationUrl(
  clientId: string,
  apiBaseUrl: string = GITHUB_API_BASE_URL
): string {
  return `${resolveGitHubApiBaseUrl(apiBaseUrl)}/applications/${encodeURIComponent(clientId)}/grant`;
}

/**
 * The minimal access-token response used when only a user access token is needed.
 * GitHub App user-token endpoints omit the rotating-token fields for apps without
 * expiring user tokens enabled.
 */
export const GitHubOAuthAccessTokenResponseSchema = z.object({
  access_token: z.string().min(1),
});

export type GitHubOAuthAccessTokenResponse = z.infer<typeof GitHubOAuthAccessTokenResponseSchema>;

/**
 * The GitHub App user-token response contract shared by web and worker flows.
 */
export const GitHubUserTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1),
  refresh_token_expires_in: z.number().positive(),
});

export type GitHubUserTokenResponse = z.infer<typeof GitHubUserTokenResponseSchema>;

/**
 * The authenticated GitHub user shared by every identity connection flow.
 * Unknown provider fields are ignored; the numeric provider id is normalized
 * to the string stored in user_github_app_tokens.github_user_id.
 */
export const GitHubAuthenticatedUserSchema = z.object({
  id: z
    .number()
    .int()
    .positive()
    .safe()
    .transform(id => id.toString()),
  login: z.string().min(1).max(100),
});

export class GitHubIdentityConflictError extends Error {
  constructor() {
    super('github_identity_conflict');
  }
}

/** A provided token with a known expiry in the past cannot authenticate. */
export function isExpiredProvidedToken(
  credentialSource: 'github_app' | 'provided_token' | null,
  expiresAt: string | null
): boolean {
  return (
    credentialSource === 'provided_token' &&
    expiresAt !== null &&
    new Date(expiresAt).getTime() <= Date.now()
  );
}

/**
 * Serializes identity writers and account cleanup for one Kilo user.
 *
 * Writers hold this lock across GitHub requests, so it is an advisory lock and
 * never a row lock on kilocode_users. Take it before any row lock on the user.
 */
export async function lockGitHubIdentityWrites(tx: GitHubIdentityTransaction, userId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${identityWritesLockKey(userId)}))`);
}

export async function tryLockGitHubIdentityWrites(
  tx: GitHubIdentityTransaction,
  userId: string
): Promise<boolean> {
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtext(${identityWritesLockKey(userId)})) AS locked`
  );
  return result.rows[0]?.locked === true;
}

export async function assertGitHubIdentityPrecondition(
  reader: GitHubIdentityReader,
  userId: string,
  expected: GitHubIdentityPrecondition
) {
  const [row] = await reader
    .select({
      blockedReason: kilocode_users.blocked_reason,
      deletionRequestedAt: kilocode_users.account_deletion_requested_at,
      authorization: user_github_app_tokens,
    })
    .from(kilocode_users)
    .leftJoin(
      user_github_app_tokens,
      and(
        eq(user_github_app_tokens.kilo_user_id, kilocode_users.id),
        eq(user_github_app_tokens.github_app_type, 'standard')
      )
    )
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  if (!row || isGoneOrDeletingBlockedReason(row.blockedReason) || row.deletionRequestedAt) {
    throw new GitHubIdentityConflictError();
  }
  const authorization = row.authorization?.id ? row.authorization : undefined;
  if (
    (authorization?.id ?? null) !== expected.authorizationId ||
    (authorization?.credential_version ?? null) !== expected.credentialVersion
  ) {
    throw new GitHubIdentityConflictError();
  }
  return authorization;
}

/** All identity writers call this before the provider grant lock. */
export async function lockGitHubIdentity(
  tx: GitHubIdentityTransaction,
  userId: string,
  expected: GitHubIdentityPrecondition
) {
  await lockGitHubIdentityWrites(tx, userId);
  return assertGitHubIdentityPrecondition(tx, userId, expected);
}

export async function tryLockGitHubIdentity(
  tx: GitHubIdentityTransaction,
  userId: string,
  expected: GitHubIdentityPrecondition
) {
  if (!(await tryLockGitHubIdentityWrites(tx, userId))) throw new GitHubIdentityConflictError();
  return assertGitHubIdentityPrecondition(tx, userId, expected);
}

export async function lockGitHubGrant(tx: GitHubIdentityTransaction, githubUserId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${githubGrantLockKey(githubUserId)}))`
  );
}

export async function tryLockGitHubGrant(
  tx: GitHubIdentityTransaction,
  githubUserId: string
): Promise<boolean> {
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtext(${githubGrantLockKey(githubUserId)})) AS locked`
  );
  return result.rows[0]?.locked === true;
}

/**
 * Whether a disconnect holds a live reservation on this credential row while
 * GitHub revokes the grant. Identity writers must reject rather than replace
 * the credential until that bounded reservation expires or is released.
 */
export async function hasActiveGitHubDisconnectReservation(
  tx: GitHubIdentityTransaction,
  authorizationId: string
): Promise<boolean> {
  const [reservation] = await tx
    .select({ attemptId: oauth_refresh_exchange_leases.attempt_id })
    .from(oauth_refresh_exchange_leases)
    .where(
      and(
        eq(oauth_refresh_exchange_leases.user_github_app_token_id, authorizationId),
        like(oauth_refresh_exchange_leases.attempt_id, `${GITHUB_DISCONNECT_RESERVATION_PREFIX}%`),
        sql`${oauth_refresh_exchange_leases.expires_at} > clock_timestamp()`
      )
    )
    .limit(1);
  return reservation !== undefined;
}
