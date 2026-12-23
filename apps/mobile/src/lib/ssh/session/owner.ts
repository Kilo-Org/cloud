import { isProtectedDataAvailable } from '@/lib/protected-data';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';

/**
 * Tracks which authenticated account owns live native SSH sessions.
 *
 * Three distinct pieces of state live here:
 * - `activeAccountUserId`: the user currently signed into the app (updated on
 *   auth restore, sign-in, and sign-out).
 * - `preRuntimeOwnerState`: the persisted owner read from SecureStore before
 *   this JavaScript runtime ever overwrites {@link SSH_SESSION_OWNER_KEY}.
 *   Rehydration checks this value so an early `openSession()` by an incoming
 *   account cannot clobber the previous account's persisted owner before
 *   initial rehydration verifies surviving native sockets.
 * - `currentOwnerState`: the authoritative owner for this runtime, mirrored to
 *   SecureStore under {@link SSH_SESSION_OWNER_KEY} in FIFO order.
 */

type OwnerState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly userId: string | null };

let activeAccountUserId: string | null = null;
let preRuntimeOwnerState: OwnerState = { kind: 'unknown' };
let preRuntimeLoad: Promise<string | null> | null = null;
let currentOwnerState: OwnerState = { kind: 'unknown' };
let ownerMutationVersion = 0;
let mirrorTail: Promise<void> = Promise.resolve();

function normalizeUserId(userId: string | null | undefined): string | null {
  if (userId == null) {
    return null;
  }
  const trimmed = userId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readPreRuntimeState(): OwnerState {
  return preRuntimeOwnerState;
}

function readCurrentState(): OwnerState {
  return currentOwnerState;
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
  const next: Promise<void> = (async () => {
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

function ensurePreRuntimeOwnerLoaded(): Promise<string | null> {
  const existing = readPreRuntimeState();
  if (existing.kind === 'known') {
    return Promise.resolve(existing.userId);
  }
  if (preRuntimeLoad !== null) {
    return preRuntimeLoad;
  }
  if (!isProtectedDataAvailable()) {
    return Promise.resolve(null);
  }
  const load: Promise<string | null> = (async () => {
    try {
      // Loaded lazily: expo-secure-store binds a native module that throws at
      // load time in pure unit tests and builds without the keychain module.
      const SecureStore = await import('expo-secure-store');
      const raw = await SecureStore.getItemAsync(SSH_SESSION_OWNER_KEY);
      const latest = readPreRuntimeState();
      if (latest.kind === 'known') {
        return latest.userId;
      }
      const resolved = normalizeUserId(raw);
      preRuntimeOwnerState = { kind: 'known', userId: resolved };
      if (readCurrentState().kind === 'unknown') {
        currentOwnerState = { kind: 'known', userId: resolved };
      }
      return resolved;
    } catch {
      return null;
    } finally {
      preRuntimeLoad = null;
    }
  })();
  preRuntimeLoad = load;
  return load;
}

async function writeOwnerMirror(userId: string, version: number): Promise<void> {
  // Latch any pre-runtime persisted owner before overwriting the SecureStore
  // key so initial rehydration never mistakes a new account's write for the
  // owner of surviving pre-reload native sessions.
  await ensurePreRuntimeOwnerLoaded();
  if (version !== ownerMutationVersion || !isProtectedDataAvailable()) {
    return;
  }
  try {
    // Loaded lazily for the same native-module boundary as ensurePreRuntimeOwnerLoaded.
    const SecureStore = await import('expo-secure-store');
    if (version !== ownerMutationVersion || !isProtectedDataAvailable()) {
      return;
    }
    // If the pre-runtime read failed or was skipped, fail closed before
    // overwriting the SecureStore key so rehydration never treats this
    // runtime's write as the pre-runtime owner of surviving native sessions.
    if (readPreRuntimeState().kind === 'unknown') {
      preRuntimeOwnerState = { kind: 'known', userId: null };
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
    // Loaded lazily for the same native-module boundary as ensurePreRuntimeOwnerLoaded.
    const SecureStore = await import('expo-secure-store');
    await SecureStore.deleteItemAsync(SSH_SESSION_OWNER_KEY);
  } catch {
    // Best-effort cleanup; never blocks sign-out or session close.
  }
}

/**
 * Records `userId` as the owner of live native SSH sessions opened in this
 * runtime. Passing `null` or an empty value clears ownership instead.
 */
export function recordSshSessionOwner(userId: string | null | undefined): Promise<void> {
  const normalized = normalizeUserId(userId);
  if (normalized === null) {
    return clearSshSessionOwner();
  }
  ownerMutationVersion += 1;
  const version = ownerMutationVersion;
  currentOwnerState = { kind: 'known', userId: normalized };
  return chainMirror(() => writeOwnerMirror(normalized, version));
}

/**
 * Clears both the live and pre-runtime SSH session owner synchronously in
 * memory and deletes the durable mirror in FIFO order so an in-flight write can
 * never outlive a clear.
 */
export function clearSshSessionOwner(): Promise<void> {
  ownerMutationVersion += 1;
  preRuntimeOwnerState = { kind: 'known', userId: null };
  currentOwnerState = { kind: 'known', userId: null };
  return chainMirror(deleteOwnerMirror);
}

/**
 * Reads the pre-runtime persisted owner for initial native-registry
 * rehydration. Never returns an owner written later by `recordSshSessionOwner`
 * in this runtime, and fails closed (`null`) if absent, cleared, or unreadable.
 */
export function readPreRuntimeSshSessionOwner(): Promise<string | null> {
  return ensurePreRuntimeOwnerLoaded();
}

/**
 * Reads the current runtime's SSH session owner, falling back to the durable
 * SecureStore mirror on a fresh runtime before any local write or clear.
 */
export async function readSshSessionOwner(): Promise<string | null> {
  const initial = readCurrentState();
  if (initial.kind === 'known') {
    return initial.userId;
  }
  await mirrorTail;
  const afterMirror = readCurrentState();
  if (afterMirror.kind === 'known') {
    return afterMirror.userId;
  }
  return ensurePreRuntimeOwnerLoaded();
}
