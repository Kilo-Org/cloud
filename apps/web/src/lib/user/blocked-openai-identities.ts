import { createHmac } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import { and, eq, sql } from 'drizzle-orm';
import { blocked_openai_identities, user_auth_provider } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { DeletionHmacError, readDeletionHmacKey } from './deletion-queue/deletion-hmac';

// Keep the original failure until we know whether the account has an identity to reserve.
// Only unavailable credentials are retryable; malformed keys need operator attention.
export type PreparedOpenAiIdentityHasher =
  | ((providerAccountId: string) => string)
  | DeletionHmacError;

// Resolve the secret before taking locks, but hash the actual identities under the account lock.
export async function prepareOpenAiIdentityHasher(): Promise<PreparedOpenAiIdentityHasher> {
  try {
    const key = await readDeletionHmacKey();
    return id => createHmac('sha256', key).update(`blocked-openai:${id}`).digest('hex');
  } catch (error) {
    if (!(error instanceof DeletionHmacError)) throw error;
    captureException(error, { tags: { source: 'blocked-openai-identities' } });
    return error;
  }
}

// Serialize the handoff from the unique live provider row to its tombstone.
// Read the tombstone in a separate statement after any concurrent erasure commits.
async function lockIdentity(tx: DrizzleTransaction, hmac: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${hmac}, 0))`);
}

/** Whether the identity is reserved for a different account than `kiloUserId`, null at signup. */
export async function isBlockedOpenAiIdentity(
  hmac: string,
  kiloUserId: string | null,
  tx?: DrizzleTransaction
) {
  if (tx) await lockIdentity(tx, hmac);
  const [match] = await (tx ?? db)
    .select({
      reservationId: blocked_openai_identities.reservation_id,
      ownerId: blocked_openai_identities.kilo_user_id,
    })
    .from(blocked_openai_identities)
    .where(eq(blocked_openai_identities.provider_account_hmac, hmac));
  if (!match || (kiloUserId !== null && match.ownerId === kiloUserId)) return false;
  console.info(
    JSON.stringify({
      event: 'auth.chatgpt_reservation_enforced',
      operation: kiloUserId === null ? 'signup' : 'link',
      reservationId: match.reservationId,
    })
  );
  return true;
}

/**
 * Reserves the account's linked ChatGPT identities for that account. Call it with the account
 * locked and before deleting the provider rows: a concurrent link holds the identity lock while it
 * waits on the unique provider row, so taking the lock after the delete would deadlock.
 */
export async function reserveOpenAiIdentities(
  tx: DrizzleTransaction,
  kiloUserId: string,
  hashIdentity: PreparedOpenAiIdentityHasher | null
) {
  const identities = await tx
    .select({ id: user_auth_provider.provider_account_id })
    .from(user_auth_provider)
    .where(
      and(
        eq(user_auth_provider.kilo_user_id, kiloUserId),
        eq(user_auth_provider.provider, 'openai')
      )
    );
  for (const identity of identities) {
    if (!hashIdentity) throw new Error('OpenAI identity hasher was not prepared');
    if (hashIdentity instanceof DeletionHmacError) throw hashIdentity;
    const hmac = hashIdentity(identity.id);
    await lockIdentity(tx, hmac);
    await tx
      .insert(blocked_openai_identities)
      .values({ provider_account_hmac: hmac, kilo_user_id: kiloUserId })
      .onConflictDoNothing();
  }
}

/**
 * Throws when the account's ChatGPT identity could not be reserved. Call it before work that a
 * failure inside the transaction cannot undo, such as a UTS hold.
 */
export async function assertOpenAiIdentitiesReservable(
  kiloUserId: string,
  hashIdentity: PreparedOpenAiIdentityHasher | null
) {
  if (!(hashIdentity instanceof DeletionHmacError)) return;
  const [linked] = await db
    .select({ id: user_auth_provider.provider_account_id })
    .from(user_auth_provider)
    .where(
      and(
        eq(user_auth_provider.kilo_user_id, kiloUserId),
        eq(user_auth_provider.provider, 'openai')
      )
    )
    .limit(1);
  if (linked) throw hashIdentity;
}

/** Reserves every ChatGPT identity the account has or had, without keeping a user reference. */
export async function reserveDeletedOpenAiIdentities(
  tx: DrizzleTransaction,
  kiloUserId: string,
  hashIdentity: PreparedOpenAiIdentityHasher | null
) {
  await reserveOpenAiIdentities(tx, kiloUserId, hashIdentity);
  await tx
    .update(blocked_openai_identities)
    .set({ kilo_user_id: null })
    .where(eq(blocked_openai_identities.kilo_user_id, kiloUserId));
}
