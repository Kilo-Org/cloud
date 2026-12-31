/* eslint-disable max-lines -- one module owns the organization grant's store/state machine */
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { createIdbConnectionPool } from './uts-idb-pool';
import {
  cachedChangeChannel,
  readAllStoreRecords,
  readStoreRecord,
  utsKeysSchema,
  withReadWriteStore,
  writeStoreRecord,
} from './uts-session-store-shared';

/**
 * One environment's organization grants. Each grant is keyed by the account that authorized it
 * and the organization id, so two accounts or two organizations never share a device key,
 * refresh credential or cached token.
 */
export function utsOrgSessionStore(environment: UtsEnvironment): string {
  return `kilo-uts-org-${environment}`;
}

const objectStore = 'sessions';
const recordKeySchema = z.string();

const recordSchema = z.discriminatedUnion('kind', [
  z.object({
    account: z.object({ grantId: z.uuid(), subject: z.string().min(1) }),
    keys: z.unknown(),
    kind: z.literal('active'),
    organizationId: z.uuid(),
    refreshToken: FirstPartyRefreshTokenSchema,
  }),
  z.object({
    accountId: z.string().min(1),
    grantId: z.uuid().nullable().optional(),
    kind: z.literal('revoking'),
    organizationId: z.uuid(),
    refreshToken: FirstPartyRefreshTokenSchema,
  }),
]);

type StoredRecord = z.infer<typeof recordSchema>;
export type OrgSessionRecord =
  | (Omit<Extract<StoredRecord, { kind: 'active' }>, 'keys'> & { keys: CryptoKeyPair })
  | Extract<StoredRecord, { kind: 'revoking' }>;

export function orgRecordKey(accountId: string, organizationId: string): string {
  return `${accountId}:${organizationId}`;
}

export interface OrgSessionChange {
  readonly accountId: string;
  readonly organizationId: string;
}

const changes = new Map<UtsEnvironment, BroadcastChannel>();
const localListeners = new Map<UtsEnvironment, Set<(change: OrgSessionChange) => void>>();

/** Same-document listeners; a BroadcastChannel cannot notify the object that posted. */
export function onOrgSessionChange(
  environment: UtsEnvironment,
  listener: (change: OrgSessionChange) => void
): () => void {
  const listeners = localListeners.get(environment) ?? new Set();
  listeners.add(listener);
  localListeners.set(environment, listeners);
  return () => {
    listeners.delete(listener);
  };
}

export function orgSessionChanges(environment: UtsEnvironment): BroadcastChannel {
  return cachedChangeChannel(changes, environment, utsOrgSessionStore(environment));
}

function notify(environment: UtsEnvironment, change: OrgSessionChange): void {
  for (const listener of localListeners.get(environment) ?? []) {
    listener(change);
  }
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
  orgSessionChanges(environment).postMessage(change);
}

const storePool = createIdbConnectionPool({
  databaseName: utsOrgSessionStore,
  objectStore,
});

/**
 * An active record whose signing key cannot be read is presented as `revoking`: it can never mint
 * a token, but its refresh credential still has to be revoked and its live slot cleared before a
 * replacement authorization can land.
 */
function normalizeOrgRecord(stored: StoredRecord): OrgSessionRecord {
  if (stored.kind === 'revoking') {
    return stored;
  }
  const keys = utsKeysSchema.safeParse(stored.keys);
  if (!keys.success) {
    return {
      accountId: stored.account.subject,
      grantId: stored.account.grantId,
      kind: 'revoking',
      organizationId: stored.organizationId,
      refreshToken: stored.refreshToken,
    };
  }
  return { ...stored, keys: keys.data };
}

/**
 * The record at the live key, with unreadable keys normalized to a revoking record.
 */
export function readOrgSession(
  environment: UtsEnvironment,
  accountId: string,
  organizationId: string
): Promise<OrgSessionRecord | undefined> {
  return storePool.withStore(environment, async database => {
    const stored = await readStoreRecord(
      database,
      objectStore,
      orgRecordKey(accountId, organizationId)
    );
    if (stored === undefined) {
      return;
    }
    const parsed = recordSchema.parse(stored);
    if (parsed.organizationId !== organizationId) {
      return;
    }
    if (parsed.kind === 'revoking') {
      return parsed;
    }
    if (parsed.account.subject !== accountId) {
      return;
    }
    return normalizeOrgRecord(parsed);
  });
}

export interface OrgRecordIdentity {
  readonly accountId: string;
  readonly organizationId: string;
}

// eslint-disable-next-line max-params -- identity, record and abort signal are separate inputs
export async function writeOrgSession(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  record?: OrgSessionRecord,
  signal?: AbortSignal
): Promise<void> {
  const checked = record === undefined ? undefined : recordSchema.parse(record);
  const key = orgRecordKey(identity.accountId, identity.organizationId);
  await storePool.withStore(environment, database =>
    writeStoreRecord(database, objectStore, key, checked, signal)
  );
  notify(environment, identity);
}

/** A retire-and-persist record never shares the key of the live grant it could not revoke. */
export function retiringRecordKey(identity: OrgRecordIdentity, grantId: string | null): string {
  return `${orgRecordKey(identity.accountId, identity.organizationId)}:revoking:${grantId ?? 'unknown'}`;
}

// eslint-disable-next-line max-params -- environment, key, record and abort signal are separate inputs
async function writeAt(
  environment: UtsEnvironment,
  key: string,
  record?: OrgSessionRecord,
  signal?: AbortSignal
): Promise<void> {
  const checked = record === undefined ? undefined : recordSchema.parse(record);
  await storePool.withStore(environment, database =>
    writeStoreRecord(database, objectStore, key, checked, signal)
  );
}

/** Moves one live grant to its revoking key in one transaction, then tells the store listeners. */
export async function moveOrgSessionToRetiring(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  record: Extract<OrgSessionRecord, { kind: 'revoking' }>
): Promise<void> {
  const checked = recordSchema.parse(record);
  await storePool.withStore(environment, database =>
    withReadWriteStore(database, objectStore, store => {
      store.put(checked, retiringRecordKey(identity, record.grantId ?? null));
      store.delete(orgRecordKey(identity.accountId, identity.organizationId));
    })
  );
  notify(environment, { accountId: identity.accountId, organizationId: identity.organizationId });
}

export async function writeRetiringOrgSession(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  record: Extract<OrgSessionRecord, { kind: 'revoking' }>
): Promise<void> {
  await writeAt(environment, retiringRecordKey(identity, record.grantId ?? null), record);
}

/**
 * The revoking record at one exact retiring key, when it is a valid revoking record for the
 * expected account and organization. Absent, malformed and mismatched records are treated as
 * already handled.
 */
export function readRetiringOrgSession(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  key: string
): Promise<Extract<OrgSessionRecord, { kind: 'revoking' }> | undefined> {
  return storePool.withStore(environment, async database => {
    const stored = await readStoreRecord(database, objectStore, key);
    const parsed = recordSchema.safeParse(stored);
    if (
      !parsed.success ||
      parsed.data.kind !== 'revoking' ||
      parsed.data.accountId !== identity.accountId ||
      parsed.data.organizationId !== identity.organizationId
    ) {
      return;
    }
    return parsed.data;
  });
}

export function listRetiringOrgSessions(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity
): Promise<readonly { key: string; record: Extract<OrgSessionRecord, { kind: 'revoking' }> }[]> {
  return storePool.withStore(environment, async database => {
    const { keys, values } = await readAllStoreRecords(database, objectStore);
    const found: { key: string; record: Extract<OrgSessionRecord, { kind: 'revoking' }> }[] = [];
    for (const [index, key] of keys.entries()) {
      const record = recordSchema.safeParse(values[index]);
      if (
        record.success &&
        record.data.kind === 'revoking' &&
        record.data.accountId === identity.accountId &&
        record.data.organizationId === identity.organizationId
      ) {
        const keyText = recordKeySchema.parse(key);
        found.push({ key: keyText, record: record.data });
      }
    }
    return found;
  });
}

export async function deleteOrgRecord(environment: UtsEnvironment, key: string): Promise<void> {
  await writeAt(environment, key);
}

export interface KeyedOrgSession {
  readonly key: string;
  readonly record: OrgSessionRecord;
}

/** Every organization grant of one account, with the key it is stored at, for remote retirement. */
export function listOrgSessions(
  environment: UtsEnvironment,
  accountId: string
): Promise<readonly KeyedOrgSession[]> {
  return storePool.withStore(environment, async database => {
    const { keys, values } = await readAllStoreRecords(database, objectStore);
    const entryAt = (key: IDBValidKey, index: number): KeyedOrgSession | undefined => {
      const parsed = recordSchema.safeParse(values[index]);
      if (!parsed.success) {
        return undefined;
      }
      const record = normalizeOrgRecord(parsed.data);
      const subject = record.kind === 'active' ? record.account.subject : record.accountId;
      return subject === accountId ? { key: recordKeySchema.parse(key), record } : undefined;
    };
    const found = keys.flatMap((key, index) => {
      const entry = entryAt(key, index);
      return entry === undefined ? [] : [entry];
    });
    return found;
  });
}
