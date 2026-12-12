import 'server-only';

import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_github_app_tokens } from '@kilocode/db/schema';
import {
  GitHubIdentityConflictError,
  isExpiredProvidedToken,
  lockGitHubIdentityWrites,
} from '@kilocode/db/github-identity';
import {
  SshSigningError,
  generateOpenSshEd25519KeyPair,
  parseOpenSshEd25519PrivateKey,
} from '@kilocode/encryption/ssh-signing';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { encryptUserGithubTokenEnvelope } from './user-token-envelope';
import { isGitHubUserSigningKeyEnabled } from './personal-commit-signing';

const SigningKeyExpectationSchema = z
  .object({
    authorizationId: z.string().uuid(),
    signingKeyVersion: z.number().int().min(0),
  })
  .strict();

export const GenerateUserSigningKeyInputSchema = z
  .object({ expected: SigningKeyExpectationSchema })
  .strict();

export const SetUserSigningKeyInputSchema = z
  .object({
    privateKey: z.string().min(1).max(4096),
    expected: SigningKeyExpectationSchema,
  })
  .strict();

export const RemoveUserSigningKeyInputSchema = z
  .object({ expected: SigningKeyExpectationSchema })
  .strict();

export type GenerateUserSigningKeyInput = z.infer<typeof GenerateUserSigningKeyInputSchema>;
export type SetUserSigningKeyInput = z.infer<typeof SetUserSigningKeyInputSchema>;
export type RemoveUserSigningKeyInput = z.infer<typeof RemoveUserSigningKeyInputSchema>;

export type GitHubSigningKeyFailureReason =
  | 'invalid_signing_key'
  | 'not_connected'
  | 'reconnect_required'
  | 'connection_conflict'
  | 'feature_disabled';

/** Fixed reasons only: the submitted key never reaches the message. */
export class GitHubSigningKeyError extends Error {
  constructor(readonly reason: GitHubSigningKeyFailureReason) {
    super(reason);
    this.name = 'GitHubSigningKeyError';
  }
}

type SigningKeyWrite = {
  kiloUserId: string;
  expected: { authorizationId: string; signingKeyVersion: number };
};

function signingKeyDenied(reason: GitHubSigningKeyFailureReason): GitHubSigningKeyError {
  logExceptInTest(JSON.stringify({ event: 'github_user_signing_key_denied', reason }));
  return new GitHubSigningKeyError(reason);
}

/**
 * Generate and replace need a live connection. Removal stays possible after a
 * provided token expires or the connection is revoked, so the user can always
 * delete a stored key.
 */
function requireConnectedAuthorization(row: typeof user_github_app_tokens.$inferSelect): void {
  if (
    row.revoked_at !== null ||
    isExpiredProvidedToken(row.credential_source, row.access_token_expires_at)
  ) {
    throw signingKeyDenied('not_connected');
  }
  // Connections made before migration 0428 have no generation. Forge grants and
  // the sealed signing claim key on it, so the token service never issues a
  // signing grant for them; only a new connection can get one. The signing
  // store must not write it, because forge grants are bound to that value.
  if (row.connection_generation === null) {
    throw signingKeyDenied('reconnect_required');
  }
}

function logInvalidSigningKey(reason: string): void {
  logExceptInTest(JSON.stringify({ event: 'github_user_signing_key_invalid', reason }));
}

/** Whether this account may generate or replace a signing key right now. */
async function requireSigningKeyFeature(kiloUserId: string): Promise<void> {
  if (!(await isGitHubUserSigningKeyEnabled(kiloUserId))) {
    throw signingKeyDenied('feature_disabled');
  }
}

/**
 * Runs one signing-key write under the identity write lock and the dedicated
 * `signing_key_version` revision. It never reads or writes
 * `credential_version`: an OAuth refresh that commits while this transaction
 * waits must keep its rotated token.
 */
async function updateUserSigningKey(
  input: SigningKeyWrite,
  buildUpdate: (row: typeof user_github_app_tokens.$inferSelect) => {
    signing_key_encrypted: string | null;
    signing_public_key: string | null;
    signing_key_updated_at: string | null;
  }
): Promise<{
  authorizationId: string;
  signingKeyVersion: number;
  publicKey: string | null;
  updatedAt: string | null;
}> {
  try {
    return await db.transaction(async tx => {
      await lockGitHubIdentityWrites(tx, input.kiloUserId);
      const [row] = await tx
        .select()
        .from(user_github_app_tokens)
        .where(
          and(
            eq(user_github_app_tokens.kilo_user_id, input.kiloUserId),
            eq(user_github_app_tokens.github_app_type, 'standard')
          )
        )
        .limit(1);
      if (!row || row.id !== input.expected.authorizationId) {
        throw signingKeyDenied('connection_conflict');
      }
      if (row.signing_key_version !== input.expected.signingKeyVersion) {
        throw signingKeyDenied('connection_conflict');
      }

      const update = buildUpdate(row);
      const [updated] = await tx
        .update(user_github_app_tokens)
        .set({
          ...update,
          signing_key_version: sql`${user_github_app_tokens.signing_key_version} + 1`,
          updated_at: new Date().toISOString(),
        })
        .where(
          and(
            eq(user_github_app_tokens.id, row.id),
            eq(user_github_app_tokens.signing_key_version, input.expected.signingKeyVersion)
          )
        )
        .returning({
          authorizationId: user_github_app_tokens.id,
          signingKeyVersion: user_github_app_tokens.signing_key_version,
          publicKey: user_github_app_tokens.signing_public_key,
          updatedAt: user_github_app_tokens.signing_key_updated_at,
        });
      if (!updated) throw signingKeyDenied('connection_conflict');
      return updated;
    });
  } catch (error) {
    if (error instanceof GitHubIdentityConflictError) {
      throw signingKeyDenied('connection_conflict');
    }
    throw error;
  }
}

function normalizeTimestamp(value: string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

export async function generateGitHubUserSigningKey(
  kiloUserId: string,
  input: GenerateUserSigningKeyInput
): Promise<{
  authorizationId: string;
  signingKeyVersion: number;
  publicKey: string;
  updatedAt: string;
}> {
  await requireSigningKeyFeature(kiloUserId);
  const generated = await generateOpenSshEd25519KeyPair();
  const updatedAt = new Date().toISOString();
  const updated = await updateUserSigningKey({ kiloUserId, expected: input.expected }, row => {
    requireConnectedAuthorization(row);
    return {
      signing_key_encrypted: encryptUserGithubTokenEnvelope(generated.privateKeyPem, {
        kiloUserId,
        githubUserId: row.github_user_id,
        tokenType: 'signing_key',
      }),
      signing_public_key: generated.publicKey,
      signing_key_updated_at: updatedAt,
    };
  });
  return {
    authorizationId: updated.authorizationId,
    signingKeyVersion: updated.signingKeyVersion,
    publicKey: generated.publicKey,
    updatedAt: normalizeTimestamp(updated.updatedAt) ?? updatedAt,
  };
}

export async function setGitHubUserSigningKey(
  kiloUserId: string,
  input: SetUserSigningKeyInput
): Promise<{
  authorizationId: string;
  signingKeyVersion: number;
  publicKey: string;
  updatedAt: string;
}> {
  await requireSigningKeyFeature(kiloUserId);
  let parsed: Awaited<ReturnType<typeof parseOpenSshEd25519PrivateKey>>;
  try {
    parsed = await parseOpenSshEd25519PrivateKey(input.privateKey.trim());
  } catch (error) {
    const reason = error instanceof SshSigningError ? error.reason : 'invalid_private_key';
    logInvalidSigningKey(reason);
    throw signingKeyDenied('invalid_signing_key');
  }

  const updatedAt = new Date().toISOString();
  const updated = await updateUserSigningKey({ kiloUserId, expected: input.expected }, row => {
    requireConnectedAuthorization(row);
    return {
      signing_key_encrypted: encryptUserGithubTokenEnvelope(input.privateKey.trim(), {
        kiloUserId,
        githubUserId: row.github_user_id,
        tokenType: 'signing_key',
      }),
      signing_public_key: parsed.publicKey,
      signing_key_updated_at: updatedAt,
    };
  });
  return {
    authorizationId: updated.authorizationId,
    signingKeyVersion: updated.signingKeyVersion,
    publicKey: parsed.publicKey,
    updatedAt: normalizeTimestamp(updated.updatedAt) ?? updatedAt,
  };
}

export async function removeGitHubUserSigningKey(
  kiloUserId: string,
  input: RemoveUserSigningKeyInput
): Promise<{ authorizationId: string; signingKeyVersion: number }> {
  const updated = await updateUserSigningKey({ kiloUserId, expected: input.expected }, () => ({
    signing_key_encrypted: null,
    signing_public_key: null,
    signing_key_updated_at: null,
  }));
  return {
    authorizationId: updated.authorizationId,
    signingKeyVersion: updated.signingKeyVersion,
  };
}
