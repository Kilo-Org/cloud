import { z } from 'zod';

/** What SQLite takes as a bound value here: the ssh tables hold text, numbers, and nulls. */
export type SqlValue = string | number | null;

/** The part of an Expo database these stores use, so a test can supply one. */
export type SshDatabase = {
  readonly getAllSync: <T>(source: string, params: SqlValue[]) => T[];
  readonly runSync: (source: string, params: SqlValue[]) => void;
  /** Runs `task` as one transaction: a throw rolls every write in it back. */
  readonly withTransactionSync: (task: () => void) => void;
};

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
  db.runSync(`update ${table} set ${assignments} where id = ?`, [
    ...entries.map(([, value]) => value),
    id,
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

let requestedClearGeneration = 0;
let completedClearGeneration = 0;

/**
 * Arms a persisted SSH store wipe for an account boundary and returns its
 * generation. The wipe stays pending until a completed clear reaches it.
 */
export function markSshStoreClearPending(): number {
  requestedClearGeneration += 1;
  return requestedClearGeneration;
}

/** Whether a boundary has requested a store wipe that has not completed yet. */
export function isSshStoreClearPending(): boolean {
  return completedClearGeneration < requestedClearGeneration;
}

/** The newest requested store-wipe generation. */
export function pendingSshStoreClearGeneration(): number {
  return requestedClearGeneration;
}

/** Whether a wipe through this generation has already completed. */
export function isSshStoreClearComplete(generation: number): boolean {
  return generation <= completedClearGeneration;
}

/** Records that a wipe cleared every row through at least this generation. */
export function markSshStoreClearComplete(generation: number): void {
  if (generation > completedClearGeneration) {
    completedClearGeneration = generation;
  }
}

/** Restores the generation counters to their process-start values. */
export function resetSshStoreClearGenerationsForTests(): void {
  requestedClearGeneration = 0;
  completedClearGeneration = 0;
}

/**
 * Deletes every persisted SSH row in child-before-parent foreign-key order as
 * one transaction, so an account boundary never leaves a partial store behind.
 */
export function clearSshTables(db: SshDatabase): void {
  db.withTransactionSync(() => {
    db.runSync('delete from ssh_forwards', []);
    db.runSync('delete from ssh_snippets', []);
    db.runSync('delete from ssh_known_hosts', []);
    db.runSync('delete from ssh_hosts', []);
    db.runSync('delete from ssh_keys', []);
  });
}
