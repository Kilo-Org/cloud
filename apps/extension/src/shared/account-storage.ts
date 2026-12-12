import { ACCOUNT_CLEANUP_KEY, ACCOUNT_OWNER_KEY } from './account-lifecycle';
import { ACCOUNT_SCOPED_STORE_KEYS, scopedKeyAccount } from './account-scope';
import { LOCAL_AGENT_ENDPOINTS_STORAGE_KEY } from './local-agents/endpoints';
import { LOCAL_AGENT_SETTINGS_STORAGE_KEY } from './local-agents/settings';

type MaybePromise<Value> = Promise<Value> | Value;
type LocalStorageKey = `local:${string}`;

export interface AccountStorageArea {
  snapshot(base: 'local'): MaybePromise<Record<string, unknown>>;
  removeItems(keys: LocalStorageKey[]): MaybePromise<void>;
  setItem(key: LocalStorageKey, value: unknown): MaybePromise<void>;
}

/*
 * The local-agents switch and its paired endpoints belong to this browser, not
 * to a Kilo account (SPEC D15): sign-out and session expiry keep them, so a
 * running local agent keeps running.
 */
const DEVICE_OWNED_LOCAL_STORAGE_KEYS: ReadonlySet<string> = new Set([
  LOCAL_AGENT_ENDPOINTS_STORAGE_KEY,
  LOCAL_AGENT_SETTINGS_STORAGE_KEY,
]);

/*
 * The lifecycle's own markers decide which account the stores belong to, so no
 * sweep may remove them: a barrier that deletes its marker can no longer tell a
 * restart what it was doing.
 */
const LIFECYCLE_LOCAL_STORAGE_KEYS: ReadonlySet<string> = new Set([
  ACCOUNT_OWNER_KEY,
  ACCOUNT_CLEANUP_KEY,
]);

/** The device-code credential of every build before UTS. Nothing reads it; admission removes it so
 * an upgrading install keeps no live bearer beside its UTS grant. */
export const RETIRED_AUTH_STORAGE_KEY: LocalStorageKey = 'local:kiloAuth';

/*
 * Set when the entry found the retired credential. Its unkeyed stores belong to that unknown
 * account, so the first UTS admission clears them instead of handing them to the next subject.
 */
export const LEGACY_ACCOUNT_FENCE_KEY: LocalStorageKey = 'local:kiloLegacyAccountFence';

/** Quarantined legacy stores are recoverable data and survive every cleanup. */
export const QUARANTINED_STORAGE_PREFIX = 'local:kiloQuarantined:';

/*
 * Every `local:` key of the account being cleaned is removed: its scoped stores and the unkeyed
 * stores it migrated from. Other accounts' scoped stores stay.
 */
export const clearAccountStorage = async (
  storageArea: AccountStorageArea,
  subject: string | null
): Promise<void> => {
  const accountKeys = Object.keys(await storageArea.snapshot('local'))
    .map((key): LocalStorageKey => `local:${key}`)
    .filter(key => !DEVICE_OWNED_LOCAL_STORAGE_KEYS.has(key))
    .filter(key => !LIFECYCLE_LOCAL_STORAGE_KEYS.has(key))
    .filter(key => !key.startsWith(QUARANTINED_STORAGE_PREFIX))
    .filter(key => {
      const owner = scopedKeyAccount(key);
      return owner === null || (subject !== null && owner === subject);
    });

  await storageArea.removeItems(accountKeys);
};

/*
 * First admission under the stores lock: an install that still holds unkeyed account data of
 * the account now being admitted has it moved to that account's keys. Data that another key
 * already holds is left alone.
 */
export const migrateAccountStorage = async (
  storageArea: AccountStorageArea,
  subject: string
): Promise<void> => {
  const snapshot = await storageArea.snapshot('local');
  const moves = ACCOUNT_SCOPED_STORE_KEYS.flatMap((base): [LocalStorageKey, unknown][] => {
    const name = base.slice('local:'.length);
    if (!Object.hasOwn(snapshot, name) || Object.hasOwn(snapshot, `${name}:${subject}`)) {
      return [];
    }
    return [[base as LocalStorageKey, snapshot[name]]];
  });
  await Promise.all(
    moves.map(async ([base, value]) => {
      await storageArea.setItem(`${base}:${subject}` as LocalStorageKey, value);
    })
  );
  await storageArea.removeItems(moves.map(([base]) => base));
};

/*
 * Unowned stores of an account UTS cannot name (the device-code build) are recoverable by hand,
 * so an upgrade moves them under a per-subject quarantine prefix instead of deleting them. Device
 * settings and the lifecycle markers stay where they are.
 */
export const quarantineAccountStorage = async (
  storageArea: AccountStorageArea,
  subject: string
): Promise<void> => {
  const snapshot = await storageArea.snapshot('local');
  const unowned = Object.keys(snapshot)
    .map((key): LocalStorageKey => `local:${key}`)
    .filter(key => !DEVICE_OWNED_LOCAL_STORAGE_KEYS.has(key))
    .filter(key => !LIFECYCLE_LOCAL_STORAGE_KEYS.has(key))
    .filter(key => scopedKeyAccount(key) === null);
  await Promise.all(
    unowned.map(async key => {
      const base = key.slice('local:'.length);
      await storageArea.setItem(
        `${QUARANTINED_STORAGE_PREFIX}${subject}:${base}` as LocalStorageKey,
        snapshot[base]
      );
    })
  );
  await storageArea.removeItems(unowned);
};
