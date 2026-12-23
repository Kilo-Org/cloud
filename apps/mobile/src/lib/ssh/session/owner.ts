import { isProtectedDataAvailable } from '@/lib/protected-data';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';

/**
 * Tracks which authenticated account owns live native SSH sessions.
 *
 * Two distinct values live here:
 * - `activeAccountUserId`: the user currently signed into the app (updated on
 *   auth restore, sign-in, and sign-out).
 * - `ownerState`: the account that owns the currently open native SSH sessions,
 *   mirrored to SecureStore under {@link SSH_SESSION_OWNER_KEY} so a reloaded
 *   JavaScript runtime against a kept-alive native process can verify ownership
 *   before adopting surviving sockets. Missing or mismatched ownership always
 *   fails closed.
 */

type OwnerState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly userId: string | null };

let activeAccountUserId: string | null = null;
let ownerState: OwnerState = { kind: 'unknown' };
let ownerMutationVersion = 0;
let mirrorTail: Promise<void> = Promise.resolve();

function normalizeUserId(userId: string | null | undefined): string | null {
  if (userId == null) {
    return null;
  }
  const trimmed = userId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOwnerState(): OwnerState {
  return ownerState;
}

/** Updates the currently signed-in account id used to stamp new SSH sessions. */
export function setActiveSshAccountUserId(userId: string | null | undefined): void {
  activeAccountUserId = normalizeUserId(userId);
}

/** Returns the currently signed-in account id, or `null` when signed out. */
export function getActiveSshAccountUserId(): string | null {
  return activeAccountUserId;
}

function chainMirror(operation: () => Promise<void>): Promise<void> {
  const previous = mirrorTail;
  const next = (async () => {
    try {
      await previous;
    } catch {
      // Prior mirror errors never block subsequent operations.
    }
    try {
      await operation();
    } catch {
      // Mirror operations are best-effort.
    }
  })();
  mirrorTail = next;
  return next;
}

async function writeOwnerMirror(userId: string, version: number): Promise<void> {
  if (version !== ownerMutationVersion || !isProtectedDataAvailable()) {
    return;
  }
  try {
    // Loaded lazily: expo-secure-store binds a native module that throws at
    // load time in pure unit tests and builds without the keychain module.
    const SecureStore = await import('expo-secure-store');
    if (version !== ownerMutationVersion || !isProtectedDataAvailable()) {
      return;
    }
    await SecureStore.setItemAsync(SSH_SESSION_OWNER_KEY, userId);
  } catch {
    // Best-effort durable mirror; in-memory state remains authoritative for
    // this runtime and a missing mirror fails closed on a later reload.
  }
}

async function deleteOwnerMirror(): Promise<void> {
  if (!isProtectedDataAvailable()) {
    return;
  }
  try {
    // Loaded lazily for the same native-module boundary as writeOwnerMirror.
    const SecureStore = await import('expo-secure-store');
    await SecureStore.deleteItemAsync(SSH_SESSION_OWNER_KEY);
  } catch {
    // Best-effort cleanup; never blocks sign-out or session close.
  }
}

/**
 * Records `userId` as the owner of live native SSH sessions. Passing `null` or
 * an empty value clears ownership instead.
 */
export function recordSshSessionOwner(userId: string | null | undefined): Promise<void> {
  const normalized = normalizeUserId(userId);
  if (normalized === null) {
    return clearSshSessionOwner();
  }
  ownerMutationVersion += 1;
  const version = ownerMutationVersion;
  ownerState = { kind: 'known', userId: normalized };
  return chainMirror(() => writeOwnerMirror(normalized, version));
}

/**
 * Clears the live SSH session owner synchronously in memory and deletes its
 * durable mirror in FIFO order so an in-flight write can never outlive a clear.
 */
export function clearSshSessionOwner(): Promise<void> {
  ownerMutationVersion += 1;
  ownerState = { kind: 'known', userId: null };
  return chainMirror(deleteOwnerMirror);
}

/**
 * Reads the owner of any surviving native SSH sessions. In-memory state is
 * authoritative within a runtime; on a fresh runtime after reload, reads the
 * durable SecureStore mirror and fails closed (`null`) if absent or unreadable.
 */
export async function readSshSessionOwner(): Promise<string | null> {
  const initial = readOwnerState();
  if (initial.kind === 'known') {
    return initial.userId;
  }
  await mirrorTail;
  const afterMirror = readOwnerState();
  if (afterMirror.kind === 'known') {
    return afterMirror.userId;
  }
  if (!isProtectedDataAvailable()) {
    return null;
  }
  const version = ownerMutationVersion;
  try {
    // Loaded lazily for the same native-module boundary as writeOwnerMirror.
    const SecureStore = await import('expo-secure-store');
    const raw = await SecureStore.getItemAsync(SSH_SESSION_OWNER_KEY);
    if (version !== ownerMutationVersion) {
      const latest = readOwnerState();
      return latest.kind === 'known' ? latest.userId : null;
    }
    const resolved = normalizeUserId(raw);
    ownerState = { kind: 'known', userId: resolved };
    return resolved;
  } catch {
    return null;
  }
}
