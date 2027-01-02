import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import {
  claimLegacySshRows,
  normalizeAccountId,
  purgeLegacySshRows,
  type SqlValue,
  type SshDatabase,
  wipeSshRows,
} from './database';
import { getActiveAccountUserId } from '@/lib/auth/active-account-state';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

type EncryptedClient = Awaited<ReturnType<typeof encryptedDatabase>>;

function bindDatabase(
  client: EncryptedClient,
  accountId: string,
  assertActive?: () => void
): SshDatabase {
  const assertAccess = assertActive ?? (() => undefined);
  return {
    get accountId() {
      assertAccess();
      return accountId;
    },
    getAllSync: <T>(source: string, params: SqlValue[]): T[] => {
      assertAccess();
      return client.getAllSync<T>(source, ...params);
    },
    runSync: (source: string, params: SqlValue[]) => {
      assertAccess();
      client.runSync(source, ...params);
    },
    withTransactionSync: (task: () => void) => {
      assertAccess();
      client.withTransactionSync(() => {
        assertAccess();
        task();
      });
    },
    isInTransactionSync: () => {
      assertAccess();
      return client.isInTransactionSync();
    },
  };
}

function requireActiveAccount(accountId: string | null | undefined): string {
  const activeAccountId = getActiveAccountUserId();
  const expected = accountId === undefined ? activeAccountId : normalizeAccountId(accountId);
  if (expected === null || isSignOutActive()) {
    throw new Error('ssh: no authenticated account is active');
  }
  if (activeAccountId !== expected) {
    throw new Error('ssh: the authenticated account changed');
  }
  return expected;
}

/**
 * The device's encrypted database, in the shape the ssh stores query it with.
 *
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`). The handle is bound to the authenticated account,
 * and opening fails closed while no account is signed in. Pass the account the
 * caller was rendered for when a query may outlive an account switch: it must
 * still be the active account before and after the open, and at every use.
 */
export async function sshDatabase(expectedAccountId?: string | null): Promise<SshDatabase> {
  const accountId = requireActiveAccount(expectedAccountId);
  const assertActive = () => {
    if (isSignOutActive() || getActiveAccountUserId() !== accountId) {
      throw new Error('ssh: the authenticated account changed');
    }
  };
  const client = await encryptedDatabase();
  assertActive();
  return bindDatabase(client, accountId, assertActive);
}

/** How long account-boundary cleanup waits for an open unit on the shared connection. */
const SSH_UNIT_WAIT_MS = 5000;

const turn = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, 0);
  return promise;
};

async function ownSshUnit(db: SshDatabase): Promise<void> {
  const until = Date.now() + SSH_UNIT_WAIT_MS;
  while (db.isInTransactionSync() && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop -- each turn lets the write holding the unit finish
    await turn();
  }
  if (db.isInTransactionSync()) {
    throw new Error('ssh: the store did not finish its write, so the ssh rows were not cleared');
  }
}

/**
 * The account-boundary cleanup path runs while no account is active and uses
 * the explicit leaving/claiming account instead, so its handle is deliberately
 * not tied to the live owner.
 */
async function withSharedSshDatabase<T>(operation: (db: SshDatabase) => T): Promise<T> {
  const client = await encryptedDatabase();
  const db = bindDatabase(client, '');
  await ownSshUnit(db);
  return operation(db);
}

/**
 * Clears the leaving account's SSH rows and legacy unscoped rows during
 * sign-out. An unknown leaving account clears every SSH row instead.
 */
export function clearSshRowsForSignOut(accountId: string | null | undefined): Promise<void> {
  return withSharedSshDatabase(db => {
    wipeSshRows(db, accountId);
  });
}

/** Claims legacy unscoped SSH rows for a session restored on cold start. */
export function claimLegacySshRowsForAccount(accountId: string): Promise<void> {
  return withSharedSshDatabase(db => {
    claimLegacySshRows(db, accountId);
  });
}

/** Removes legacy unscoped SSH rows without assigning them to an account. */
export function purgeLegacySshRowsForAccount(): Promise<void> {
  return withSharedSshDatabase(db => {
    purgeLegacySshRows(db);
  });
}

/**
 * Why the on-device store would not open.
 *
 * `locked` is the device's keychain refusing while it is locked: the open waits
 * for unlock, so trying again is what recovers it. `unavailable` is a build
 * without SQLCipher or a database the app could not reopen, which trying again
 * cannot fix: the state says so and offers no Retry.
 */
export type SshStorageFailure = 'locked' | 'unavailable';

export function classifySshStorageFailure(error: unknown): SshStorageFailure {
  if (error instanceof ProtectedDataUnavailableError || !isProtectedDataAvailable()) {
    return 'locked';
  }
  return 'unavailable';
}
