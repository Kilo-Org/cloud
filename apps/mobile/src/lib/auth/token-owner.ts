import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
export type ActiveToken = {
  token: string;
  expiresAtMs: number | null;
};

/**
 * What the owner knows about the held token's expiry. `unknown` means no read
 * has resolved it yet — including a read the locked keychain refused — so a
 * caller must read it rather than treat it as "no expiry".
 */
type TokenExpiry =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'known'; readonly atMs: number };

type ActiveTokenSnapshot = {
  token: string;
  expiry: TokenExpiry;
  epoch: number;
};

/** The expiry as a number, or null when it is unknown or absent. */
function expiryAtMs(expiry: TokenExpiry): number | null {
  return expiry.kind === 'known' ? expiry.atMs : null;
}

let activeToken: ActiveTokenSnapshot | null = null;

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

function getActiveTokenSnapshot(): ActiveTokenSnapshot | null {
  if (!activeToken || !isCurrentAuthEpoch(activeToken.epoch)) {
    return null;
  }
  return { ...activeToken };
}

export function clearActiveToken(): void {
  activeToken = null;
}
