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

function openStore(environment: UtsEnvironment): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(utsOrgSessionStore(environment), 1);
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
  return promise;
}

function parsedRecord(stored: unknown): OrgSessionRecord | undefined {
  if (stored === undefined) {
    return undefined;
  }
  const parsed = recordSchema.parse(stored);
  return parsed.kind === 'revoking' ? parsed : { ...parsed, keys: keysSchema.parse(parsed.keys) };
}

export async function readOrgSession(
  environment: UtsEnvironment,
  accountId: string,
  organizationId: string
): Promise<OrgSessionRecord | undefined> {
  const database = await openStore(environment);
  try {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const request = database
      .transaction(objectStore)
      .objectStore(objectStore)
      .get(orgRecordKey(accountId, organizationId));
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
    const record = parsedRecord(await promise);
    if (
      record === undefined ||
      record.organizationId !== organizationId ||
      (record.kind === 'active' && record.account.subject !== accountId)
    ) {
      return undefined;
    }
    return record;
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
  const checked = record === undefined ? undefined : recordSchema.parse(record);
  const database = await openStore(environment);
  try {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const transaction = database.transaction(objectStore, 'readwrite');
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
  } finally {
    database.close();
  }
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
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const transaction = database.transaction(objectStore, 'readwrite');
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
  } finally {
    database.close();
  }
}

export async function deleteOrgSession(
  environment: UtsEnvironment,
  identity: OrgRecordIdentity
): Promise<void> {
  await deleteOrgRecord(environment, orgRecordKey(identity.accountId, identity.organizationId));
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
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const transaction = database.transaction(objectStore, 'readwrite');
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
    const { promise, resolve, reject } = Promise.withResolvers<{
      keys: IDBValidKey[];
      values: unknown[];
    }>();
    const transaction = database.transaction(objectStore);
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
  } finally {
    database.close();
  }
}

export async function deleteOrgRecord(environment: UtsEnvironment, key: string): Promise<void> {
  await writeAt(environment, key);
}

/** Every organization grant of one account, for a remote retirement before deletion. */
export async function listOrgSessions(
  environment: UtsEnvironment,
  accountId: string
): Promise<readonly OrgSessionRecord[]> {
  const database = await openStore(environment);
  try {
    const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
    const transaction = database.transaction(objectStore);
    const request = transaction.objectStore(objectStore).getAll();
    transaction.addEventListener(
      'complete',
      () => {
        resolve(request.result);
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
    const records = await promise;
    return records.flatMap(value => {
      const parsed = parsedRecord(value);
      if (parsed === undefined) {
        return [];
      }
      const subject = parsed.kind === 'active' ? parsed.account.subject : parsed.accountId;
      return subject === accountId ? [parsed] : [];
    });
  } finally {
    database.close();
  }
}

/** Removes every organization grant of one account, for sign-out or an account switch. */
export async function clearOrgSessions(
  environment: UtsEnvironment,
  accountId: string | null
): Promise<void> {
  if (accountId === null) {
    return;
  }
  const database = await openStore(environment);
  try {
    const { promise, resolve, reject } = Promise.withResolvers<{
      keys: IDBValidKey[];
      values: unknown[];
    }>();
    const transaction = database.transaction(objectStore, 'readwrite');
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
    const removing: IDBValidKey[] = [];
    const removed: OrgSessionChange[] = [];
    for (const [index, key] of keys.entries()) {
      const record = recordSchema.safeParse(values[index]);
      if (record.success) {
        const owned =
          record.data.kind === 'active'
            ? record.data.account.subject === accountId
            : record.data.accountId === accountId;
        if (owned) {
          removing.push(key);
          removed.push({
            accountId,
            organizationId: record.data.organizationId,
          });
        }
      }
    }
    if (removing.length === 0) {
      return;
    }
    const deletion = Promise.withResolvers<void>();
    const deleteTransaction = database.transaction(objectStore, 'readwrite');
    deleteTransaction.addEventListener(
      'complete',
      () => {
        deletion.resolve();
      },
      { once: true }
    );
    deleteTransaction.addEventListener(
      'abort',
      () => {
        deletion.reject(deleteTransaction.error);
      },
      { once: true }
    );
    for (const key of removing) {
      deleteTransaction.objectStore(objectStore).delete(key);
    }
    await deletion.promise;
    for (const change of removed) {
      notify(environment, change);
    }
  } finally {
    database.close();
  }
}
