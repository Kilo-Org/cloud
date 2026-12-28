/* eslint-disable drizzle/enforce-delete-with-where */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  GitHubIdentityConflictError,
  GITHUB_DISCONNECT_RESERVATION_PREFIX,
} from '@kilocode/db/github-identity';
import {
  kilocode_users,
  oauth_refresh_exchange_leases,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { storeGitHubIdentity } from './identity-store';

jest.mock('./forge-grant', () => ({
  bindGitHubForgeGrant: jest.fn(),
  retireAbandonedGitHubForgeGrant: jest.fn(),
  retireGitHubForgeGrants: jest.fn(),
}));

async function insertAuthorization(userId: string) {
  const [authorization] = await db
    .insert(user_github_app_tokens)
    .values({
      kilo_user_id: userId,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope-1',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope-1',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    })
    .returning();
  return authorization;
}

async function reserveDisconnect(authorizationId: string, expiresAt: Date) {
  const attemptId = `${GITHUB_DISCONNECT_RESERVATION_PREFIX}${randomUUID()}`;
  await db.insert(oauth_refresh_exchange_leases).values({
    user_github_app_token_id: authorizationId,
    attempt_id: attemptId,
    expires_at: expiresAt.toISOString(),
  });
  return attemptId;
}

function replacementIdentity(userId: string, githubLogin = 'reconnected') {
  return {
    kilo_user_id: userId,
    github_app_type: 'standard' as const,
    credential_source: 'github_app' as const,
    github_user_id: '101',
    github_login: githubLogin,
    access_token_encrypted: 'access-envelope-2',
    access_token_expires_at: '2030-01-01T00:00:00.000Z',
    refresh_token_encrypted: 'refresh-envelope-2',
    refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
  };
}

describe('storeGitHubIdentity disconnect reservation', () => {
  afterEach(async () => {
    await db.delete(oauth_refresh_exchange_leases);
    await db.delete(user_github_forge_grants);
    await db.delete(user_github_app_tokens);
    await db.delete(kilocode_users);
  });

  it('rejects a reconnect without replacing the credential while a disconnect reservation is live', async () => {
    const user = await insertTestUser();
    const authorization = await insertAuthorization(user.id);
    await reserveDisconnect(authorization.id, new Date(Date.now() + 60_000));

    await expect(
      storeGitHubIdentity(replacementIdentity(user.id), {
        authorizationId: authorization.id,
        credentialVersion: authorization.credential_version,
      })
    ).rejects.toBeInstanceOf(GitHubIdentityConflictError);

    const [stored] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, authorization.id));
    expect(stored).toMatchObject({
      id: authorization.id,
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope-1',
      refresh_token_encrypted: 'refresh-envelope-1',
      credential_version: authorization.credential_version,
      connection_generation: authorization.connection_generation,
    });
  });

  it('allows a reconnect after the disconnect reservation is released', async () => {
    const user = await insertTestUser();
    const authorization = await insertAuthorization(user.id);
    const attemptId = await reserveDisconnect(authorization.id, new Date(Date.now() + 60_000));
    await db
      .delete(oauth_refresh_exchange_leases)
      .where(eq(oauth_refresh_exchange_leases.attempt_id, attemptId));

    await expect(
      storeGitHubIdentity(replacementIdentity(user.id), {
        authorizationId: authorization.id,
        credentialVersion: authorization.credential_version,
      })
    ).resolves.toMatchObject({
      status: 'connected',
      authorizationId: authorization.id,
      credentialVersion: authorization.credential_version + 1,
    });

    const [stored] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, authorization.id));
    expect(stored).toMatchObject({
      github_login: 'reconnected',
      access_token_encrypted: 'access-envelope-2',
      refresh_token_encrypted: 'refresh-envelope-2',
      credential_version: authorization.credential_version + 1,
    });
  });

  it('allows a reconnect after the disconnect reservation expires', async () => {
    const user = await insertTestUser();
    const authorization = await insertAuthorization(user.id);
    await reserveDisconnect(authorization.id, new Date(Date.now() - 60_000));

    await expect(
      storeGitHubIdentity(replacementIdentity(user.id), {
        authorizationId: authorization.id,
        credentialVersion: authorization.credential_version,
      })
    ).resolves.toMatchObject({
      status: 'connected',
      authorizationId: authorization.id,
      credentialVersion: authorization.credential_version + 1,
    });
  });
});
