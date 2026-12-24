import { encryptedDatabase } from '@/lib/persist/encrypted-kv';

import { type SqlValue } from './database';

/** The slice of the encrypted database the account-boundary SSH clears use. */
export type SshCredentialDatabase = {
  readonly runSync: (source: string, params: SqlValue[]) => void;
  readonly withTransactionSync: (task: () => void) => void;
};

const SSH_TABLES_CHILD_FIRST = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

/**
 * Deletes every stored SSH row that belongs to `departingUserId`, plus any
 * legacy unscoped row, in one transaction. An unknown departing account deletes
 * every SSH row so nothing can survive an account boundary. Child tables go
 * before their parents so foreign keys never block the clear.
 */
export function clearSshRowsForAccount(
  db: SshCredentialDatabase,
  departingUserId: string | null
): void {
  const userId = departingUserId?.trim() ?? '';
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      if (userId.length === 0) {
        db.runSync(`delete from ${table}`, []);
      } else {
        db.runSync(`delete from ${table} where user_id = ? or user_id is null`, [userId]);
      }
    }
  });
}

/** Deletes only legacy rows written before SSH rows were account-scoped. */
export function clearLegacySshRows(db: SshCredentialDatabase): void {
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      db.runSync(`delete from ${table} where user_id is null`, []);
    }
  });
}

/**
 * Adopts legacy unscoped SSH rows into `userId` in one transaction. Used on
 * startup session restore so an upgrade keeps the signed-in account's data
 * before any SSH screen mounts.
 */
export function adoptLegacySshRows(db: SshCredentialDatabase, userId: string): void {
  const normalized = userId.trim();
  if (normalized.length === 0) {
    throw new Error('ssh: no authenticated account');
  }
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      db.runSync(`update ${table} set user_id = ? where user_id is null`, [normalized]);
    }
  });
}

async function openCredentialsDatabase(): Promise<SshCredentialDatabase> {
  const client = await encryptedDatabase();
  return {
    runSync: (source, params) => {
      client.runSync(source, ...params);
    },
    withTransactionSync: task => {
      client.withTransactionSync(task);
    },
  };
}

/** Sign-out / account-switch wipe of the departing account's stored credentials. */
export async function clearSshCredentialsForSignOut(departingUserId: string | null): Promise<void> {
  clearSshRowsForAccount(await openCredentialsDatabase(), departingUserId);
}

/** Startup signed-out launch and fresh sign-in clear of unscoped legacy rows. */
export async function clearLegacySshCredentials(): Promise<void> {
  clearLegacySshRows(await openCredentialsDatabase());
}

/** Startup restore adoption of pre-scoping SSH rows into the signed-in account. */
export async function adoptLegacySshCredentials(userId: string): Promise<void> {
  adoptLegacySshRows(await openCredentialsDatabase(), userId);
}
