import { pushRegistrationVersionMatchesSql } from '@kilocode/db';
import type { WorkerDb } from '@kilocode/db/client';
import { user_push_tokens } from '@kilocode/db/schema';
import { and, eq, or } from 'drizzle-orm';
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

const STALE_DELETE_CHUNK_SIZE = 100;

type VersionedRegistration = {
  token: string;
  registrationId: string;
  registrationUpdatedAt: string;
};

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
  let skippedUnversioned = 0;
  const versioned: VersionedRegistration[] = [];
  for (const registration of registrations) {
    if (
      registration.registrationId === undefined ||
      registration.registrationUpdatedAt === undefined
    ) {
      skippedUnversioned += 1;
      continue;
    }
    versioned.push({
      token: registration.token,
      registrationId: registration.registrationId,
      registrationUpdatedAt: registration.registrationUpdatedAt,
    });
  }

  let deleted = 0;
  for (let start = 0; start < versioned.length; start += STALE_DELETE_CHUNK_SIZE) {
    const chunk = versioned.slice(start, start + STALE_DELETE_CHUNK_SIZE);
    const predicates = chunk.map(registration =>
      and(
        eq(user_push_tokens.id, registration.registrationId),
        eq(user_push_tokens.token, registration.token),
        pushRegistrationVersionMatchesSql(registration.registrationUpdatedAt)
      )
    );
    // Bounded batches: each chunk is one DELETE matching every registration's own observed version.
    // eslint-disable-next-line no-await-in-loop -- chunked bounded deletes
    await db.delete(user_push_tokens).where(or(...predicates));
    deleted += chunk.length;
  }
  return { deleted, skippedUnversioned };
}
