/**
 * The account and scope the Android follow lifecycle reads from the keychain
 * (`session-follow.ts`), split out so a locked keychain reads as unavailable and
 * never as a sign-out. The shared scope reader owns identity, grant, and
 * protected-data classification for both platforms.
 */

import { type SessionRestoreScope } from '@/lib/glanceable/scope';

/** The stored-context reader a suite injects, so no keychain loads under test. */
type StoredContextReader = () => SessionRestoreScope;

let storedContextReader: StoredContextReader | null = null;

/** Test-only: replace the keychain read that supplies the stored scope. */
export function _setStoredContextReaderForTests(reader: StoredContextReader | null): void {
  storedContextReader = reader;
}

/**
 * The stored account and scope, read through the shared gated scope reader.
 * The injected reader remains a test seam for the follow lifecycle suites.
 * The keychain module loads lazily: this module's file is imported by the Home
 * widget register, whose suites never load a native store.
 */
export async function readStoredContext(): Promise<SessionRestoreScope> {
  if (storedContextReader !== null) {
    return storedContextReader();
  }
  try {
    const { readStoredSessionRestoreScope } = await import('@/lib/glanceable/scope');
    return await readStoredSessionRestoreScope();
  } catch {
    // The next foreground or push reads it again.
    return { kind: 'unreadable' };
  }
}
