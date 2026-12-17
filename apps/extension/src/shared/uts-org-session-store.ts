/* eslint-disable max-lines -- one module owns the organization grant's store/state machine */
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';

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

const keysSchema = z.object({
  privateKey: z.instanceof(CryptoKey).refine(key => key.type === 'private' && !key.extractable),
  publicKey: z.instanceof(CryptoKey).refine(key => key.type === 'public'),
});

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
  const existing = changes.get(environment);
  if (existing !== undefined) {
    return existing;
  }
  const channel = new BroadcastChannel(utsOrgSessionStore(environment));
  changes.set(environment, channel);
  return channel;
}

function notify(environment: UtsEnvironment, change: OrgSessionChange): void {
  for (const listener of localListeners.get(environment) ?? []) {
    listener(change);
  }
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
  orgSessionChanges(environment).postMessage(change);
}

interface CachedDatabase {
  database: IDBDatabase | undefined;
  readonly expiresAt: number;
  readonly promise: Promise<IDBDatabase>;
}

const DATABASE_MAX_AGE_MS = 5 * 60 * 1000;
const databases = new Map<UtsEnvironment, CachedDatabase>();

function invalidateEntry(environment: UtsEnvironment, entry: CachedDatabase): void {
  if (databases.get(environment) === entry) {
    databases.delete(environment);
  }
}

function invalidateDatabase(environment: UtsEnvironment, database: IDBDatabase): void {
  const entry = databases.get(environment);
  if (entry?.database === database) {
    databases.delete(environment);
  }
}

function openStore(environment: UtsEnvironment): Promise<IDBDatabase> {
  const now = Date.now();
  const cached = databases.get(environment);
  if (cached !== undefined) {
    if (now < cached.expiresAt) {
      return cached.promise;
    }
    databases.delete(environment);
    void cached.promise.then(
      database => {
        database.close();
      },
      () => {}
    );
  }
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const entry: CachedDatabase = {
    database: undefined,
    expiresAt: now + DATABASE_MAX_AGE_MS,
    promise,
  };
  databases.set(environment, entry);
  let request: IDBOpenDBRequest;
  try {
    request = indexedDB.open(utsOrgSessionStore(environment), 1);
  } catch (error) {
    invalidateEntry(environment, entry);
    reject(error);
    return promise;
  }
  request.addEventListener(
    'upgradeneeded',
    () => {
      request.result.createObjectStore(objectStore);
    },
    { once: true }
  );
  request.addEventListener(
    'success',
    () => {
      const database = request.result;
      entry.database = database;
      database.addEventListener(
        'close',
        () => {
          invalidateDatabase(environment, database);
        },
        { once: true }
      );
      database.addEventListener(
        'versionchange',
        () => {
          invalidateDatabase(environment, database);
          database.close();
        },
        { once: true }
      );
      resolve(database);
    },
    { once: true }
  );
  request.addEventListener(
    'error',
    () => {
      invalidateEntry(environment, entry);
      reject(request.error);
    },
    { once: true }
  );
  return promise;
}

function isInvalidStateError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'InvalidStateError';
}

async function openTransaction(
  environment: UtsEnvironment,
  mode: IDBTransactionMode,
  signal?: AbortSignal
): Promise<IDBTransaction> {
  const database = await openStore(environment);
  try {
    signal?.throwIfAborted();
    return database.transaction(objectStore, mode);
  } catch (error) {
    if (!isInvalidStateError(error)) {
      throw error;
    }
    invalidateDatabase(environment, database);
    database.close();
    const replacement = await openStore(environment);
    signal?.throwIfAborted();
    return replacement.transaction(objectStore, mode);
  }
}

/**
 * The record at the live key. An active record whose signing key cannot be read is presented as
 * `revoking`: it can never mint a token, but its refresh credential still has to be revoked and
 * its live slot cleared before a replacement authorization can land.
 */
export async function readOrgSession(
  environment: UtsEnvironment,
  accountId: string,
  organizationId: string
): Promise<OrgSessionRecord | undefined> {
  const transaction = await openTransaction(environment, 'readonly');
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const request = transaction.objectStore(objectStore).get(orgRecordKey(accountId, organizationId));
  request.addEventListener(
    'success',
    () => {
      resolve(request.result);
    },
    { once: true }
  );
  request.addEventListener(
    'error',
    () => {
      reject(request.error);
    },
    { once: true }
  );
  const stored: unknown = await promise;
  if (stored === undefined) {
    return undefined;
  }
  const parsed = recordSchema.parse(stored);
  if (parsed.organizationId !== organizationId) {
    return undefined;
  }
  if (parsed.kind === 'revoking') {
    return parsed;
  }
  if (parsed.account.subject !== accountId) {
    return undefined;
  }
  const keys = keysSchema.safeParse(parsed.keys);
  if (!keys.success) {
    return {
      accountId,
      grantId: parsed.account.grantId,
      kind: 'revoking',
      organizationId,
      refreshToken: parsed.refreshToken,
    };
  }
  return { ...parsed, keys: keys.data };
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
  signal?.throwIfAborted();
  const transaction = await openTransaction(environment, 'readwrite', signal);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  transaction.addEventListener(
    'complete',
    () => {
      resolve();
    },
    { once: true }
  );
  transaction.addEventListener(
    'abort',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const store = transaction.objectStore(objectStore);
  const key = orgRecordKey(identity.accountId, identity.organizationId);
  if (checked === undefined) {
    store.delete(key);
  } else {
    store.put(checked, key);
  }
  await promise;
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
  signal?.throwIfAborted();
  const transaction = await openTransaction(environment, 'readwrite', signal);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  transaction.addEventListener(
    'complete',
    () => {
      resolve();
    },
    { once: true }
  );
  transaction.addEventListener(
    'abort',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const store = transaction.objectStore(objectStore);
  if (checked === undefined) {
    store.delete(key);
  } else {
    store.put(checked, key);
  }
  await promise;
}

/** Moves one live grant to its revoking key in one transaction, then tells the store listeners. */
export async function moveOrgSessionToRetiring(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity,
  record: Extract<OrgSessionRecord, { kind: 'revoking' }>
): Promise<void> {
  const checked = recordSchema.parse(record);
  const transaction = await openTransaction(environment, 'readwrite');
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  transaction.addEventListener(
    'complete',
    () => {
      resolve();
    },
    { once: true }
  );
  transaction.addEventListener(
    'abort',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const store = transaction.objectStore(objectStore);
  store.put(checked, retiringRecordKey(identity, record.grantId ?? null));
  store.delete(orgRecordKey(identity.accountId, identity.organizationId));
  await promise;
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
  const transaction = await openTransaction(environment, 'readonly');
  const { promise, resolve, reject } = Promise.withResolvers<{
    keys: IDBValidKey[];
    values: unknown[];
  }>();
  const store = transaction.objectStore(objectStore);
  const keysRequest = store.getAllKeys();
  const valuesRequest = store.getAll();
  transaction.addEventListener(
    'complete',
    () => {
      resolve({ keys: keysRequest.result, values: valuesRequest.result });
    },
    { once: true }
  );
  transaction.addEventListener(
    'error',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const { keys, values } = await promise;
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
  const transaction = await openTransaction(environment, 'readonly');
  const { promise, resolve, reject } = Promise.withResolvers<{
    keys: IDBValidKey[];
    values: unknown[];
  }>();
  const store = transaction.objectStore(objectStore);
  const keysRequest = store.getAllKeys();
  const valuesRequest = store.getAll();
  transaction.addEventListener(
    'complete',
    () => {
      resolve({ keys: keysRequest.result, values: valuesRequest.result });
    },
    { once: true }
  );
  transaction.addEventListener(
    'error',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const { keys, values } = await promise;
  const entryAt = (key: IDBValidKey, index: number): KeyedOrgSession | undefined => {
    const parsed = recordSchema.safeParse(values[index]);
    if (!parsed.success) {
      return undefined;
    }
    const stored = parsed.data;
    const record: OrgSessionRecord =
      stored.kind === 'revoking'
        ? stored
        : (() => {
            const pair = keysSchema.safeParse(stored.keys);
            if (pair.success) {
              return { ...stored, keys: pair.data };
            }
            // The keys are gone, but the credential still has to be revoked.
            // Present the record as revoking so sign-out revokes and deletes it, not skips it.
            return {
              accountId: stored.account.subject,
              grantId: stored.account.grantId,
              kind: 'revoking',
              organizationId: stored.organizationId,
              refreshToken: stored.refreshToken,
            };
          })();
    const subject = record.kind === 'active' ? record.account.subject : record.accountId;
    return subject === accountId ? { key: recordKeySchema.parse(key), record } : undefined;
  };
  const found = keys.flatMap((key, index) => {
    const entry = entryAt(key, index);
    return entry === undefined ? [] : [entry];
  });
  return found;
}
