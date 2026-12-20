import 'server-only';

import { Octokit } from '@octokit/rest';
import { captureException } from '@sentry/nextjs';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { kilocode_users, user_github_app_tokens } from '@kilocode/db/schema';
import { GITHUB_USER_TOKEN_SCOPE } from '@kilocode/uts-contracts';
import {
  resolveGitHubForgeGrant,
  retireGitHubForgeGrants,
  type GitHubForgeGrantConsent,
} from './forge-grant';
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
  GitHubIdentityConflictError,
  isExpiredProvidedToken,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

export const GITHUB_USER_AUTHORIZATION_REDIRECT_URI = new URL(
  '/api/integrations/github/user-connect/callback',
  APP_URL
).toString();

const GitHubUserTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1),
  refresh_token_expires_in: z.number().positive(),
});

const GitHubAuthenticatedUserSchema = z.object({
  id: z.number(),
  login: z.string().min(1),
});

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
    response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: GITHUB_USER_AUTHORIZATION_REDIRECT_URI,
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
  const githubUserId = user.id.toString();
  const now = Date.now();
  const result = await storeGitHubIdentity(
    {
      kilo_user_id: input.kiloUserId,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: githubUserId,
      github_login: user.login,
      access_token_encrypted: await encryptUserGithubTokenEnvelope(tokens.access_token, {
        kiloUserId: input.kiloUserId,
        githubUserId,
        tokenType: 'access',
      }),
      access_token_expires_at: new Date(now + tokens.expires_in * 1000).toISOString(),
      refresh_token_encrypted: await encryptUserGithubTokenEnvelope(tokens.refresh_token, {
        kiloUserId: input.kiloUserId,
        githubUserId,
        tokenType: 'refresh',
      }),
      refresh_token_expires_at: new Date(
        now + tokens.refresh_token_expires_in * 1000
      ).toISOString(),
    },
    input.expected,
    input.forgeGrantConsent
  );
  if (result.status === 'disconnect_existing_identity_first') {
    // This rejected App grant belongs to a different GitHub account. Never
    // revoke a grant already owned by another Kilo user or a provided token.
    const credentials = await getGitHubAppCredentials('standard');
    if (credentials.clientId && credentials.clientSecret) {
      const response = await fetch(
        `https://api.github.com/applications/${credentials.clientId}/grant`,
        {
          method: 'DELETE',
          signal: AbortSignal.timeout(10_000),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ access_token: tokens.access_token }),
        }
      );
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok && ![401, 403, 404, 422].includes(response.status))
        throw new Error('GitHub authorization revocation failed');
    }
  }
  return result;
}

export async function getGitHubUserAuthorizationStatus(kiloUserId: string) {
  const [row] = await db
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
    })
    .from(kilocode_users)
    .leftJoin(
      user_github_app_tokens,
      and(
        eq(user_github_app_tokens.kilo_user_id, kilocode_users.id),
        eq(user_github_app_tokens.github_app_type, 'standard')
      )
    )
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1);
  if (!row) throw new Error('github_identity_unavailable');
  const expired = isExpiredProvidedToken(row.credentialSource, row.expiresAt);
  const connected = row.authorizationId !== null && row.revokedAt === null && !expired;
  const grant = connected
    ? await githubForgeGrantState(kiloUserId)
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
    signingKeyEnabled: await isGitHubUserSigningKeyEnabled(kiloUserId),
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
  kiloUserId: string
): Promise<{ grantBound: boolean; grantReconnectRequired: boolean }> {
  try {
    const resolved = await resolveGitHubForgeGrant(kiloUserId);
    if (resolved.kind === 'bound') {
      // A binding row alone does not prove the grant is still live: a subject revoked after an
      // API-key reset or a rotation keeps its row but can never mint again. One mint is the
      // probe; a terminal refusal is the reconnect the account can repair, while a transient
      // UTS outage keeps the connection usable and never locks the user out of its status.
      const minted = await mintGitForgeToken({
        grantId: resolved.grantId,
        scope: GITHUB_USER_TOKEN_SCOPE,
        userId: kiloUserId,
        org: null,
        destination: GIT_TOKEN_SERVICE_API_URL,
      });
      return minted.kind === 'refused'
        ? { grantBound: false, grantReconnectRequired: true }
        : { grantBound: true, grantReconnectRequired: false };
    }
    if (resolved.kind === 'refused') return { grantBound: false, grantReconnectRequired: true };
    if (resolved.kind === 'unenrolled') {
      return {
        grantBound: false,
        grantReconnectRequired: !isUnenrolledGitForgeFallbackEnabled(),
      };
    }
    return { grantBound: false, grantReconnectRequired: false };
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
  if (expected.authorizationId !== null) await retireGitHubForgeGrants(expected.authorizationId);
}

export async function revokeStoredGitHubUserAuthorization(
  githubUserId: string,
  appType: GitHubAppType,
  reason: string
): Promise<{ kiloUserId: string } | null> {
  if (appType !== 'standard') return null;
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
      if (row.kmsKeyArn) {
        await enqueueGitHubSigningKeyCleanup(tx, row.kmsKeyArn, 'revoked');
      }
    }
    return rows[0];
  });
  if (!authorization) return null;
  await retireGitHubForgeGrants(authorization.id);
  return { kiloUserId: authorization.kiloUserId };
}
