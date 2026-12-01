import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';

export const UTS_SESSION_STORE = 'kilo-uts-account';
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
  z.object({ kind: z.literal('revoking'), refreshToken: FirstPartyRefreshTokenSchema }),
]);
type StoredRecord = z.infer<typeof schemas>;
type SessionRecord =
  | (Omit<Extract<StoredRecord, { kind: 'active' }>, 'keys'> & { keys: CryptoKeyPair })
  | Extract<StoredRecord, { kind: 'revoking' }>;

let changes: BroadcastChannel | null = null;

export function sessionChanges(): BroadcastChannel {
  return (changes ??= new BroadcastChannel(UTS_SESSION_STORE));
}

function openStore(): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(UTS_SESSION_STORE, 1);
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

export async function readSession() {
  const db = await openStore();
  try {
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
      return;
    }
    const session = schemas.parse(stored);
    return session.kind === 'revoking'
      ? session
      : { ...session, keys: keysSchema.safeParse(session.keys).data };
  } finally {
    db.close();
  }
}

export async function writeSession(record?: SessionRecord, signal?: AbortSignal): Promise<void> {
  const checked = record === undefined ? undefined : schemas.parse(record);
  const db = await openStore();
  try {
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
  } finally {
    db.close();
  }
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin and accepts no target argument.
  sessionChanges().postMessage('changed');
}
