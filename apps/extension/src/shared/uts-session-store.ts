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

function openStore(environment: UtsEnvironment): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(utsSessionStore(environment), 1);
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

export async function readSession(
  environment: UtsEnvironment
): Promise<StoredUtsSession | undefined> {
  const db = await openStore(environment);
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

export async function writeSession(
  environment: UtsEnvironment,
  record?: StoredUtsSession,
  signal?: AbortSignal
): Promise<void> {
  const checked = record === undefined ? undefined : schemas.parse(record);
  const db = await openStore(environment);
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
  sessionChanges(environment).postMessage('changed');
}
