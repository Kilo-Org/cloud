import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  isSignOutTeardownActive,
  setSignOutTeardownActive,
} from '@/lib/auth/auth-transition-state';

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
  return activeToken !== null && isCurrentAuthEpoch(activeToken.epoch);
}

/**
 * The app never sends a stored credential through this path: a detected legacy
 * credential is a reconnect marker, and hosted requests carry scoped managed
 * tokens from the UTS transport. Kept as the single read for the modules that
 * still build an explicit header map.
 */
export function getAuthTokenForRequest(): Promise<string | null> {
  return Promise.resolve(null);
}
