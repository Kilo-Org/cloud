import 'server-only';

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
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
type SigningKeyRow = typeof user_github_app_tokens.$inferSelect;

type SigningKeyClaim = {
  kiloUserId: string;
  authorizationId: string;
  expectedVersion: number;
  token: string;
};

const SIGNING_KEY_CLAIM_TTL_MS = 2 * 60 * 1000;

function hasActiveSigningKeyClaim(row: SigningKeyRow): boolean {
  return (
    row.signing_key_claim_id !== null &&
    row.signing_key_claim_expires_at !== null &&
    new Date(row.signing_key_claim_expires_at).getTime() > Date.now()
  );
}

async function selectLockedSigningKeyRow(
  tx: DrizzleConnection,
  input: SigningKeyWrite
): Promise<SigningKeyRow> {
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
  row: SigningKeyRow,
  expectedVersion: number,
  nextVersion: number,
  update: SigningKeyUpdate,
  claimToken?: string
): Promise<SigningKeyUpdateResult> {
  if (update.signing_key_encrypted !== null) {
    throw new Error('private key upload is no longer supported');
  }
  const [updated] = await tx
    .update(user_github_app_tokens)
    .set({
      ...update,
      signing_key_version: nextVersion,
      signing_key_claim_id: null,
      signing_key_claim_expires_at: null,
      updated_at: new Date().toISOString(),
    })
    .where(
      and(
        eq(user_github_app_tokens.id, row.id),
        eq(user_github_app_tokens.signing_key_version, expectedVersion),
        claimToken === undefined
          ? undefined
          : eq(user_github_app_tokens.signing_key_claim_id, claimToken)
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
      return applySigningKeyUpdate(
        tx,
        row,
        input.expected.signingKeyVersion,
        input.expected.signingKeyVersion + 1,
        update
      );
    });
  } catch (error) {
    if (error instanceof GitHubIdentityConflictError) {
      throw signingKeyDenied('connection_conflict');
    }
    throw error;
  }
}

/**
 * Reserves a short-lived generation claim in a short transaction so concurrent
 * requests for the same revision cannot both create a KMS key. The claim leaves
 * the stored key and its committed revision untouched until the KMS response is
 * persisted. An expired claim can be taken over by a later request.
 */
async function claimSigningKeyGeneration(input: SigningKeyWrite): Promise<SigningKeyClaim> {
  try {
    return await db.transaction(async tx => {
      await lockGitHubIdentityWrites(tx, input.kiloUserId);
      const row = await selectLockedSigningKeyRow(tx, input);
      requireConnectedAuthorization(row);
      if (hasActiveSigningKeyClaim(row)) {
        throw signingKeyDenied('connection_conflict');
      }
      const now = Date.now();
      const token = crypto.randomUUID();
      const [claimed] = await tx
        .update(user_github_app_tokens)
        .set({
          signing_key_claim_id: token,
          signing_key_claim_expires_at: new Date(now + SIGNING_KEY_CLAIM_TTL_MS).toISOString(),
          updated_at: new Date(now).toISOString(),
        })
        .where(
          and(
            eq(user_github_app_tokens.id, row.id),
            eq(user_github_app_tokens.signing_key_version, input.expected.signingKeyVersion)
          )
        )
        .returning({ id: user_github_app_tokens.id });
      if (!claimed) throw signingKeyDenied('connection_conflict');
      return {
        kiloUserId: input.kiloUserId,
        authorizationId: row.id,
        expectedVersion: input.expected.signingKeyVersion,
        token,
      };
    });
  } catch (error) {
    if (error instanceof GitHubIdentityConflictError) {
      throw signingKeyDenied('connection_conflict');
    }
    throw error;
  }
}

/**
 * Releases a claim that never stored its key without changing the committed
 * revision. Matching the claim token keeps a later claim or a committed key
 * untouched when this transaction's acknowledgement or release is delayed.
 */
async function releaseSigningKeyClaim(claim: SigningKeyClaim): Promise<void> {
  try {
    await db.transaction(async tx => {
      await lockGitHubIdentityWrites(tx, claim.kiloUserId);
      await tx
        .update(user_github_app_tokens)
        .set({
          signing_key_claim_id: null,
          signing_key_claim_expires_at: null,
          updated_at: new Date().toISOString(),
        })
        .where(
          and(
            eq(user_github_app_tokens.id, claim.authorizationId),
            eq(user_github_app_tokens.signing_key_version, claim.expectedVersion),
            eq(user_github_app_tokens.signing_key_claim_id, claim.token)
          )
        );
    });
  } catch {
    logExceptInTest(
      JSON.stringify({
        event: 'github_user_signing_key_claim_release_failed',
        errorCode: 'ReleaseFailed',
      })
    );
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
  // Reject stale, in-flight or disconnected requests before consuming the create budget.
  const preflightRow = await selectLockedSigningKeyRow(db, signingKeyWrite);
  requireConnectedAuthorization(preflightRow);
  if (hasActiveSigningKeyClaim(preflightRow)) {
    throw signingKeyDenied('connection_conflict');
  }
  await enforceSigningKeyCreateRateLimit(kiloUserId);
  const claim = await claimSigningKeyGeneration(signingKeyWrite);

  let createdForCleanup: { keyArn: string; publicKey: string } | null = null;
  let unregisteredKeyArn: string | undefined;

  const outcome = await (async (): Promise<{
    created: { keyArn: string; publicKey: string };
    updated: SigningKeyUpdateResult;
    updatedAt: string;
  }> => {
    try {
      const created = await createSigningKey(keyArn => {
        unregisteredKeyArn = keyArn;
      });
      createdForCleanup = created;
      const updatedAt = new Date().toISOString();
      const updated = await db.transaction(async tx => {
        await lockGitHubIdentityWrites(tx, kiloUserId);
        const row = await selectLockedSigningKeyRow(tx, {
          kiloUserId,
          expected: {
            authorizationId: claim.authorizationId,
            signingKeyVersion: claim.expectedVersion,
          },
        });
        requireConnectedAuthorization(row);
        return applySigningKeyUpdate(
          tx,
          row,
          claim.expectedVersion,
          claim.expectedVersion + 1,
          {
            signing_key_encrypted: null,
            signing_key_kms_key_arn: created.keyArn,
            signing_public_key: created.publicKey,
            signing_key_updated_at: updatedAt,
          },
          claim.token
        );
      });
      return { created, updated, updatedAt };
    } catch (error) {
      await releaseSigningKeyClaim(claim);
      if (unregisteredKeyArn !== undefined) await retireUnusedKey(kiloUserId, unregisteredKeyArn);
      if (createdForCleanup !== null) await retireUnusedKey(kiloUserId, createdForCleanup.keyArn);
      if (error instanceof GitHubIdentityConflictError) {
        throw signingKeyDenied('connection_conflict');
      }
      throw error;
    }
  })();

  if (outcome.updated.retiredKmsKeyArn !== null) {
    await completeGitHubSigningKeyCleanup(outcome.updated.retiredKmsKeyArn);
  }
  return {
    authorizationId: outcome.updated.authorizationId,
    signingKeyVersion: outcome.updated.signingKeyVersion,
    publicKey: outcome.created.publicKey,
    updatedAt: normalizeTimestamp(outcome.updated.updatedAt) ?? outcome.updatedAt,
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
