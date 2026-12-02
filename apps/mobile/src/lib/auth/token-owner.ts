import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { readLegacyOwnership } from '@/lib/auth/legacy-retirement';
import { readStoredValueWithRetry } from '@/lib/auth/secure-store-read';
import { isProtectedDataAvailable } from '@/lib/protected-data';
import { AUTH_TOKEN_KEY } from '@/lib/storage-keys';
import {
  isSignOutTeardownActive,
  setSignOutTeardownActive,
} from '@/lib/auth/auth-transition-state';

import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
export type ActiveToken = {
  token: string;
  expiresAtMs: number | null;
};

/**
 * What the owner knows about the held token's expiry. `unknown` means no read
 * has resolved it yet — including a read the locked keychain refused — so a
 * caller must read it rather than treat it as "no expiry".
 */
export type TokenExpiry =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'known'; readonly atMs: number };

export type ActiveTokenSnapshot = {
  token: string;
  expiry: TokenExpiry;
  epoch: number;
};

/** The expiry as a number, or null when it is unknown or absent. */
export function expiryAtMs(expiry: TokenExpiry): number | null {
  return expiry.kind === 'known' ? expiry.atMs : null;
}

let activeToken: ActiveTokenSnapshot | null = null;

// The sign-out teardown guard lives in `auth-transition-state.ts` so
// telemetry-adjacent consumers can read the window without this module's
// SecureStore stack; re-exported here as the single source existing callers
// already import.
export { isSignOutTeardownActive, setSignOutTeardownActive };

/** Holds the token in memory, tagged with the auth epoch that was current when it was stored. */
export function setActiveToken(token: string, expiresAtMs: number | null): void {
  activeToken = {
    token,
    expiry: expiresAtMs === null ? { kind: 'unknown' } : { kind: 'known', atMs: expiresAtMs },
    epoch: currentAuthEpoch(),
  };
}

/** Returns the held token and expiry, or null when unset or when the epoch moved. */
export function getActiveToken(): ActiveToken | null {
  const snapshot = getActiveTokenSnapshot();
  if (!snapshot) {
    return null;
  }
  return { token: snapshot.token, expiresAtMs: expiryAtMs(snapshot.expiry) };
}

export function getActiveTokenSnapshot(): ActiveTokenSnapshot | null {
  if (!activeToken || !isCurrentAuthEpoch(activeToken.epoch)) {
    return null;
  }
  return { ...activeToken };
}

/**
 * Publishes a resolved expiry into the held owner after the cold path read
 * `TOKEN_EXPIRES_AT_KEY`. Applies only when the owner still holds the same
 * token for the current epoch, so a newer owner published while the expiry
 * was read is never overwritten. A resolved value is never replaced by a
 * lesser one either: a cold read that started before a newer publish of the
 * same token can only confirm that token's expiry, and an `absent` answer
 * from it would otherwise cancel the proactive refresh for the token's life.
 */
export function publishActiveTokenExpiry(snapshot: ActiveTokenSnapshot, expiry: TokenExpiry): void {
  if (
    !activeToken ||
    activeToken.token !== snapshot.token ||
    activeToken.epoch !== snapshot.epoch ||
    !isCurrentAuthEpoch(activeToken.epoch) ||
    (activeToken.expiry.kind === 'known' && expiry.kind !== 'known')
  ) {
    return;
  }
  activeToken = { ...activeToken, expiry };
}

export function clearActiveToken(): void {
  activeToken = null;
}

/**
 * Detects a stored legacy credential that predates the hosted move. It is not a
 * session: the bearer is never sent for a request. The login surface offers a
 * one-tap hosted reconnect, and only its success deletes the legacy credential.
 */
export function hasReconnectLegacyOwner(): boolean {
  return MOBILE_USES_UTS && activeToken !== null && isCurrentAuthEpoch(activeToken.epoch);
}

/**
 * The single shared token read for outgoing requests. Returns the in-memory
 * token when one is held for the current auth epoch; otherwise reads
 * SecureStore once and — only if the epoch is unchanged, no newer owner was
 * published while reading, and sign-out teardown is not active — warms the
 * owner so the next read is an in-memory hit. A read that races an epoch bump
 * still returns what it read (one-shot request), but never warms the owner,
 * and an owner published during the read wins over the stored value. During
 * sign-out teardown the cold path returns no token and never warms: the
 * stored credentials are scheduled for deletion. While iOS protected data is
 * unavailable the cold path returns no token too: a locked keychain refuses
 * every read, that refusal is the documented unreported state (see
 * `lib/protected-data`), and it must not become a rejected request — whether
 * the lock is known before the read or lands while it runs. A held token
 * keeps serving, and the next unlocked read resolves the stored one.
 *
 * A hosted build never sends a stored legacy credential: it is held only as the
 * reconnect marker (`hasReconnectLegacyOwner`) and deleted after the hosted
 * sign-in succeeds. Requests are answered by the managed transport instead.
 */
export async function getAuthTokenForRequest(): Promise<string | null> {
  if (MOBILE_USES_UTS) {
    return null;
  }
  const active = getActiveToken();
  if (active) {
    return active.token;
  }
  if (!isProtectedDataAvailable()) {
    return null;
  }
  const epoch = currentAuthEpoch();
  if (isSignOutTeardownActive()) {
    return null;
  }
  let token: string | null = null;
  try {
    token = await readStoredValueWithRetry(AUTH_TOKEN_KEY);
    if (token && (await readLegacyOwnership()) === 'retired') {
      return null;
    }
  } catch (error) {
    // The device can lock while the read is in flight, between its retries:
    // the read then refuses to call the keychain and rejects. That refusal is
    // the same expected, unreported state as the check above, so answer it
    // with no token instead of failing the caller. A newer owner published
    // while the read ran still wins, exactly as on the successful path.
    const refusedOwner = getActiveToken();
    if (refusedOwner) {
      return refusedOwner.token;
    }
    if (isProtectedDataAvailable()) {
      throw error;
    }
    return null;
  }
  // A sign-in or refresh may have published a newer owner while the cold read
  // was in flight: prefer it and never overwrite it with the stale read.
  const published = getActiveToken();
  if (published) {
    return published.token;
  }
  // One read for both decisions: the flag cannot change between them.
  const tearingDown = isSignOutTeardownActive();
  if (token && isCurrentAuthEpoch(epoch) && !tearingDown) {
    setActiveToken(token, null);
  }
  return tearingDown ? null : token;
}
