import { ACCOUNT_CLEANUP_KEY, ACCOUNT_OWNER_KEY, LEGACY_RETIREMENT_KEY } from './account-lifecycle';
import { ACCOUNT_SCOPED_STORE_KEYS, scopedKeyAccount } from './account-scope';
import { AUTH_STORAGE_KEY } from './auth';
import { LOCAL_AGENT_ENDPOINTS_STORAGE_KEY } from './local-agents/endpoints';
import { LOCAL_AGENT_SETTINGS_STORAGE_KEY } from './local-agents/settings';
import { REMOTE_MCP_STORAGE_KEY } from './remote-mcp-storage';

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
  LEGACY_RETIREMENT_KEY,
]);

/*
 * The isolation archive holds the stores of an account that could not be named.
 * A normal sign-out of some later account must never delete it, and an isolation
 * must never re-copy it.
 */
const ISOLATION_ARCHIVE_KEY_PREFIX = 'local:kiloUnclaimed:';

/*
 * Third-party credentials. They are account data for cleanup, but never recoverable data: an
 * isolation deletes them (the new account must reconnect) instead of archiving them, so no secret
 * survives without a signed-in owner.
 */
const SECRET_LOCAL_STORAGE_KEYS: ReadonlySet<string> = new Set([
  AUTH_STORAGE_KEY,
  REMOTE_MCP_STORAGE_KEY,
]);

const isArchiveKey = (key: string): boolean => key.startsWith(ISOLATION_ARCHIVE_KEY_PREFIX);

const isReclaimable = (name: string): boolean => {
  const key: LocalStorageKey = `local:${name}`;
  return (
    !DEVICE_OWNED_LOCAL_STORAGE_KEYS.has(key) &&
    !LIFECYCLE_LOCAL_STORAGE_KEYS.has(key) &&
    !isArchiveKey(key) &&
    !SECRET_LOCAL_STORAGE_KEYS.has(key)
  );
};

/*
 * Every `local:` key of the account being cleaned is removed: its scoped stores, the unkeyed
 * stores it migrated from, and keys of a build that predates scoping. Other accounts' scoped
 * stores and the isolation archive stay.
 */
export const clearAccountStorage = async (
  storageArea: AccountStorageArea,
  subject: string | null
): Promise<void> => {
  const accountKeys = Object.keys(await storageArea.snapshot('local'))
    .map((key): LocalStorageKey => `local:${key}`)
    .filter(key => !DEVICE_OWNED_LOCAL_STORAGE_KEYS.has(key))
    .filter(key => !LIFECYCLE_LOCAL_STORAGE_KEYS.has(key))
    .filter(key => !isArchiveKey(key))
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
 * Ownership could not be established for the account-scoped stores (an undecodable legacy
 * credential): keep the recoverable data, but under a key no signed-in surface reads, so a
 * different account can never load it and the original owner's data is still recoverable. A
 * credential is not recoverable data and is never copied.
 */
export const isolateAccountStorage = async (
  storageArea: AccountStorageArea,
  label: string
): Promise<void> => {
  const snapshot = Object.entries(await storageArea.snapshot('local'));
  const entries = snapshot.filter(([name]) => isReclaimable(name));
  const secrets = snapshot
    .map(([name]): LocalStorageKey => `local:${name}`)
    .filter(key => SECRET_LOCAL_STORAGE_KEYS.has(key));
  await Promise.all(
    entries.map(async ([name, value]) => {
      await storageArea.setItem(`local:kiloUnclaimed:${label}:${name}`, value);
    })
  );
  await storageArea.removeItems([
    ...entries.map(([name]): LocalStorageKey => `local:${name}`),
    ...secrets,
  ]);
};
