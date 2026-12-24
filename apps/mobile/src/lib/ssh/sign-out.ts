import { requireAccountUserId, type SshSqlExecutor } from './database';

/** Loaded lazily so pure SSH-store suites never pull in the native database module. */
async function openMaintenanceDatabase(): Promise<SshSqlExecutor> {
  const { sshMaintenanceDatabase } = await import('./store');
  return sshMaintenanceDatabase();
}

/** Child tables first, so deleting a parent never trips a foreign key. */
const SSH_TABLES_CHILD_FIRST = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

function normalizeLeavingUserId(leavingUserId: string | null | undefined): string | null {
  const trimmed = leavingUserId?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Deletes the leaving account's stored SSH rows, plus any legacy unscoped rows,
 * in one child-first transaction. An unknown leaving account wipes every row so
 * nothing can survive an interrupted sign-out.
 */
export function clearSshStoreForSignOut(
  db: SshSqlExecutor,
  leavingUserId: string | null | undefined
): void {
  const userId = normalizeLeavingUserId(leavingUserId);
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      if (userId === null) {
        db.runSync(`delete from ${table}`, []);
      } else {
        db.runSync(`delete from ${table} where account_user_id = ? or account_user_id = ''`, [
          userId,
        ]);
      }
    }
  });
}

/** Opens the maintenance handle and wipes the leaving account's stored SSH rows. */
export async function clearPersistedSshStoreForSignOut(
  leavingUserId: string | null | undefined
): Promise<void> {
  clearSshStoreForSignOut(await openMaintenanceDatabase(), leavingUserId);
}

/**
 * Adopts pre-upgrade rows (stamped with the empty account id) to the restored
 * account. A legacy known-host row that would collide with one the account
 * already trusts is dropped first so the scoped unique index holds.
 */
export function adoptLegacySshRowsForAccount(db: SshSqlExecutor, accountUserId: string): void {
  const userId = requireAccountUserId(accountUserId);
  db.withTransactionSync(() => {
    db.runSync(
      `delete from ssh_known_hosts
       where account_user_id = ''
         and exists (
           select 1 from ssh_known_hosts as scoped
           where scoped.account_user_id = ?
             and scoped.host_pattern = ssh_known_hosts.host_pattern
             and scoped.key_algorithm = ssh_known_hosts.key_algorithm
         )`,
      [userId]
    );
    for (const table of SSH_TABLES_CHILD_FIRST.toReversed()) {
      db.runSync(`update ${table} set account_user_id = ? where account_user_id = ''`, [userId]);
    }
  });
}

export async function adoptPersistedLegacySshRows(accountUserId: string): Promise<void> {
  adoptLegacySshRowsForAccount(await openMaintenanceDatabase(), accountUserId);
}

/** Drops every legacy unscoped row when a fresh account is published. */
export function clearLegacySshRows(db: SshSqlExecutor): void {
  db.withTransactionSync(() => {
    for (const table of SSH_TABLES_CHILD_FIRST) {
      db.runSync(`delete from ${table} where account_user_id = ''`, []);
    }
  });
}

export async function clearPersistedLegacySshRows(): Promise<void> {
  clearLegacySshRows(await openMaintenanceDatabase());
}

/** Wipes every stored SSH row on a signed-out launch. */
export async function clearPersistedSshStoreOnSignedOutLaunch(): Promise<void> {
  clearSshStoreForSignOut(await openMaintenanceDatabase(), null);
}
