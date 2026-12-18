import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';

/**
 * The account store of one environment. Each environment gets its own IndexedDB database, lock and
 * change channel, so a grant and device key written by one build can never be read or used by the
 * other.
 */
export function utsSessionStore(environment: UtsEnvironment): string {
  return `kilo-uts-account-${environment}`;
}

const objectStore = 'session';
const recordKey = 'account';
const keysSchema = z.object({
  privateKey: z.instanceof(CryptoKey).refine(key => key.type === 'private' && !key.extractable),
  publicKey: z.instanceof(CryptoKey).refine(key => key.type === 'public'),
});
const schemas = z.discriminatedUnion('kind', [
  z.object({
    account: z.object({ grantId: z.uuid(), subject: z.string().min(1) }),
    keys: z.unknown(),
    kind: z.literal('active'),
    refreshToken: FirstPartyRefreshTokenSchema,
  }),
  z.object({
    grantId: z.uuid().nullable().optional(),
    kind: z.literal('revoking'),
    refreshToken: FirstPartyRefreshTokenSchema,
  }),
]);
type StoredRecord = z.infer<typeof schemas>;
export type StoredUtsSession =
  | (Omit<Extract<StoredRecord, { kind: 'active' }>, 'keys'> & {
      keys: CryptoKeyPair | undefined;
    })
  | Extract<StoredRecord, { kind: 'revoking' }>;

const changes = new Map<UtsEnvironment, BroadcastChannel>();

export function sessionChanges(environment: UtsEnvironment): BroadcastChannel {
  const existing = changes.get(environment);
  if (existing !== undefined) {
    return existing;
  }
  const channel = new BroadcastChannel(utsSessionStore(environment));
  changes.set(environment, channel);
  return channel;
}

const stores = new Map<UtsEnvironment, Promise<IDBDatabase>>();
const maxStores = 2;

function closeDatabase(db: IDBDatabase): void {
  try {
    db.close();
  } catch {
    // The handle is already unusable.
  }
}

function evictStore(environment: UtsEnvironment, promise: Promise<IDBDatabase>): void {
  if (stores.get(environment) === promise) {
    stores.delete(environment);
  }
}

async function closeWhenOpened(promise: Promise<IDBDatabase>): Promise<void> {
  try {
    closeDatabase(await promise);
  } catch {
    // Opening failed, so there is no connection to close.
  }
}

function isInvalidStateError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'InvalidStateError';
}

function openStore(environment: UtsEnvironment): Promise<IDBDatabase> {
  const existing = stores.get(environment);
  if (existing !== undefined) {
    return existing;
  }
  while (stores.size >= maxStores) {
    const oldest = stores.entries().next().value;
    if (oldest === undefined) {
      break;
    }
    stores.delete(oldest[0]);
    void closeWhenOpened(oldest[1]);
  }
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const forget = () => {
    evictStore(environment, promise);
  };
  stores.set(environment, promise);
  const request = (() => {
    try {
      return indexedDB.open(utsSessionStore(environment), 1);
    } catch (error) {
      forget();
      reject(error);
      return null;
    }
  })();
  if (request === null) {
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
      const db = request.result;
      db.addEventListener(
        'versionchange',
        () => {
          forget();
          closeDatabase(db);
        },
        { once: true }
      );
      db.addEventListener(
        'close',
        () => {
          forget();
        },
        { once: true }
      );
      resolve(db);
    },
    { once: true }
  );
  request.addEventListener(
    'error',
    () => {
      forget();
      reject(request.error);
    },
    { once: true }
  );
  return promise;
}

async function withStore<Result>(
  environment: UtsEnvironment,
  operation: (db: IDBDatabase) => Result | Promise<Result>
): Promise<Result> {
  const promise = openStore(environment);
  const db = await promise;
  try {
    return await operation(db);
  } catch (error) {
    if (!isInvalidStateError(error)) {
      throw error;
    }
    evictStore(environment, promise);
    closeDatabase(db);
    const retryPromise = openStore(environment);
    const retryDb = await retryPromise;
    try {
      return await operation(retryDb);
    } catch (retryError) {
      if (isInvalidStateError(retryError)) {
        evictStore(environment, retryPromise);
        closeDatabase(retryDb);
      }
      throw retryError;
    }
  }
}

/** What the stored record turned out to be; a store that cannot be read rejects instead. */
type StoredSessionRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt' }
  | { readonly kind: 'stored'; readonly session: StoredUtsSession };

/**
 * Reads the stored record and parses it. A corrupt record and a store that rejects the read stay
 * apart: Reset may delete only the former, and only after re-reading inside the session lock.
 */
function readSessionState(environment: UtsEnvironment): Promise<StoredSessionRead> {
  return withStore(environment, async db => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const request = db.transaction(objectStore).objectStore(objectStore).get(recordKey);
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
    const stored = await promise;
    if (stored === undefined) {
      return { kind: 'missing' };
    }
    const parsed = schemas.safeParse(stored);
    if (!parsed.success) {
      return { kind: 'corrupt' };
    }
    const session = parsed.data;
    return {
      kind: 'stored',
      session:
        session.kind === 'revoking'
          ? session
          : { ...session, keys: keysSchema.safeParse(session.keys).data },
    };
  });
}

export async function readSession(
  environment: UtsEnvironment
): Promise<StoredUtsSession | undefined> {
  const read = await readSessionState(environment);
  if (read.kind === 'missing') {
    return undefined;
  }
  if (read.kind === 'corrupt') {
    throw new TypeError('The stored UTS session record is corrupt.');
  }
  return read.session;
}

/** Only a record its schema rejects is corrupt; a failed read rejects so nothing is deleted. */
export async function isStoredSessionCorrupt(environment: UtsEnvironment): Promise<boolean> {
  const state = await readSessionState(environment);
  return state.kind === 'corrupt';
}

export async function writeSession(
  environment: UtsEnvironment,
  record?: StoredUtsSession,
  signal?: AbortSignal
): Promise<void> {
  const checked = record === undefined ? undefined : schemas.parse(record);
  await withStore(environment, async db => {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const tx = db.transaction(objectStore, 'readwrite');
    tx.addEventListener(
      'complete',
      () => {
        resolve();
      },
      { once: true }
    );
    tx.addEventListener(
      'abort',
      () => {
        reject(tx.error);
      },
      { once: true }
    );
    const store = tx.objectStore(objectStore);
    const abort = () => {
      try {
        tx.abort();
      } catch (error) {
        // A finished transaction has already committed or aborted.
        if (!(error instanceof DOMException && error.name === 'InvalidStateError')) {
          throw error;
        }
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (checked === undefined) {
        store.delete(recordKey);
      } else {
        store.put(checked, recordKey);
      }
      await promise;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  });
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin and accepts no target argument.
  sessionChanges(environment).postMessage('changed');
}
