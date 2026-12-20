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
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { githubSigningKeyCreateRateLimitRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { isGitHubUserSigningKeyEnabled } from './personal-commit-signing';
import { GitHubSigningKeyKmsError, getGitHubSigningKeyManager } from './signing-key-kms';
import {
  completeGitHubSigningKeyCleanup,
  enqueueGitHubSigningKeyCleanup,
  isGitHubSigningKeyInUse,
} from './signing-key-cleanup';

const SigningKeyExpectationSchema = z
  .object({
    authorizationId: z.string().uuid(),
    signingKeyVersion: z.number().int().min(0),
  })
  .strict();

export const GenerateUserSigningKeyInputSchema = z
  .object({ expected: SigningKeyExpectationSchema })
  .strict();

export const RemoveUserSigningKeyInputSchema = z
  .object({ expected: SigningKeyExpectationSchema })
  .strict();

export type GenerateUserSigningKeyInput = z.infer<typeof GenerateUserSigningKeyInputSchema>;
export type RemoveUserSigningKeyInput = z.infer<typeof RemoveUserSigningKeyInputSchema>;

export type GitHubSigningKeyFailureReason =
  | 'not_connected'
  | 'reconnect_required'
  | 'connection_conflict'
  | 'feature_disabled'
  | 'rate_limited'
  | 'key_service_unavailable';

export const GITHUB_SIGNING_KEY_CREATE_RATE_LIMIT = 5;
export const GITHUB_SIGNING_KEY_CREATE_RATE_LIMIT_WINDOW_SECONDS = 3600;

/** Fixed reasons only: key material and AWS messages never reach the message. */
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
 * remove a stored key and retire its KMS key.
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
  // signing grant for them; only a new connection can get one.
  if (row.connection_generation === null) {
    throw signingKeyDenied('reconnect_required');
  }
}

/** Whether this account may generate or replace a signing key right now. */
async function requireSigningKeyFeature(kiloUserId: string): Promise<void> {
  if (!(await isGitHubUserSigningKeyEnabled(kiloUserId))) {
    throw signingKeyDenied('feature_disabled');
  }
}

/**
 * Creates a KMS signing key, reporting a partially created key that must be
 * retired when the response cannot be used, and hides AWS failures.
 */
async function createSigningKey(
  onUnregisteredKeyArn: (keyArn: string) => void
): Promise<{ keyArn: string; publicKey: string }> {
  try {
    return await getGitHubSigningKeyManager().createKey();
  } catch (error) {
    logExceptInTest(
      JSON.stringify({
        event: 'github_user_signing_key_kms_failed',
        reason: error instanceof GitHubSigningKeyKmsError ? error.code : 'KmsUnavailable',
      })
    );
    if (error instanceof GitHubSigningKeyKmsError && error.unregisteredKeyArn !== undefined) {
      onUnregisteredKeyArn(error.unregisteredKeyArn);
    }
    throw signingKeyDenied('key_service_unavailable');
  }
}

/**
 * Bounds per-user KMS CreateKey calls with a fixed-window counter. The counter is
 * keyed by user and window bucket, so removing a key never resets the budget. A
 * missing or failing Redis store fails closed before any KMS key is created.
 */
async function enforceSigningKeyCreateRateLimit(kiloUserId: string): Promise<void> {
  try {
    const windowMs = GITHUB_SIGNING_KEY_CREATE_RATE_LIMIT_WINDOW_SECONDS * 1000;
    const bucket = Math.floor(Date.now() / windowMs);
    const key = githubSigningKeyCreateRateLimitRedisKey(kiloUserId, bucket);
    const redis = await getRedisClient();
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, GITHUB_SIGNING_KEY_CREATE_RATE_LIMIT_WINDOW_SECONDS * 2);
    }
    if (count > GITHUB_SIGNING_KEY_CREATE_RATE_LIMIT) {
      throw signingKeyDenied('rate_limited');
    }
  } catch (error) {
    if (error instanceof GitHubSigningKeyError) throw error;
    throw signingKeyDenied('key_service_unavailable');
  }
}

type SigningKeyUpdate = {
  signing_key_encrypted: string | null;
  signing_key_kms_key_arn: string | null;
  signing_public_key: string | null;
  signing_key_updated_at: string | null;
};

type SigningKeyUpdateResult = {
  authorizationId: string;
  signingKeyVersion: number;
  publicKey: string | null;
  updatedAt: string | null;
  retiredKmsKeyArn: string | null;
};

type SigningKeyTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function selectLockedSigningKeyRow(
  tx: SigningKeyTransaction,
  input: SigningKeyWrite
): Promise<typeof user_github_app_tokens.$inferSelect> {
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
  return row;
}

async function applySigningKeyUpdate(
  tx: SigningKeyTransaction,
  row: typeof user_github_app_tokens.$inferSelect,
  input: SigningKeyWrite,
  update: SigningKeyUpdate
): Promise<SigningKeyUpdateResult> {
  if (update.signing_key_encrypted !== null) {
    throw new Error('private key upload is no longer supported');
  }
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
  const retiredKmsKeyArn =
    row.signing_key_kms_key_arn !== null &&
    row.signing_key_kms_key_arn !== update.signing_key_kms_key_arn
      ? row.signing_key_kms_key_arn
      : null;
  if (retiredKmsKeyArn !== null) {
    await enqueueGitHubSigningKeyCleanup(
      tx,
      retiredKmsKeyArn,
      update.signing_key_kms_key_arn === null ? 'removed' : 'replaced'
    );
  }
  return { ...updated, retiredKmsKeyArn };
}

/**
 * Runs one signing-key write under the identity write lock and the dedicated
 * `signing_key_version` revision. It never reads or writes
 * `credential_version`: an OAuth refresh that commits while this transaction
 * waits must keep its rotated token. A retired KMS key ARN is recorded in the
 * cleanup outbox in the same transaction as the row change.
 */
async function updateUserSigningKey(
  input: SigningKeyWrite,
  update: SigningKeyUpdate
): Promise<SigningKeyUpdateResult> {
  try {
    return await db.transaction(async tx => {
      await lockGitHubIdentityWrites(tx, input.kiloUserId);
      const row = await selectLockedSigningKeyRow(tx, input);
      return applySigningKeyUpdate(tx, row, input, update);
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

async function retireUnusedKey(kiloUserId: string, keyArn: string): Promise<void> {
  try {
    const queued = await db.transaction(async tx => {
      // Wait for any write whose commit acknowledgement was lost. Its result is
      // visible to the following statement before an unused key can be queued.
      await lockGitHubIdentityWrites(tx, kiloUserId);
      if (await isGitHubSigningKeyInUse(tx, keyArn)) return false;
      await enqueueGitHubSigningKeyCleanup(tx, keyArn, 'abandoned');
      return true;
    });
    if (queued) await completeGitHubSigningKeyCleanup(keyArn);
  } catch {
    logExceptInTest(
      JSON.stringify({
        event: 'github_user_signing_key_cleanup_failed',
        errorCode: 'EnqueueFailed',
      })
    );
  }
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

  const signingKeyWrite: SigningKeyWrite = { kiloUserId, expected: input.expected };
  let createdForCleanup: { keyArn: string; publicKey: string } | null = null;
  let unregisteredKeyArn: string | undefined;
  const { created, updated, updatedAt } = await db
    .transaction(async tx => {
      await lockGitHubIdentityWrites(tx, kiloUserId);
      const row = await selectLockedSigningKeyRow(tx, signingKeyWrite);
      requireConnectedAuthorization(row);
      await enforceSigningKeyCreateRateLimit(kiloUserId);

      const createdKey = await createSigningKey(keyArn => {
        unregisteredKeyArn = keyArn;
      });
      createdForCleanup = createdKey;
      const createdAt = new Date().toISOString();
      const updatedRow = await applySigningKeyUpdate(tx, row, signingKeyWrite, {
        signing_key_encrypted: null,
        signing_key_kms_key_arn: createdKey.keyArn,
        signing_public_key: createdKey.publicKey,
        signing_key_updated_at: createdAt,
      });
      return { created: createdKey, updated: updatedRow, updatedAt: createdAt };
    })
    .catch(async error => {
      if (unregisteredKeyArn !== undefined) await retireUnusedKey(kiloUserId, unregisteredKeyArn);
      if (createdForCleanup !== null) await retireUnusedKey(kiloUserId, createdForCleanup.keyArn);
      if (error instanceof GitHubIdentityConflictError) {
        throw signingKeyDenied('connection_conflict');
      }
      throw error;
    });
  if (updated.retiredKmsKeyArn !== null) {
    await completeGitHubSigningKeyCleanup(updated.retiredKmsKeyArn);
  }
  return {
    authorizationId: updated.authorizationId,
    signingKeyVersion: updated.signingKeyVersion,
    publicKey: created.publicKey,
    updatedAt: normalizeTimestamp(updated.updatedAt) ?? updatedAt,
  };
}

export async function removeGitHubUserSigningKey(
  kiloUserId: string,
  input: RemoveUserSigningKeyInput
): Promise<{ authorizationId: string; signingKeyVersion: number }> {
  const updated = await updateUserSigningKey(
    { kiloUserId, expected: input.expected },
    {
      signing_key_encrypted: null,
      signing_key_kms_key_arn: null,
      signing_public_key: null,
      signing_key_updated_at: null,
    }
  );
  if (updated.retiredKmsKeyArn !== null) {
    await completeGitHubSigningKeyCleanup(updated.retiredKmsKeyArn);
  }
  return {
    authorizationId: updated.authorizationId,
    signingKeyVersion: updated.signingKeyVersion,
  };
}
