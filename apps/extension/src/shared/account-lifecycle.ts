import { z } from 'zod';

/** One confirmed UTS grant: the unit of account identity for the panel and its stores. */
export interface AccountGrant {
  readonly grantId: string;
  readonly subject: string;
}

export type CleanupReason = 'absent' | 'expired' | 'signout' | 'switch' | 'legacy-different';

/**
 * What a barrier must do with the stores of the account it ends: delete them, or move them to the
 * isolation archive when their owner cannot be named.
 */
export interface CleanupIntent {
  /** The grant that started the transition; `null` when no grant was established for it. */
  readonly grant: string | null;
  /** The subject whose data is being isolated; only read for `isolate`. */
  readonly label?: string | undefined;
  readonly mode: 'clear' | 'isolate';
  readonly reason: CleanupReason;
  /** The account whose data this transition removes; `null` when it cannot be named. */
  readonly subject?: string | null | undefined;
}

/**
 * The whole account lifecycle as one union. A panel is mounted only in `signedIn`, keyed by its
 * grant; every path that ends or replaces a grant goes through `cleaning`, a barrier: nothing is
 * mounted for the next grant until the previous account's stores are safe.
 */
export type AccountState =
  | { kind: 'checking' }
  | { kind: 'signedIn'; grant: AccountGrant; email: string; recheckAt: number }
  | { kind: 'cleaning'; intent: CleanupIntent; retry: AccountState | null }
  | { kind: 'signedOut'; reason?: string }
  | { kind: 'revocationPending'; grant: string | null }
  | {
      kind: 'unavailable';
      action: 'check' | 'resume';
      canSignOut: boolean;
      grant: AccountGrant | null;
    };

/** Extension-storage markers survive failures and restarts, so unkeyed stores stay hidden. */
export const ACCOUNT_OWNER_KEY = 'local:kiloAccountOwner';
export const ACCOUNT_CLEANUP_KEY = 'local:kiloAccountCleanup';
export const LEGACY_RETIREMENT_KEY = 'local:kiloLegacyRetirement';

/** Every marker this module writes is a string or a boolean; an absent key reads as null or undefined. */
export type StoredMarker = boolean | string | null | undefined;

export interface MarkerStorageArea {
  getItem(key: string): Promise<StoredMarker> | StoredMarker;
  removeItem(key: string): Promise<void> | void;
  setItem(key: string, value: Exclude<StoredMarker, undefined>): Promise<void> | void;
}

const grantSchema = z.object({ grantId: z.uuid(), subject: z.string().min(1) });
const markerTextSchema = z.string().min(1);
const cleanupIntentSchema = z.object({
  grant: markerTextSchema.nullable(),
  label: markerTextSchema.optional(),
  mode: z.enum(['clear', 'isolate']),
  reason: z.enum(['absent', 'expired', 'signout', 'switch', 'legacy-different']),
  subject: markerTextSchema.nullable().optional(),
});
const legacyTokenSchema = z.object({
  /** The claim a device-code token from `generateApiToken` carries. */
  kiloUserId: z.string().min(1).optional(),
  sub: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  user_id: z.string().min(1).optional(),
});
const jsonObjectSchema = z.record(z.string(), z.unknown());

/**
 * The grant this browser last claimed. A marker that cannot be read is an error, not an absence:
 * mounting on it would show one account's stores under another account's grant.
 */
export const readOwner = async (storage: MarkerStorageArea): Promise<AccountGrant | null> => {
  const raw = await storage.getItem(ACCOUNT_OWNER_KEY);
  if (raw === undefined || raw === null) {
    return null;
  }
  const stored = markerTextSchema.safeParse(raw);
  if (!stored.success) {
    throw new Error('The account owner marker cannot be read.');
  }
  const parsed = (() => {
    try {
      return grantSchema.safeParse(JSON.parse(stored.data));
    } catch {
      return grantSchema.safeParse(null);
    }
  })();
  if (!parsed.success) {
    throw new Error('The account owner marker is not a grant.');
  }
  return parsed.data;
};

export const claimGrant = (storage: MarkerStorageArea, grant: AccountGrant): Promise<void> =>
  Promise.resolve(storage.setItem(ACCOUNT_OWNER_KEY, JSON.stringify(grant)));

/** Written before a barrier starts and cleared only after it finished, so a restart resumes it. */
export const markCleanup = (storage: MarkerStorageArea, intent: CleanupIntent): Promise<void> =>
  Promise.resolve(storage.setItem(ACCOUNT_CLEANUP_KEY, JSON.stringify(intent)));

export const clearCleanupMarker = (storage: MarkerStorageArea): Promise<void> =>
  Promise.resolve(storage.removeItem(ACCOUNT_CLEANUP_KEY));

export const readPendingCleanup = async (
  storage: MarkerStorageArea
): Promise<CleanupIntent | null> => {
  const raw = await storage.getItem(ACCOUNT_CLEANUP_KEY);
  if (raw === undefined || raw === null) {
    return null;
  }
  const stored = markerTextSchema.safeParse(raw);
  if (!stored.success) {
    throw new Error('The cleanup marker cannot be read.');
  }
  const parsed = (() => {
    try {
      return cleanupIntentSchema.safeParse(JSON.parse(stored.data));
    } catch {
      return cleanupIntentSchema.safeParse(null);
    }
  })();
  if (!parsed.success) {
    throw new Error('The cleanup marker is not an intent.');
  }
  return parsed.data;
};

/** Whether a legacy credential still needs removing. */
export const readLegacyRetirementPending = async (storage: MarkerStorageArea): Promise<boolean> =>
  (await storage.getItem(LEGACY_RETIREMENT_KEY)) === true;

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
  if (!claims.success) {
    return undefined;
  }
  return claims.data.kiloUserId ?? claims.data.sub ?? claims.data.user_id ?? claims.data.userId;
};

export type LegacyOwnership = 'different' | 'same' | 'unknown';

export const legacyOwnership = (legacyToken: string, utsSubject: string): LegacyOwnership => {
  const accountId = legacyAccountId(legacyToken);
  if (accountId === undefined) {
    return 'unknown';
  }
  return accountId === utsSubject ? 'same' : 'different';
};
