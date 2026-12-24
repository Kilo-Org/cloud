import { z } from 'zod';

/** What SQLite takes as a bound value here: the ssh tables hold text, numbers, and nulls. */
export type SqlValue = string | number | null;

/** The raw statements these stores use, without an account scope. */
export type SshSqlExecutor = {
  readonly getAllSync: <T>(source: string, params: SqlValue[]) => T[];
  readonly runSync: (source: string, params: SqlValue[]) => void;
  /** Runs `task` as one transaction: a throw rolls every write in it back. */
  readonly withTransactionSync: (task: () => void) => void;
  /** Whether a transaction is already open on this connection. */
  readonly isInTransactionSync: () => boolean;
};

/** A store handle bound to one authenticated account. */
export type SshDatabase = SshSqlExecutor & {
  readonly accountUserId: string;
};

/** The store refuses to open or operate without an authenticated account. */
export class SshAccountRequiredError extends Error {
  override readonly name = 'SshAccountRequiredError';
}

export function requireAccountUserId(accountUserId: string | null | undefined): string {
  const trimmed = accountUserId?.trim() ?? '';
  if (trimmed.length === 0) {
    throw new SshAccountRequiredError('ssh: an authenticated account is required');
  }
  return trimmed;
}

type ReadOptions<S extends z.ZodType> = {
  db: SshDatabase;
  source: string;
  schema: S;
  params?: SqlValue[];
};

export function readRows<S extends z.ZodType>({
  db,
  source,
  schema,
  params = [],
}: ReadOptions<S>): z.infer<S>[] {
  return db.getAllSync<unknown>(source, params).map(row => schema.parse(row));
}

export function readRow<S extends z.ZodType>(options: ReadOptions<S>): z.infer<S> | null {
  return readRows(options)[0] ?? null;
}

type UpdateOptions = {
  db: SshDatabase;
  table: 'ssh_keys' | 'ssh_hosts' | 'ssh_known_hosts' | 'ssh_snippets' | 'ssh_forwards';
  id: string;
  updates: Record<string, SqlValue | undefined>;
};

export function updateRow({ db, table, id, updates }: UpdateOptions): void {
  const entries = Object.entries(updates).filter(
    (entry): entry is [string, SqlValue] => entry[1] !== undefined
  );
  if (entries.length === 0) {
    return;
  }
  const assignments = entries.map(([column]) => `${column} = ?`).join(', ');
  db.runSync(`update ${table} set ${assignments} where id = ? and account_user_id = ?`, [
    ...entries.map(([, value]) => value),
    id,
    db.accountUserId,
  ]);
}

export const booleanColumn = z
  .number()
  .int()
  .transform(value => value !== 0);
export const portSchema = z.number().int().min(1).max(65535);

export function booleanValue(value: boolean | undefined): SqlValue | undefined {
  return value === undefined ? undefined : Number(value);
}
