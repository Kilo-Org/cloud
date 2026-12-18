import { createHmac } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import { and, eq, sql } from 'drizzle-orm';
import { blocked_openai_identities, user_auth_provider, type User } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { DeletionHmacError, readDeletionHmacKey } from './deletion-queue/deletion-hmac';

export type OpenAiIdentityHasher = (providerAccountId: string) => string;

// Only a missing reservation hasher should roll preflight back for a retry.
// Other deletion HMAC errors belong to the worker's normal failure handling.
export class OpenAiReservationUnavailableError extends Error {
  constructor() {
    super('OpenAI identity reservation unavailable');
    this.name = 'OpenAiReservationUnavailableError';
  }
}

// Resolve the secret before taking locks, but hash the actual identities under the account lock.
export async function prepareOpenAiIdentityHasher(): Promise<OpenAiIdentityHasher | null> {
  try {
    const key = await readDeletionHmacKey();
    return id => createHmac('sha256', key).update(`blocked-openai:${id}`).digest('hex');
  } catch (error) {
    if (!(error instanceof DeletionHmacError)) throw error;
    captureException(error, { tags: { source: 'blocked-openai-identities' } });
    return null;
  }
}

// Serialize the handoff from the unique live provider row to its tombstone.
// Read the tombstone in a separate statement after any concurrent erasure commits.
async function lockIdentity(tx: DrizzleTransaction, hmac: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${hmac}, 0))`);
}

export async function isBlockedOpenAiIdentity(
  hmac: string,
  operation: 'signup' | 'link',
  tx?: DrizzleTransaction
) {
  if (tx) await lockIdentity(tx, hmac);
  const [match] = await (tx ?? db)
    .select({ reservationId: blocked_openai_identities.reservation_id })
    .from(blocked_openai_identities)
    .where(eq(blocked_openai_identities.provider_account_hmac, hmac));
  if (!match) return false;
  console.info(
    JSON.stringify({
      event: 'auth.chatgpt_reservation_enforced',
      operation,
      reservationId: match.reservationId,
    })
  );
  return true;
}

/** Called with the account locked, before deletion replaces the original block reason. */
export async function reserveBlockedOpenAiIdentities(
  tx: DrizzleTransaction,
  user: Pick<User, 'id' | 'blocked_at' | 'blocked_reason'>,
  hashIdentity: OpenAiIdentityHasher | null
) {
  if (!isBlockedAccount(user) || isGoneOrDeletingBlockedReason(user.blocked_reason)) return;

  const identities = await tx
    .select({ id: user_auth_provider.provider_account_id })
    .from(user_auth_provider)
    .where(
      and(eq(user_auth_provider.kilo_user_id, user.id), eq(user_auth_provider.provider, 'openai'))
    );
  for (const identity of identities) {
    if (!hashIdentity) throw new OpenAiReservationUnavailableError();
    const hmac = hashIdentity(identity.id);
    await lockIdentity(tx, hmac);
    await tx
      .insert(blocked_openai_identities)
      .values({ provider_account_hmac: hmac })
      .onConflictDoNothing();
  }
}
