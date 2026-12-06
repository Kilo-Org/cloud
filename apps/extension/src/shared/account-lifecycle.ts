import { z } from 'zod';

/** One confirmed UTS grant: the unit of account identity for the panel and its stores. */
export interface AccountGrant {
  readonly grantId: string;
  readonly subject: string;
}

export type CleanupReason = 'absent' | 'expired' | 'signout' | 'switch';

/** What a barrier must delete: the stores of the one account it ends. */
export interface CleanupIntent {
  /** The grant that started the transition; `null` when no grant was established for it. */
  readonly grant: string | null;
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
      /** The credential store could not be read; Reset clears it before checking again. */
      reset?: boolean;
    };

/** Extension-storage markers survive failures and restarts, so unkeyed stores stay hidden. */
export const ACCOUNT_STORES_LOCK = 'kilo-account-stores';
export const ACCOUNT_OWNER_KEY = 'local:kiloAccountOwner';
export const ACCOUNT_CLEANUP_KEY = 'local:kiloAccountCleanup';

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
  reason: z.enum(['absent', 'expired', 'signout', 'switch']),
  subject: markerTextSchema.nullable().optional(),
});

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
