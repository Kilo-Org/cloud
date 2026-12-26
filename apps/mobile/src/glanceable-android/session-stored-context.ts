import { readSignedInScope } from '@/lib/glanceable/scope';
import { isProtectedDataAvailable } from '@/lib/protected-data';

/**
 * The account and scope the Android follow lifecycle reads from the keychain
 * (`session-follow.ts`), split out so a locked keychain reads as unavailable and
 * never as a sign-out.
 */

/** One followed session's scope. */
type StoredSessionScope = { userId: string; organizationId: string | null };

/**
 * The stored scope: the account and organization, `null` when no account is
 * signed in, or `'unavailable'` when the keychain could not be read (a locked
 * device, a headless start before unlock). Only a signed-out read may end the
 * follows: an unreadable keychain is not a sign-out.
 */
export type StoredContext = StoredSessionScope | null | 'unavailable';

/** The stored-context reader a suite injects, so no keychain loads under test. */
type StoredContextReader = () => StoredContext;

let storedContextReader: StoredContextReader | null = null;

/** Test-only: replace the keychain read that supplies the stored scope. */
export function _setStoredContextReaderForTests(reader: StoredContextReader | null): void {
  storedContextReader = reader;
}

/**
 * The stored account and scope, as the iOS adoption reads them. The shared
 * gated scope reader resolves the account through the widget scope store, and
 * the stored grant proves whether the device is signed out: a missing identity
 * hint with a stored or unreadable grant, or an unreadable read, keeps the
 * cards until a later pass can answer. The store loads lazily: this module's
 * file is imported by the Home widget register, whose suites never load a
 * native store.
 */
export async function readStoredContext(): Promise<StoredContext> {
  if (storedContextReader !== null) {
    return storedContextReader();
  }
  try {
    const [scope, grant] = await Promise.all([
      readSignedInScope(),
      // Lazy: the grant store loads `expo-secure-store`, which widget suites must not import.
      import('@/lib/auth/uts-session').then(({ hasStoredMobileGrant }) => hasStoredMobileGrant()),
    ]);
    if (scope.status === 'unavailable') {
      return 'unavailable';
    }
    if (scope.status === 'absent') {
      return grant === false ? null : 'unavailable';
    }
    if (grant === false) {
      return null;
    }
    if (grant === undefined && isProtectedDataAvailable()) {
      return 'unavailable';
    }
    return { userId: scope.userId, organizationId: scope.organizationId };
  } catch {
    // The next foreground or push reads it again.
    return 'unavailable';
  }
}
