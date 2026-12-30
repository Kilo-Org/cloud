import { isProtectedDataAvailable } from '@/lib/protected-data';
import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';

/**
 * Tracks which authenticated account owns live native SSH sessions.
 *
 * - `activeAccountUserId`: the user currently signed into the app.
 * - `preRuntimeOwnerState`: the persisted owner read from SecureStore before
 *   this JavaScript runtime ever overwrites {@link SSH_SESSION_OWNER_KEY}.
 * - `preRuntimeVerified`: stays `false` until initial rehydration finishes
 *   verifying or disconnecting pre-runtime native sessions (or an explicit
 *   account-boundary clear runs). While `false`, new-account writes to
 *   {@link SSH_SESSION_OWNER_KEY} are deferred in memory so a crash/reload
 *   before rehydration completes can never relabel another account's surviving
 *   native sockets.
 * - `currentOwnerState`: the authoritative owner for this runtime, mirrored to
 *   SecureStore once `preRuntimeVerified` is `true` (or when the pre-runtime
 *   owner already matches `userId`).
 */

type OwnerState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly userId: string | null };

let activeAccountUserId: string | null = null;
let preRuntimeOwnerState: OwnerState = { kind: 'unknown' };
let persistedOwnerState: OwnerState = { kind: 'unknown' };
let preRuntimeLoad: Promise<string | null> | null = null;
let preRuntimeVerified = false;
let currentOwnerState: OwnerState = { kind: 'unknown' };
let ownerMutationVersion = 0;
let clearGeneration = 0;
let verifiedClearGeneration = 0;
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

function isPreRuntimeVerified(): boolean {
  return preRuntimeVerified;
}

/**
 * Claims the latest clear generation for a verification pass. A pass started
 * before the current clear (or any call without a known generation while a
 * clear is still pending) cannot verify ownership, so an account switch cannot
 * publish an incoming owner while a prior teardown is unverified.
 */
function claimOwnerVerification(expectedClearGeneration?: number): boolean {
  if (expectedClearGeneration === undefined) {
    return verifiedClearGeneration === clearGeneration;
  }
  if (expectedClearGeneration !== clearGeneration) {
    return false;
  }
  verifiedClearGeneration = clearGeneration;
  return true;
}

/** Returns the current clear generation for a rehydration pass to fence on. */
export function captureSshSessionOwnerClearGeneration(): number {
  return clearGeneration;
}

/** Returns whether no clear has started since `generation` was captured. */
export function isSshSessionOwnerClearCurrent(generation: number): boolean {
  return generation === clearGeneration;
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
      if (persistedOwnerState.kind === 'unknown') {
        persistedOwnerState = { kind: 'known', userId: resolved };
      }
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
  await ensurePreRuntimeOwnerLoaded();
  if (version !== ownerMutationVersion || !isProtectedDataAvailable()) {
    return;
  }
  const preRuntime = readPreRuntimeState();
  // Never overwrite SSH_SESSION_OWNER_KEY with an incoming account's id before
  // initial rehydration has verified/disconnected surviving pre-runtime native
  // sessions, unless the persisted owner already matches this exact user.
  const canPersist =
    isPreRuntimeVerified() || (preRuntime.kind === 'known' && preRuntime.userId === userId);
  if (!canPersist) {
    return;
  }
  try {
    // Loaded lazily for the same native-module boundary as ensurePreRuntimeOwnerLoaded.
    const SecureStore = await import('expo-secure-store');
    if (version !== ownerMutationVersion || !isProtectedDataAvailable()) {
      return;
    }
    if (persistedOwnerState.kind === 'known' && persistedOwnerState.userId === userId) {
      return;
    }
    if (readPreRuntimeState().kind === 'unknown') {
      preRuntimeOwnerState = { kind: 'known', userId: null };
    }
    await SecureStore.setItemAsync(SSH_SESSION_OWNER_KEY, userId);
    persistedOwnerState = { kind: 'known', userId };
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
    if (persistedOwnerState.kind === 'known' && persistedOwnerState.userId === null) {
      return;
    }
    await SecureStore.deleteItemAsync(SSH_SESSION_OWNER_KEY);
    persistedOwnerState = { kind: 'known', userId: null };
  } catch {
    // Best-effort cleanup; never blocks sign-out or session close.
  }
}

/**
 * Records `userId` as the owner of live native SSH sessions opened in this
 * runtime. Durable persistence is deferred until pre-runtime ownership is
 * verified when an unverified or different pre-runtime owner may exist.
 */
export function recordSshSessionOwner(userId: string | null | undefined): Promise<void> {
  const normalized = normalizeUserId(userId);
  if (normalized === null) {
    return clearCurrentSshSessionOwner();
  }
  ownerMutationVersion += 1;
  const version = ownerMutationVersion;
  currentOwnerState = { kind: 'known', userId: normalized };
  return chainMirror(() => writeOwnerMirror(normalized, version));
}

/**
 * Clears the current runtime's SSH session owner (e.g. when the user closes
 * their last live session) without discarding `preRuntimeOwnerState` if
 * initial rehydration has not finished verifying pre-runtime sessions yet.
 */
export function clearCurrentSshSessionOwner(): Promise<void> {
  ownerMutationVersion += 1;
  currentOwnerState = { kind: 'known', userId: null };
  if (!isPreRuntimeVerified()) {
    return Promise.resolve();
  }
  return chainMirror(deleteOwnerMirror);
}

/**
 * Clears both the live and pre-runtime SSH session owner synchronously at an
 * account boundary and deletes the durable mirror in FIFO order so an
 * in-flight write can never outlive a clear. A stale pass from an older clear
 * generation is ignored, and while a clear pass is pending the owner stays
 * unverified until that pass completes.
 */
export function clearSshSessionOwner(expectedClearGeneration?: number): Promise<void> {
  if (!claimOwnerVerification(expectedClearGeneration)) {
    return Promise.resolve();
  }
  ownerMutationVersion += 1;
  preRuntimeVerified = true;
  preRuntimeOwnerState = { kind: 'known', userId: null };
  currentOwnerState = { kind: 'known', userId: null };
  return chainMirror(deleteOwnerMirror);
}

/**
 * Starts an account-boundary clear whose durable mirror cleanup is deferred
 * until native teardown is verified. Synchronously invalidates verification
 * and forgets the owner in memory so an incoming account cannot overwrite
 * `SSH_SESSION_OWNER_KEY` while prior-account native sessions may survive.
 * Returns a token that only the latest clear pass can complete.
 */
export function beginSshSessionOwnerClear(): number {
  ownerMutationVersion += 1;
  clearGeneration += 1;
  const token = clearGeneration;
  preRuntimeVerified = false;
  preRuntimeOwnerState = { kind: 'known', userId: null };
  currentOwnerState = { kind: 'known', userId: null };
  return token;
}

/**
 * Completes a clear pass once native teardown is verified: marks ownership
 * verified and deletes or flushes the durable mirror for the current runtime
 * owner. A superseded pass is a no-op so it can never verify ownership after
 * a newer clear has started.
 */
export function completeSshSessionOwnerClear(token: number): Promise<void> {
  if (!claimOwnerVerification(token)) {
    return Promise.resolve();
  }
  preRuntimeVerified = true;
  const current = readCurrentState();
  if (current.kind !== 'known') {
    return Promise.resolve();
  }
  const version = ownerMutationVersion;
  if (current.userId === null) {
    return chainMirror(deleteOwnerMirror);
  }
  const targetUserId = current.userId;
  return chainMirror(() => writeOwnerMirror(targetUserId, version));
}

/**
 * Marks initial pre-runtime ownership verification/teardown complete and
 * flushes any deferred current-runtime owner write or delete to SecureStore.
 * A stale pass from an older clear generation is ignored, and while a clear
 * pass is pending verification waits for that pass to complete.
 */
export function markPreRuntimeSshOwnerVerified(expectedClearGeneration?: number): Promise<void> {
  if (!claimOwnerVerification(expectedClearGeneration)) {
    return Promise.resolve();
  }
  preRuntimeVerified = true;
  const current = readCurrentState();
  if (current.kind !== 'known') {
    return Promise.resolve();
  }
  const version = ownerMutationVersion;
  if (current.userId === null) {
    return chainMirror(deleteOwnerMirror);
  }
  const targetUserId = current.userId;
  return chainMirror(() => writeOwnerMirror(targetUserId, version));
}

/**
 * Reads the pre-runtime persisted owner for initial native-registry
 * rehydration. Never returns an owner written later by `recordSshSessionOwner`
 * in this runtime, and fails closed (`null`) if absent, cleared, or unreadable.
 */
export function readPreRuntimeSshSessionOwner(): Promise<string | null> {
  return ensurePreRuntimeOwnerLoaded();
}
