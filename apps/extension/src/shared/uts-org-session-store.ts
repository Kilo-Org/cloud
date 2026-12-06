import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';

/**
 * One environment's organization grants. Each selected organization has its own record under its
 * own id, so two organizations never share a device key, refresh credential or cached token.
 */
export function utsOrgSessionStore(environment: UtsEnvironment): string {
  return `kilo-uts-org-${environment}`;
}

const objectStore = 'sessions';

const keysSchema = z.object({
  privateKey: z.instanceof(CryptoKey).refine(key => key.type === 'private' && !key.extractable),
  publicKey: z.instanceof(CryptoKey).refine(key => key.type === 'public'),
});

const recordSchema = z.object({
  account: z.object({ grantId: z.uuid(), subject: z.string().min(1) }),
  keys: z.unknown(),
  kind: z.literal('active'),
  organizationId: z.uuid(),
  refreshToken: FirstPartyRefreshTokenSchema,
});

type StoredRecord = z.infer<typeof recordSchema>;
export type OrgSessionRecord = Omit<StoredRecord, 'keys'> & { keys: CryptoKeyPair };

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

export async function readOrgSession(
  environment: UtsEnvironment,
  organizationId: string
): Promise<OrgSessionRecord | undefined> {
  const database = await openStore(environment);
  try {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const request = database.transaction(objectStore).objectStore(objectStore).get(organizationId);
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
    const parsed = recordSchema.parse(stored);
    return { ...parsed, keys: keysSchema.parse(parsed.keys) };
  } finally {
    database.close();
  }
}

// eslint-disable-next-line max-params -- environment, organization, record and abort signal are separate inputs
export async function writeOrgSession(
  environment: UtsEnvironment,
  organizationId: string,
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
      store.delete(organizationId);
    } else {
      store.put(checked, organizationId);
    }
    await promise;
  } finally {
    database.close();
  }
}
