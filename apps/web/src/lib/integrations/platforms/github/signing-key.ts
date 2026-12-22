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
import {
  githubUserSigningKeyGenerationLockRedisKey,
  githubUserSigningKeyGenerationRateLimitRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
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
  | 'generation_in_progress'
  | 'feature_disabled'
  | 'key_service_unavailable'
  | 'rate_limited';

export const SIGNING_KEY_GENERATION_RATE_LIMIT = 5;
export const SIGNING_KEY_GENERATION_RATE_LIMIT_WINDOW_SECONDS = 3600;

const SIGNING_KEY_GENERATION_LEASE_TTL_MS = 60_000;
const SIGNING_KEY_GENERATION_LEASE_RENEW_MS = 20_000;

const RELEASE_SIGNING_KEY_GENERATION_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const RENEW_SIGNING_KEY_GENERATION_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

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
 * Entered before KMS work for one user, so concurrent requests do not create
 * duplicate keys or consume quota. Held in Redis rather than a database
 * transaction so no connection or identity lock spans the KMS calls.
 */
async function acquireSigningKeyGenerationLease(kiloUserId: string): Promise<string> {
  const token = crypto.randomUUID();
  try {
    const redis = await getRedisClient();
    const result = await redis.set(githubUserSigningKeyGenerationLockRedisKey(kiloUserId), token, {
      nx: true,
      px: SIGNING_KEY_GENERATION_LEASE_TTL_MS,
    });
    if (result === null) throw signingKeyDenied('generation_in_progress');
    if (result !== 'OK') throw new Error('invalid redis reply');
    return token;
  } catch (error) {
    if (error instanceof GitHubSigningKeyError) throw error;
    // A timed-out SET may still have applied with this token; release it only if
    // this token owns the key so an immediate retry is not blocked by a stale lease.
    await releaseSigningKeyGenerationLease(kiloUserId, token);
    throw signingKeyDenied('key_service_unavailable');
  }
}

async function releaseSigningKeyGenerationLease(kiloUserId: string, token: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.eval(
      RELEASE_SIGNING_KEY_GENERATION_LEASE_SCRIPT,
      [githubUserSigningKeyGenerationLockRedisKey(kiloUserId)],
      [token]
    );
  } catch {
    logExceptInTest(JSON.stringify({ event: 'github_user_signing_key_lease_release_failed' }));
  }
}

async function renewSigningKeyGenerationLease(kiloUserId: string, token: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    const renewed = await redis.eval(
      RENEW_SIGNING_KEY_GENERATION_LEASE_SCRIPT,
      [githubUserSigningKeyGenerationLockRedisKey(kiloUserId)],
      [token, String(SIGNING_KEY_GENERATION_LEASE_TTL_MS)]
    );
    if (Number(renewed) !== 1) {
      logExceptInTest(JSON.stringify({ event: 'github_user_signing_key_lease_lost' }));
    }
  } catch {
    logExceptInTest(JSON.stringify({ event: 'github_user_signing_key_lease_renewal_failed' }));
  }
}

/**
 * Claims one unit of the per-user KMS key generation quota. The counter is
 * keyed by user and window, so rotating or removing does not reset it. Fails
 * closed before CreateKey when Redis is unavailable or replies invalidly.
 * INCR and EXPIRE run in one transaction so a counted request never leaves a
 * TTL-less bucket behind.
 */
async function claimSigningKeyGenerationQuota(kiloUserId: string): Promise<void> {
  try {
    const windowMs = SIGNING_KEY_GENERATION_RATE_LIMIT_WINDOW_SECONDS * 1000;
    const bucket = Math.floor(Date.now() / windowMs);
    const key = githubUserSigningKeyGenerationRateLimitRedisKey(kiloUserId, bucket);
    const redis = await getRedisClient();
    const result = await redis
      .multi()
      .incr(key)
      .expire(key, SIGNING_KEY_GENERATION_RATE_LIMIT_WINDOW_SECONDS * 2)
      .exec();
    const count = Array.isArray(result) ? result[0] : undefined;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error('invalid redis reply');
    }
    if (count > SIGNING_KEY_GENERATION_RATE_LIMIT) {
      throw signingKeyDenied('rate_limited');
    }
  } catch (error) {
    if (error instanceof GitHubSigningKeyError) throw error;
    throw signingKeyDenied('key_service_unavailable');
  }
}

function requireExpectedSigningKeyRow(
  row: typeof user_github_app_tokens.$inferSelect | undefined,
  expected: SigningKeyWrite['expected']
): asserts row is typeof user_github_app_tokens.$inferSelect {
  if (!row || row.id !== expected.authorizationId) {
    throw signingKeyDenied('connection_conflict');
  }
  if (row.signing_key_version !== expected.signingKeyVersion) {
    throw signingKeyDenied('connection_conflict');
  }
}

/** Rejects stale, disconnected or forbidden requests before any Redis or KMS work. */
async function precheckSigningKeyWrite(input: SigningKeyWrite): Promise<void> {
  const [row] = await db
    .select()
    .from(user_github_app_tokens)
    .where(
      and(
        eq(user_github_app_tokens.kilo_user_id, input.kiloUserId),
        eq(user_github_app_tokens.github_app_type, 'standard')
      )
    )
    .limit(1);
  requireExpectedSigningKeyRow(row, input.expected);
  requireConnectedAuthorization(row);
}

type SigningKeyUpdate = {
  signing_key_encrypted: string | null;
  signing_key_kms_key_arn: string | null;
  signing_public_key: string | null;
  signing_key_updated_at: string | null;
};

/**
 * Runs one signing-key write under the identity write lock and the dedicated
 * `signing_key_version` revision. It never reads or writes
 * `credential_version`: an OAuth refresh that commits while this transaction
 * waits must keep its rotated token. A retired KMS key ARN is recorded in the
 * cleanup outbox in the same transaction as the row change.
 */
async function updateUserSigningKey(
  input: SigningKeyWrite,
  buildUpdate: (row: typeof user_github_app_tokens.$inferSelect) => SigningKeyUpdate,
  options: { requireConnected?: boolean } = {}
): Promise<{
  authorizationId: string;
  signingKeyVersion: number;
  publicKey: string | null;
  updatedAt: string | null;
  retiredKmsKeyArn: string | null;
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
      requireExpectedSigningKeyRow(row, input.expected);
      if (options.requireConnected) requireConnectedAuthorization(row);

      const update = buildUpdate(row);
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
  await precheckSigningKeyWrite({ kiloUserId, expected: input.expected });

  let created: { keyArn: string; publicKey: string } | undefined;
  let unregisteredKeyArn: string | undefined;
  const updatedAt = new Date().toISOString();
  let completed: {
    authorizationId: string;
    signingKeyVersion: number;
    publicKey: string;
    updatedAt: string | null;
    retiredKmsKeyArn: string | null;
  };
  try {
    const leaseToken = await acquireSigningKeyGenerationLease(kiloUserId);
    const renewal = setInterval(() => {
      void renewSigningKeyGenerationLease(kiloUserId, leaseToken);
    }, SIGNING_KEY_GENERATION_LEASE_RENEW_MS);
    try {
      await precheckSigningKeyWrite({ kiloUserId, expected: input.expected });
      await claimSigningKeyGenerationQuota(kiloUserId);

      try {
        created = await getGitHubSigningKeyManager().createKey();
      } catch (error) {
        logExceptInTest(
          JSON.stringify({
            event: 'github_user_signing_key_kms_failed',
            reason: error instanceof GitHubSigningKeyKmsError ? error.code : 'KmsUnavailable',
          })
        );
        if (error instanceof GitHubSigningKeyKmsError && error.unregisteredKeyArn !== undefined) {
          unregisteredKeyArn = error.unregisteredKeyArn;
        }
        throw signingKeyDenied('key_service_unavailable');
      }

      const generated = created;
      const updated = await updateUserSigningKey(
        { kiloUserId, expected: input.expected },
        () => ({
          signing_key_encrypted: null,
          signing_key_kms_key_arn: generated.keyArn,
          signing_public_key: generated.publicKey,
          signing_key_updated_at: updatedAt,
        }),
        { requireConnected: true }
      );
      completed = {
        authorizationId: updated.authorizationId,
        signingKeyVersion: updated.signingKeyVersion,
        publicKey: updated.publicKey ?? generated.publicKey,
        updatedAt: updated.updatedAt,
        retiredKmsKeyArn: updated.retiredKmsKeyArn,
      };
    } finally {
      clearInterval(renewal);
      await releaseSigningKeyGenerationLease(kiloUserId, leaseToken);
    }
  } catch (error) {
    if (created !== undefined) {
      await retireUnusedKey(kiloUserId, created.keyArn);
    } else if (unregisteredKeyArn !== undefined) {
      await retireUnusedKey(kiloUserId, unregisteredKeyArn);
    }
    if (error instanceof GitHubIdentityConflictError) {
      throw signingKeyDenied('connection_conflict');
    }
    throw error;
  }
  if (completed.retiredKmsKeyArn !== null) {
    await completeGitHubSigningKeyCleanup(completed.retiredKmsKeyArn);
  }
  return {
    authorizationId: completed.authorizationId,
    signingKeyVersion: completed.signingKeyVersion,
    publicKey: completed.publicKey,
    updatedAt: normalizeTimestamp(completed.updatedAt) ?? updatedAt,
  };
}

export async function removeGitHubUserSigningKey(
  kiloUserId: string,
  input: RemoveUserSigningKeyInput
): Promise<{ authorizationId: string; signingKeyVersion: number }> {
  const updated = await updateUserSigningKey({ kiloUserId, expected: input.expected }, () => ({
    signing_key_encrypted: null,
    signing_key_kms_key_arn: null,
    signing_public_key: null,
    signing_key_updated_at: null,
  }));
  if (updated.retiredKmsKeyArn !== null) {
    await completeGitHubSigningKeyCleanup(updated.retiredKmsKeyArn);
  }
  return {
    authorizationId: updated.authorizationId,
    signingKeyVersion: updated.signingKeyVersion,
  };
}
