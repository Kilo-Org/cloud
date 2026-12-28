import 'server-only';

import { Octokit } from '@octokit/rest';
import { captureException } from '@sentry/nextjs';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  kilocode_users,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { GITHUB_USER_TOKEN_SCOPE } from '@kilocode/uts-contracts';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { retireGitHubForgeGrants, type GitHubForgeGrantConsent } from './forge-grant';
import { isUnenrolledGitForgeFallbackEnabled, mintGitForgeToken } from '../git-forge-grants';
import { getGitHubAppCredentials, type GitHubAppType } from './app-selector';
import {
  disconnectStoredGitHubUserAuthorization,
  type DisconnectBrowserSession,
} from './user-authorization-client';
import { encryptUserGithubTokenEnvelope } from './user-token-envelope';
import { storeGitHubIdentity } from './identity-store';
import { isGitHubUserSigningKeyEnabled } from './personal-commit-signing';
import { enqueueGitHubSigningKeyCleanup } from './signing-key-cleanup';
import {
  buildGitHubAppGrantRevocationUrl,
  buildGitHubOAuthAccessTokenUrl,
  GitHubAuthenticatedUserSchema,
  GitHubIdentityConflictError,
  GitHubUserTokenResponseSchema,
  isExpiredProvidedToken,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

type DebugDetail = string | number | boolean;

function logDevelopmentAuthorizationFailure(
  stage: string,
  details: Record<string, DebugDetail> = {}
): void {
  if (process.env.NODE_ENV !== 'development') return;
  console.error('[GitHub user authorization debug]', { stage, ...details });
}

function responseHasProperty(value: unknown, property: string): boolean {
  return typeof value === 'object' && value !== null && property in value;
}

async function getAuthenticatedGitHubUser(accessToken: string) {
  const octokit = new Octokit({ auth: accessToken, request: { timeout: 10_000 } });
  let authenticatedUserResponse: unknown;
  try {
    authenticatedUserResponse = (await octokit.rest.users.getAuthenticated()).data;
  } catch (error) {
    logDevelopmentAuthorizationFailure('authenticated_user_request_failed');
    const message = 'GitHub user authorization authenticated user lookup failed';
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      typeof error.status === 'number'
    ) {
      throw Object.assign(new Error(`${message} (${error.status})`), { status: error.status });
    }
    throw new Error(message);
  }
  const authenticatedUser = GitHubAuthenticatedUserSchema.safeParse(authenticatedUserResponse);
  if (!authenticatedUser.success) {
    logDevelopmentAuthorizationFailure('authenticated_user_invalid_response');
    throw new Error('GitHub user authorization returned invalid user identity');
  }
  return authenticatedUser.data;
}

async function exchangeGitHubUserAuthorizationCode(code: string, codeVerifier: string) {
  const credentials = await getGitHubAppCredentials('standard');
  if (!credentials.clientId || !credentials.clientSecret) {
    logDevelopmentAuthorizationFailure('missing_app_credentials', {
      hasClientId: Boolean(credentials.clientId),
      hasClientSecret: Boolean(credentials.clientSecret),
    });
    throw new Error('Missing GitHub standard App credentials');
  }

  let response: Response;
  try {
    response = await fetch(buildGitHubOAuthAccessTokenUrl(), {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: new URL('/api/integrations/github/user-connect/callback', APP_URL).toString(),
      }),
    });
  } catch (error) {
    logDevelopmentAuthorizationFailure('token_exchange_request_failed');
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    throw new Error('GitHub user authorization exchange request failed');
  }
  if (!response.ok) {
    logDevelopmentAuthorizationFailure('token_exchange_http_error', { status: response.status });
    throw new Error(`GitHub user authorization exchange failed (${response.status})`);
  }

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    logDevelopmentAuthorizationFailure('token_exchange_invalid_json');
    throw new Error('GitHub user authorization exchange returned invalid JSON');
  }
  const parsedTokens = GitHubUserTokenResponseSchema.safeParse(responseBody);
  if (!parsedTokens.success) {
    logDevelopmentAuthorizationFailure('token_exchange_invalid_credentials', {
      hasAccessToken: responseHasProperty(responseBody, 'access_token'),
      hasAccessTokenExpiry: responseHasProperty(responseBody, 'expires_in'),
      hasRefreshToken: responseHasProperty(responseBody, 'refresh_token'),
      hasRefreshTokenExpiry: responseHasProperty(responseBody, 'refresh_token_expires_in'),
    });
    throw new Error('GitHub user authorization exchange returned invalid credentials');
  }

  const authenticatedUser = await getAuthenticatedGitHubUser(parsedTokens.data.access_token);
  return { tokens: parsedTokens.data, user: authenticatedUser };
}

export async function exchangeAndStoreGitHubUserAuthorization(input: {
  kiloUserId: string;
  code: string;
  codeVerifier: string;
  expected: GitHubIdentityPrecondition;
  forgeGrantConsent?: GitHubForgeGrantConsent;
}) {
  const { tokens, user } = await exchangeGitHubUserAuthorizationCode(
    input.code,
    input.codeVerifier
  );
  const githubUserId = user.id;
  const now = Date.now();
  const [accessTokenEncrypted, refreshTokenEncrypted] = await Promise.all([
    encryptUserGithubTokenEnvelope(tokens.access_token, {
      kiloUserId: input.kiloUserId,
      githubUserId,
      tokenType: 'access',
    }),
    encryptUserGithubTokenEnvelope(tokens.refresh_token, {
      kiloUserId: input.kiloUserId,
      githubUserId,
      tokenType: 'refresh',
    }),
  ]);
  const result = await storeGitHubIdentity(
    {
      kilo_user_id: input.kiloUserId,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: githubUserId,
      github_login: user.login,
      access_token_encrypted: accessTokenEncrypted,
      access_token_expires_at: new Date(now + tokens.expires_in * 1000).toISOString(),
      refresh_token_encrypted: refreshTokenEncrypted,
      refresh_token_expires_at: new Date(
        now + tokens.refresh_token_expires_in * 1000
      ).toISOString(),
    },
    input.expected,
    input.forgeGrantConsent
  );
  invalidateGitHubForgeGrantProbeCache(input.kiloUserId);
  if (result.status === 'disconnect_existing_identity_first') {
    // This rejected App grant belongs to a different GitHub account. Never
    // revoke a grant already owned by another Kilo user or a provided token.
    const credentials = await getGitHubAppCredentials('standard');
    if (credentials.clientId && credentials.clientSecret) {
      const response = await fetch(buildGitHubAppGrantRevocationUrl(credentials.clientId), {
        method: 'DELETE',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: tokens.access_token }),
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok && ![401, 403, 404, 422].includes(response.status))
        throw new Error('GitHub authorization revocation failed');
    }
  }
  return result;
}

export async function getGitHubUserAuthorizationStatus(kiloUserId: string) {
  const [rows, signingKeyEnabled] = await Promise.all([
    db
      .select({
        authorizationId: user_github_app_tokens.id,
        credentialVersion: user_github_app_tokens.credential_version,
        githubLogin: user_github_app_tokens.github_login,
        githubUserId: user_github_app_tokens.github_user_id,
        revokedAt: user_github_app_tokens.revoked_at,
        credentialSource: user_github_app_tokens.credential_source,
        expiresAt: user_github_app_tokens.access_token_expires_at,
        connectionGeneration: user_github_app_tokens.connection_generation,
        signingKeyVersion: user_github_app_tokens.signing_key_version,
        signingPublicKey: user_github_app_tokens.signing_public_key,
        signingKeyKmsKeyArn: user_github_app_tokens.signing_key_kms_key_arn,
        signingKeyUpdatedAt: user_github_app_tokens.signing_key_updated_at,
        forgeGrantId: user_github_forge_grants.grant_id,
        forgeGrantEnvironment: user_github_forge_grants.environment,
      })
      .from(kilocode_users)
      .leftJoin(
        user_github_app_tokens,
        and(
          eq(user_github_app_tokens.kilo_user_id, kilocode_users.id),
          eq(user_github_app_tokens.github_app_type, 'standard')
        )
      )
      .leftJoin(
        user_github_forge_grants,
        and(
          eq(user_github_forge_grants.authorization_id, user_github_app_tokens.id),
          eq(
            user_github_forge_grants.connection_generation,
            user_github_app_tokens.connection_generation
          )
        )
      )
      .where(eq(kilocode_users.id, kiloUserId))
      .limit(1),
    isGitHubUserSigningKeyEnabled(kiloUserId),
  ]);
  const [row] = rows;
  if (!row) throw new Error('github_identity_unavailable');
  const expired = isExpiredProvidedToken(row.credentialSource, row.expiresAt);
  const connected = row.authorizationId !== null && row.revokedAt === null && !expired;
  const grant = connected
    ? await githubForgeGrantState(kiloUserId, {
        grantId: row.forgeGrantId,
        environment: row.forgeGrantEnvironment,
      })
    : { grantBound: false, grantReconnectRequired: false };
  return {
    authorizationId: row.authorizationId,
    credentialVersion: row.credentialVersion,
    githubLogin: row.githubLogin,
    revokedAt: row.revokedAt,
    credentialSource: row.credentialSource,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    connected,
    revoked: row.revokedAt !== null || expired,
    grantBound: grant.grantBound,
    // Only a connection that must re-consent offers the reconnect gate. An unenrolled connection
    // keeps working through the legacy fallback while the cutover flag permits it, so it is not
    // asked to reconnect; a refused grant (or the fallback switched off) is.
    grantReconnectRequired: grant.grantReconnectRequired,
    // Connections made before the generation column existed cannot receive a
    // signing grant until the user connects again.
    reconnectRequired: row.authorizationId !== null && row.connectionGeneration === null,
    signingKeyVersion: row.signingKeyVersion ?? 0,
    signingKeyEnabled,
    signingKeySource: row.signingPublicKey
      ? row.signingKeyKmsKeyArn
        ? ('kms' as const)
        : ('uploaded' as const)
      : null,
    signingKey: row.signingPublicKey
      ? {
          publicKey: row.signingPublicKey,
          updatedAt: row.signingKeyUpdatedAt
            ? new Date(row.signingKeyUpdatedAt).toISOString()
            : null,
        }
      : null,
    commitEmail:
      row.githubUserId && row.githubLogin
        ? `${row.githubUserId}+${row.githubLogin}@users.noreply.github.com`
        : null,
  };
}

type GitHubForgeGrantState = { grantBound: boolean; grantReconnectRequired: boolean };

export const GITHUB_FORGE_GRANT_PROBE_CACHE_TTL_MS = 60_000;
export const GITHUB_FORGE_GRANT_PROBE_CACHE_MAX_ENTRIES = 256;

type GitHubForgeGrantProbeCacheEntry = {
  grantId: string;
  state: GitHubForgeGrantState;
  expiresAt: number;
};

// Map insertion order is the LRU order: a hit re-inserts the entry at the end,
// and a write evicts from the front once capacity is exceeded.
const githubForgeGrantProbeCache = new Map<string, GitHubForgeGrantProbeCacheEntry>();
// Bumped by every invalidation so a probe that started before the invalidation
// cannot repopulate the cache with a stale outcome.
let githubForgeGrantProbeCacheEpoch = 0;

function readGitHubForgeGrantProbeCache(
  kiloUserId: string,
  grantId: string
): GitHubForgeGrantState | null {
  const entry = githubForgeGrantProbeCache.get(kiloUserId);
  if (!entry) return null;
  if (entry.grantId !== grantId || entry.expiresAt <= Date.now()) {
    githubForgeGrantProbeCache.delete(kiloUserId);
    return null;
  }
  githubForgeGrantProbeCache.delete(kiloUserId);
  githubForgeGrantProbeCache.set(kiloUserId, entry);
  return entry.state;
}

function writeGitHubForgeGrantProbeCache(
  kiloUserId: string,
  grantId: string,
  state: GitHubForgeGrantState,
  expectedEpoch: number
): void {
  if (githubForgeGrantProbeCacheEpoch !== expectedEpoch) return;
  githubForgeGrantProbeCache.delete(kiloUserId);
  githubForgeGrantProbeCache.set(kiloUserId, {
    grantId,
    state,
    expiresAt: Date.now() + GITHUB_FORGE_GRANT_PROBE_CACHE_TTL_MS,
  });
  while (githubForgeGrantProbeCache.size > GITHUB_FORGE_GRANT_PROBE_CACHE_MAX_ENTRIES) {
    const oldest = githubForgeGrantProbeCache.keys().next().value;
    if (oldest === undefined) break;
    githubForgeGrantProbeCache.delete(oldest);
  }
}

function invalidateGitHubForgeGrantProbeCache(kiloUserId: string): void {
  githubForgeGrantProbeCacheEpoch += 1;
  githubForgeGrantProbeCache.delete(kiloUserId);
}

/**
 * The caller's live connection's `git-forge` state, read once per status. A binding grants the
 * connection only while one mint still succeeds: a terminal UTS refusal (the subject was revoked
 * by an API-key reset, a rotation or the grant itself) asks the account to reconnect, and a
 * transient outage keeps the bound connection as it is. An unenrolled connection still answers
 * through the legacy fallback while `UTS_FORGE_GRANT_UNENROLLED_FALLBACK` permits it, so it needs
 * no reconnect; switching the fallback off makes the same connection require one. A deployment
 * with no configured issuer, or a read that raced the connection away, answers "unbound but not
 * needing a reconnect": a status read never fails on the grant state, and the reconnect the
 * account can still start by hand re-mints the grant.
 */
async function githubForgeGrantState(
  kiloUserId: string,
  binding: { grantId: string | null; environment: string | null }
): Promise<GitHubForgeGrantState> {
  try {
    const environment = utsBrowserSessionServingEnvironment();
    if (environment === null) return { grantBound: false, grantReconnectRequired: false };
    if (binding.grantId === null) {
      return {
        grantBound: false,
        grantReconnectRequired: !isUnenrolledGitForgeFallbackEnabled(),
      };
    }
    if (binding.environment !== environment) {
      return { grantBound: false, grantReconnectRequired: true };
    }
    const { grantId } = binding;
    const cached = readGitHubForgeGrantProbeCache(kiloUserId, grantId);
    if (cached) return cached;
    const probeEpoch = githubForgeGrantProbeCacheEpoch;
    // A binding row alone does not prove the grant is still live: a subject revoked after an
    // API-key reset or a rotation keeps its row but can never mint again. One mint is the
    // probe; a terminal refusal is the reconnect the account can repair, while a transient
    // UTS outage keeps the connection usable and never locks the user out of its status.
    const minted = await mintGitForgeToken({
      grantId,
      scope: GITHUB_USER_TOKEN_SCOPE,
      userId: kiloUserId,
      org: null,
      destination: GIT_TOKEN_SERVICE_API_URL,
    });
    if (minted.kind === 'refused') {
      const state = { grantBound: false, grantReconnectRequired: true };
      writeGitHubForgeGrantProbeCache(kiloUserId, grantId, state, probeEpoch);
      return state;
    }
    if (minted.kind === 'ok') {
      const state = { grantBound: true, grantReconnectRequired: false };
      writeGitHubForgeGrantProbeCache(kiloUserId, grantId, state, probeEpoch);
      return state;
    }
    return { grantBound: true, grantReconnectRequired: false };
  } catch {
    return { grantBound: false, grantReconnectRequired: false };
  }
}

export async function disconnectGitHubUserAuthorization(
  kiloUserId: string,
  expected: GitHubIdentityPrecondition,
  session?: DisconnectBrowserSession
): Promise<void> {
  try {
    await disconnectStoredGitHubUserAuthorization(kiloUserId, expected, session);
  } catch (error) {
    // A stale precondition is an expected outcome. The user reloads and retries.
    if (!(error instanceof GitHubIdentityConflictError)) {
      captureException(error, {
        tags: { source: 'github_user_authorization_disconnect' },
      });
    }
    throw error;
  }
  invalidateGitHubForgeGrantProbeCache(kiloUserId);
  if (expected.authorizationId !== null) await retireGitHubForgeGrants(expected.authorizationId);
}

export async function revokeStoredGitHubUserAuthorization(
  githubUserId: string,
  appType: GitHubAppType,
  reason: string
): Promise<{ kiloUserId: string } | null> {
  if (appType !== 'standard') return null;
  const revokedKiloUserIds = new Set<string>();
  const authorization = await db.transaction(async tx => {
    const rows = await tx
      .select({
        id: user_github_app_tokens.id,
        kiloUserId: user_github_app_tokens.kilo_user_id,
        kmsKeyArn: user_github_app_tokens.signing_key_kms_key_arn,
      })
      .from(user_github_app_tokens)
      .where(
        and(
          eq(user_github_app_tokens.github_user_id, githubUserId),
          eq(user_github_app_tokens.github_app_type, 'standard'),
          eq(user_github_app_tokens.credential_source, 'github_app')
        )
      )
      .for('update');
    if (rows.length === 0) return null;
    for (const row of rows) revokedKiloUserIds.add(row.kiloUserId);
    const now = new Date().toISOString();
    for (const row of rows) {
      await tx
        .update(user_github_app_tokens)
        .set({
          revoked_at: now,
          revocation_reason: reason,
          // A later same-account reconnect must not silently reactivate the old key.
          signing_key_encrypted: null,
          signing_key_kms_key_arn: null,
          signing_public_key: null,
          signing_key_updated_at: null,
          signing_key_version: sql`${user_github_app_tokens.signing_key_version} + 1`,
        })
        .where(eq(user_github_app_tokens.id, row.id));
      await tx
        .update(user_github_forge_grants)
        .set({ next_retire_attempt_at: sql`now()` })
        .where(
          and(
            eq(user_github_forge_grants.authorization_id, row.id),
            eq(user_github_forge_grants.next_retire_attempt_at, sql`'infinity'::timestamptz`)
          )
        );
      if (row.kmsKeyArn) {
        await enqueueGitHubSigningKeyCleanup(tx, row.kmsKeyArn, 'revoked');
      }
    }
    return rows[0];
  });
  if (!authorization) return null;
  for (const kiloUserId of revokedKiloUserIds) invalidateGitHubForgeGrantProbeCache(kiloUserId);
  await retireGitHubForgeGrants(authorization.id);
  return { kiloUserId: authorization.kiloUserId };
}
