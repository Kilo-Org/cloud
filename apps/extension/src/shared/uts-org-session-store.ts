import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  cachedBroadcastChannel,
  cryptoKeyPairSchema,
  openDatabase,
  readRecord,
  scanRecords,
  writeRecords,
} from './uts-session-idb';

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
  return cachedBroadcastChannel(changes, environment, utsOrgSessionStore(environment));
}

function notify(environment: UtsEnvironment, change: OrgSessionChange): void {
  for (const listener of localListeners.get(environment) ?? []) {
    listener(change);
  }
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
  orgSessionChanges(environment).postMessage(change);
}

function openStore(environment: UtsEnvironment): Promise<IDBDatabase> {
  return openDatabase(utsOrgSessionStore(environment), objectStore);
}

/**
 * An active record whose signing key cannot be read is presented as `revoking`: it can never mint
 * a token, but its refresh credential still has to be revoked and its live slot cleared before a
 * replacement authorization can land.
 */
function normalizeOrgRecord(record: StoredRecord): OrgSessionRecord {
  if (record.kind === 'revoking') {
    return record;
  }
  const keys = cryptoKeyPairSchema.safeParse(record.keys);
  if (keys.success) {
    return { ...record, keys: keys.data };
  }
  return {
    accountId: record.account.subject,
    grantId: record.account.grantId,
    kind: 'revoking',
    organizationId: record.organizationId,
    refreshToken: record.refreshToken,
  };
}

/** The record at the live key. */
export async function readOrgSession(
  environment: UtsEnvironment,
  accountId: string,
  organizationId: string
): Promise<OrgSessionRecord | undefined> {
  const database = await openStore(environment);
  try {
    const read = await readRecord(
      database,
      objectStore,
      orgRecordKey(accountId, organizationId),
      recordSchema
    );
    if (read.kind === 'missing') {
      return undefined;
    }
    if (read.kind === 'corrupt') {
      throw new TypeError('The stored UTS organization session record is corrupt.');
    }
    const parsed = read.record;
    if (parsed.organizationId !== organizationId) {
      return undefined;
    }
    if (parsed.kind === 'revoking') {
      return parsed;
    }
    if (parsed.account.subject !== accountId) {
      return undefined;
    }
    return normalizeOrgRecord(parsed);
  } finally {
    database.close();
  }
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
  await writeAt(
    environment,
    orgRecordKey(identity.accountId, identity.organizationId),
    record,
    signal
  );
  /* A rotation is not a state change; only a cleared grant re-prompts the panel. */
  if (record === undefined) {
    notify(environment, identity);
  }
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
  const database = await openStore(environment);
  try {
    await writeRecords(database, objectStore, signal, store => {
      if (checked === undefined) {
        store.delete(key);
      } else {
        store.put(checked, key);
      }
    });
  } finally {
    database.close();
  }
}

/** Moves one live grant to its revoking key in one transaction, then tells the store listeners. */
export async function moveOrgSessionToRetiring(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  record: Extract<OrgSessionRecord, { kind: 'revoking' }>
): Promise<void> {
  const checked = recordSchema.parse(record);
  const database = await openStore(environment);
  try {
    await writeRecords(database, objectStore, undefined, store => {
      store.put(checked, retiringRecordKey(identity, record.grantId ?? null));
      store.delete(orgRecordKey(identity.accountId, identity.organizationId));
    });
  } finally {
    database.close();
  }
  notify(environment, { accountId: identity.accountId, organizationId: identity.organizationId });
}

export async function writeRetiringOrgSession(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  record: Extract<OrgSessionRecord, { kind: 'revoking' }>
): Promise<void> {
  await writeAt(environment, retiringRecordKey(identity, record.grantId ?? null), record);
}

export async function listRetiringOrgSessions(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity
): Promise<readonly { key: string; record: Extract<OrgSessionRecord, { kind: 'revoking' }> }[]> {
  const database = await openStore(environment);
  try {
    const entries = await scanRecords(database, objectStore, recordSchema);
    const found: { key: string; record: Extract<OrgSessionRecord, { kind: 'revoking' }> }[] = [];
    for (const { key, record } of entries) {
      if (
        record.kind === 'revoking' &&
        record.accountId === identity.accountId &&
        record.organizationId === identity.organizationId
      ) {
        found.push({ key: recordKeySchema.parse(key), record });
      }
    }
    return found;
  } finally {
    database.close();
  }
}

export async function deleteOrgRecord(environment: UtsEnvironment, key: string): Promise<void> {
  await writeAt(environment, key);
}

export interface KeyedOrgSession {
  readonly key: string;
  readonly record: OrgSessionRecord;
}

/** Every organization grant of one account, with the key it is stored at, for remote retirement. */
export async function listOrgSessions(
  environment: UtsEnvironment,
  accountId: string
): Promise<readonly KeyedOrgSession[]> {
  const database = await openStore(environment);
  try {
    const entries = await scanRecords(database, objectStore, recordSchema);
    const found: KeyedOrgSession[] = [];
    for (const { key, record: stored } of entries) {
      const record = normalizeOrgRecord(stored);
      const subject = record.kind === 'active' ? record.account.subject : record.accountId;
      if (subject === accountId) {
        found.push({ key: recordKeySchema.parse(key), record });
      }
    }
    return found;
  } finally {
    database.close();
  }
}
