import { z } from 'zod';
import { ACCOUNT_SCOPED_STORE_KEYS } from './account-scope';

const grantSchema = z.object({ grantId: z.uuid(), subject: z.string().min(1) });
const markerTextSchema = z.string().min(1);
const cleanupReasonSchema = z.enum(['absent', 'expired', 'signout', 'switch']);
const cleanupIntentSchema = z.object({
  grant: markerTextSchema.nullable(),
  reason: cleanupReasonSchema,
  subject: markerTextSchema.nullable().optional(),
});

/** One confirmed UTS grant: the unit of account identity for the panel and its stores. */
export type AccountGrant = Readonly<z.infer<typeof grantSchema>>;

export type CleanupReason = z.infer<typeof cleanupReasonSchema>;

/** What a barrier must delete: the stores of the one account it ends. */
export type CleanupIntent = Readonly<z.infer<typeof cleanupIntentSchema>>;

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
      /**
       * The stored sign-in might be recoverable: Reset re-reads it and deletes only corrupt data,
       * leaving an unreadable store untouched before checking again.
       */
      reset?: boolean;
    };

/** Extension-storage markers survive failures and restarts, so unkeyed stores stay hidden. */
export const ACCOUNT_STORES_LOCK = 'kilo-account-stores';
export const ACCOUNT_OWNER_KEY = 'local:kiloAccountOwner';
export const ACCOUNT_CLEANUP_KEY = 'local:kiloAccountCleanup';
export const ACCOUNT_MIGRATION_KEY = 'local:kiloAccountMigration';

/** Every marker this module writes is a string or a boolean; an absent key reads as null or undefined. */
export type StoredMarker = boolean | string | null | undefined;

export interface MarkerStorageArea {
  getItem(key: string): Promise<StoredMarker> | StoredMarker;
  removeItem(key: string): Promise<void> | void;
  setItem(key: string, value: Exclude<StoredMarker, undefined>): Promise<void> | void;
}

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

export const claimGrant = async (
  storage: MarkerStorageArea,
  grant: AccountGrant
): Promise<void> => {
  const parsed = grantSchema.safeParse(grant);
  if (!parsed.success) {
    throw new Error('The account grant is not valid.');
  }
  await storage.setItem(ACCOUNT_OWNER_KEY, JSON.stringify(parsed.data));
};

/** Written before a barrier starts and cleared only after it finished, so a restart resumes it. */
export const markCleanup = async (
  storage: MarkerStorageArea,
  intent: CleanupIntent
): Promise<void> => {
  const parsed = cleanupIntentSchema.safeParse(intent);
  if (!parsed.success) {
    throw new Error('The cleanup intent is not valid.');
  }
  await storage.setItem(ACCOUNT_CLEANUP_KEY, JSON.stringify(parsed.data));
};

export const clearCleanupMarker = (storage: MarkerStorageArea): Promise<void> =>
  Promise.resolve(storage.removeItem(ACCOUNT_CLEANUP_KEY));

const migrationMarkerSchema = z.object({
  stores: z.array(z.string().min(1)),
  subject: z.string().min(1),
});

/** Scoped stores a completed migration covers; a key addition invalidates the marker. */
const SCOPED_STORES = Object.freeze(
  ACCOUNT_SCOPED_STORE_KEYS.map(key => key.slice('local:'.length)).toSorted()
);

/** True only when the marker proves this subject's current scoped stores were migrated. */
export const isMigrationComplete = async (
  storage: MarkerStorageArea,
  subject: string
): Promise<boolean> => {
  const raw = await storage.getItem(ACCOUNT_MIGRATION_KEY);
  if (raw === undefined || raw === null) {
    return false;
  }
  const stored = markerTextSchema.safeParse(raw);
  if (!stored.success) {
    return false;
  }
  const parsed = (() => {
    try {
      return migrationMarkerSchema.safeParse(JSON.parse(stored.data));
    } catch {
      return migrationMarkerSchema.safeParse(null);
    }
  })();
  if (!parsed.success || parsed.data.subject !== subject) {
    return false;
  }
  return (
    parsed.data.stores.length === SCOPED_STORES.length &&
    parsed.data.stores.every((name, index) => name === SCOPED_STORES[index])
  );
};

export const markMigrationComplete = async (
  storage: MarkerStorageArea,
  subject: string
): Promise<void> => {
  const parsed = migrationMarkerSchema.safeParse({ stores: SCOPED_STORES, subject });
  if (!parsed.success) {
    throw new Error('The account migration marker is not valid.');
  }
  await storage.setItem(ACCOUNT_MIGRATION_KEY, JSON.stringify(parsed.data));
};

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
