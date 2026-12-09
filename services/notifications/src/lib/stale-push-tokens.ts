import type { WorkerDb } from '@kilocode/db/client';
import { user_push_tokens } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import type { TicketTokenPair } from './expo-push';

/**
 * The exact registration version a stale observation was made against: the
 * row id plus its `updated_at` as epoch text (the same spelling the web
 * registration procedures compare). A pair without a version predates
 * versioned cleanup and is never deleted by token alone.
 */
export type StalePushRegistration = Pick<
  TicketTokenPair,
  'token' | 'registrationId' | 'registrationUpdatedAt'
>;

/**
 * Deletes only the exact registration versions Expo reported stale. A token
 * string can be re-registered (a newer row version, possibly another
 * account's) between the send and the delayed receipt check, so deleting by
 * token alone could erase that live registration. Unversioned pairs are
 * skipped and counted: the next send observes the token stale again with a
 * version attached.
 */
export async function deleteStalePushRegistrations(
  db: WorkerDb,
  registrations: readonly StalePushRegistration[]
): Promise<{ deleted: number; skippedUnversioned: number }> {
  let deleted = 0;
  let skippedUnversioned = 0;
  for (const registration of registrations) {
    if (
      registration.registrationId === undefined ||
      registration.registrationUpdatedAt === undefined
    ) {
      skippedUnversioned += 1;
      continue;
    }
    // One bounded delete per stale registration: receipt batches are small,
    // and each row must match its own observed version.
    // eslint-disable-next-line no-await-in-loop -- sequential versioned deletes
    await db
      .delete(user_push_tokens)
      .where(
        and(
          eq(user_push_tokens.id, registration.registrationId),
          eq(user_push_tokens.token, registration.token),
          sql`extract(epoch from ${user_push_tokens.updated_at})::text = ${registration.registrationUpdatedAt}`
        )
      );
    deleted += 1;
  }
  return { deleted, skippedUnversioned };
}
