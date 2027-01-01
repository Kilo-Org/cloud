import { ACCOUNT_CLEANUP_KEY, ACCOUNT_MIGRATION_KEY, ACCOUNT_OWNER_KEY } from './account-lifecycle';
import {
  ACCOUNT_ITEM_STORE_KEYS,
  ACCOUNT_SCOPED_STORE_KEYS,
  scopedKeyAccount,
} from './account-scope';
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
  ACCOUNT_MIGRATION_KEY,
]);

/** The device-code credential of every build before UTS. Nothing reads it; admission removes it so
 * an upgrading install keeps no live bearer beside its UTS grant. */
export const RETIRED_AUTH_STORAGE_KEY: LocalStorageKey = 'local:kiloAuth';

/*
 * Set when the entry found the retired credential. Its unkeyed stores belong to that unknown
 * account: on first UTS admission, stores whose owner matches the admitted subject are migrated to
 * that account's keys, and other unowned stores are moved under QUARANTINED_STORAGE_PREFIX, never
 * deleted, so they are not handed to the next subject.
 */
export const LEGACY_ACCOUNT_FENCE_KEY: LocalStorageKey = 'local:kiloLegacyAccountFence';

/** Quarantined legacy stores are recoverable data and survive every cleanup. */
export const QUARANTINED_STORAGE_PREFIX = 'local:kiloQuarantined:';

const isStoredValue = (value: unknown): boolean => value !== null && value !== undefined;

const UNKEYED_ITEM_PREFIXES = ACCOUNT_ITEM_STORE_KEYS.map(key => `${key.slice('local:'.length)}::`);

/* Whether any scoped store still sits under an unkeyed legacy key. */
export const hasUnkeyedAccountStores = async (
  storageArea: AccountStorageArea
): Promise<boolean> => {
  const snapshot = await storageArea.snapshot('local');
  return (
    ACCOUNT_SCOPED_STORE_KEYS.some(key => isStoredValue(snapshot[key.slice('local:'.length)])) ||
    Object.entries(snapshot).some(
      ([name, value]) =>
        UNKEYED_ITEM_PREFIXES.some(prefix => name.startsWith(prefix)) && isStoredValue(value)
    )
  );
};

/*
 * Removes every non-exempt `local:` key of the account being cleaned: the subject's scoped keys
 * and all unkeyed keys (owner null, including unlisted keys). Device-owned local-agent keys,
 * lifecycle markers, quarantined stores, and other accounts' scoped keys stay. When subject is
 * null, only non-exempt unkeyed keys are removed.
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
  const moves = ACCOUNT_SCOPED_STORE_KEYS.flatMap(
    (base): [LocalStorageKey, LocalStorageKey, unknown][] => {
      const name = base.slice('local:'.length);
      if (!Object.hasOwn(snapshot, name) || Object.hasOwn(snapshot, `${name}:${subject}`)) {
        return [];
      }
      return [[base as LocalStorageKey, `${base}:${subject}` as LocalStorageKey, snapshot[name]]];
    }
  );
  const itemMoves = ACCOUNT_ITEM_STORE_KEYS.flatMap(base => {
    const itemPrefix = `${base.slice('local:'.length)}::`;
    const itemNamePrefix = `${base.slice('local:'.length)}:${encodeURIComponent(subject)}::`;
    return Object.keys(snapshot).flatMap((name): [LocalStorageKey, LocalStorageKey, unknown][] => {
      if (!name.startsWith(itemPrefix)) {
        return [];
      }
      const suffix = name.slice(itemPrefix.length);
      if (Object.hasOwn(snapshot, `${itemNamePrefix}${suffix}`)) {
        return [];
      }
      return [
        [
          `local:${name}` as LocalStorageKey,
          `local:${itemNamePrefix}${suffix}` as LocalStorageKey,
          snapshot[name],
        ],
      ];
    });
  });
  const allMoves = [...moves, ...itemMoves];
  await Promise.all(
    allMoves.map(async ([, target, value]) => {
      await storageArea.setItem(target, value);
    })
  );
  await storageArea.removeItems(allMoves.map(([source]) => source));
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
