import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { FirstPartyRefreshTokenSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  cachedBroadcastChannel,
  cryptoKeyPairSchema,
  openDatabase,
  readRecord,
  writeRecords,
} from './uts-session-idb';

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
  return cachedBroadcastChannel(changes, environment, utsSessionStore(environment));
}

function openStore(environment: UtsEnvironment): Promise<IDBDatabase> {
  return openDatabase(utsSessionStore(environment), objectStore);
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
async function readSessionState(environment: UtsEnvironment): Promise<StoredSessionRead> {
  const db = await openStore(environment);
  try {
    const read = await readRecord(db, objectStore, recordKey, schemas);
    if (read.kind !== 'stored') {
      return read;
    }
    const session = read.record;
    return {
      kind: 'stored',
      session:
        session.kind === 'revoking'
          ? session
          : { ...session, keys: cryptoKeyPairSchema.safeParse(session.keys).data },
    };
  } finally {
    db.close();
  }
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
  const db = await openStore(environment);
  try {
    await writeRecords(db, objectStore, signal, store => {
      if (checked === undefined) {
        store.delete(recordKey);
      } else {
        store.put(checked, recordKey);
      }
    });
  } finally {
    db.close();
  }
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin and accepts no target argument.
  sessionChanges(environment).postMessage('changed');
}
