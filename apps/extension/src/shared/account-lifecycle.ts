import { z } from 'zod';

/** One confirmed UTS grant: the unit of account identity for the panel and its stores. */
export interface AccountGrant {
  readonly grantId: string;
  readonly subject: string;
}

export type CleanupReason = 'absent' | 'expired' | 'signout' | 'switch' | 'legacy-different';

/**
 * The whole account lifecycle as one union. A panel is mounted only in `signedIn`, keyed by its
 * grant; every path that ends or replaces a grant goes through `cleaning`, a barrier: nothing is
 * mounted for the next grant until the previous account's stores are safe.
 */
export type AccountState =
  | { kind: 'checking' }
  | { kind: 'signedIn'; grant: AccountGrant; email: string; recheckAt: number }
  | { kind: 'cleaning'; reason: CleanupReason; retry: AccountState | null }
  | { kind: 'signedOut'; reason?: string }
  | { kind: 'revocationPending' }
  | { kind: 'unavailable'; canSignOut: boolean };

/** localStorage markers: they survive failures and restarts, so unkeyed stores stay hidden. */
export const ACCOUNT_OWNER_KEY = 'local:kiloAccountOwner';
export const ACCOUNT_CLEANUP_KEY = 'local:kiloAccountCleanup';
export const LEGACY_RETIREMENT_KEY = 'local:kiloLegacyRetirement';

/** The JSON shapes the extension storage area holds for this module. */
type StoredValue = boolean | number | string | null | StoredValue[] | { [key: string]: StoredValue };

export interface MarkerStorageArea {
  getItem(key: string): Promise<StoredValue | undefined> | StoredValue | undefined;
  removeItem(key: string): Promise<void> | void;
  setItem(key: string, value: StoredValue): Promise<void> | void;
}

const grantSchema = z.object({ grantId: z.uuid(), subject: z.string().min(1) });
const cleanupMarkerSchema = z.object({ for: z.string() });
const legacyTokenSchema = z.object({
  sub: z.string().min(1).optional(),
  user_id: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
});
const jsonObjectSchema = z.record(z.string(), z.unknown());

export const readOwner = async (storage: MarkerStorageArea): Promise<AccountGrant | null> => {
  const parsed = grantSchema.safeParse(await storage.getItem(ACCOUNT_OWNER_KEY));
  return parsed.success ? parsed.data : null;
};

export const claimGrant = (storage: MarkerStorageArea, grant: AccountGrant): Promise<void> =>
  Promise.resolve(storage.setItem(ACCOUNT_OWNER_KEY, grant));

/** Written before cleanup starts; cleared only after cleanup succeeded. */
export const markCleanup = (storage: MarkerStorageArea, forGrant: string): Promise<void> =>
  Promise.resolve(storage.setItem(ACCOUNT_CLEANUP_KEY, { for: forGrant }));

export const clearCleanupMarker = (storage: MarkerStorageArea): Promise<void> =>
  Promise.resolve(storage.removeItem(ACCOUNT_CLEANUP_KEY));

export const readPendingCleanup = async (storage: MarkerStorageArea): Promise<string | null> => {
  const parsed = cleanupMarkerSchema.safeParse(await storage.getItem(ACCOUNT_CLEANUP_KEY));
  return parsed.success ? parsed.data.for : null;
};

export const readLegacyRetirementPending = async (
  storage: MarkerStorageArea
): Promise<boolean> => (await storage.getItem(LEGACY_RETIREMENT_KEY)) === true;

export const markLegacyRetirementPending = (storage: MarkerStorageArea): Promise<void> =>
  Promise.resolve(storage.setItem(LEGACY_RETIREMENT_KEY, true));

export const clearLegacyRetirementMarker = (storage: MarkerStorageArea): Promise<void> =>
  Promise.resolve(storage.removeItem(LEGACY_RETIREMENT_KEY));

const decodeSegment = (encoded: string): Record<string, unknown> | undefined => {
  try {
    const normalized = encoded.replaceAll('-', '+').replaceAll('_', '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const bytes = Uint8Array.from(atob(padded), character => character.codePointAt(0) ?? 0);
    return jsonObjectSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return undefined;
  }
};

/**
 * The Kilo account id a legacy device-code token names, decoded without sending the token. The
 * UTS subject is the same Kilo user id, so equality proves the reconnect is the same account.
 */
export const legacyAccountId = (token: string): string | undefined => {
  const [, payload] = token.split('.');
  if (payload === undefined) {
    return undefined;
  }
  const decoded = decodeSegment(payload);
  if (decoded === undefined) {
    return undefined;
  }
  const claims = legacyTokenSchema.safeParse(decoded);
  return claims.success
    ? (claims.data.sub ?? claims.data.user_id ?? claims.data.userId)
    : undefined;
};

export type LegacyOwnership = 'different' | 'same' | 'unknown';

export const legacyOwnership = (
  legacyToken: string,
  utsSubject: string
): LegacyOwnership => {
  const accountId = legacyAccountId(legacyToken);
  if (accountId === undefined) {
    return 'unknown';
  }
  return accountId === utsSubject ? 'same' : 'different';
};
