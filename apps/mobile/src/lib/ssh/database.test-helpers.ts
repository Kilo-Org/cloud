/* eslint-disable import/no-nodejs-modules -- this helper runs the shipped migrations through real SQL under Node, as `encrypted-kv.test.ts` does */
import { DatabaseSync } from 'node:sqlite';

import { z } from 'zod';

import migrations from '../../../drizzle/migrations';
import { enableForeignKeys } from '../persist/foreign-keys';
import { type SqlValue, type SshDatabase } from './database';

/** The encrypted-database client surface the production store wraps. */
export type SshTestClient = {
  readonly getAllSync: <T>(source: string, ...params: SqlValue[]) => T[];
  readonly runSync: (source: string, ...params: SqlValue[]) => void;
  readonly withTransactionSync: (task: () => void) => void;
};

/**
 * A configured in-memory database, built from the migrations the app ships:
 * this is the same `drizzle/migrations` bundle `encrypted-kv.ts` hands to the
 * migrator, so a migration that moves breaks the suites that use this helper
 * rather than passing against a copy.
 */
export function createSshTestClient(): SshTestClient {
  const migrationBundle = z
    .object({
      journal: z.object({ entries: z.array(z.object({ idx: z.number().int(), tag: z.string() })) }),
      migrations: z.record(z.string(), z.string()),
    })
    .parse(migrations);
  const database = new DatabaseSync(':memory:');
  for (const entry of migrationBundle.journal.entries) {
    const sql = migrationBundle.migrations[`m${String(entry.idx).padStart(4, '0')}`];
    if (!sql) {
      throw new Error(`Missing migration: ${entry.tag}`);
    }
    for (const statement of sql.split('--> statement-breakpoint')) {
      if (statement.trim().length > 0) {
        database.exec(statement);
      }
    }
  }
  // The same order as the app's open path: migrations first, on a connection
  // with enforcement off, then `enableForeignKeys`.
  enableForeignKeys({
    execSync: statement => {
      database.exec(statement);
    },
  });
  return {
    getAllSync: <T>(source: string, ...params: SqlValue[]): T[] =>
      database.prepare(source).all(...params) as T[],
    runSync: (source: string, ...params: SqlValue[]) => {
      database.prepare(source).run(...params);
    },
    withTransactionSync: (task: () => void) => {
      database.exec('BEGIN');
      try {
        task();
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export const DEFAULT_TEST_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

export function createSshDatabaseFromClient(client: SshTestClient, accountId: string): SshDatabase {
  return {
    accountId,
    getAllSync: <T>(source: string, params: SqlValue[]): T[] =>
      client.getAllSync<T>(source, ...params),
    runSync: (source: string, params: SqlValue[]) => {
      client.runSync(source, ...params);
    },
    withTransactionSync: (task: () => void) => {
      client.withTransactionSync(task);
    },
  };
}

export function createSshTestDatabase(accountId: string = DEFAULT_TEST_ACCOUNT_ID): SshDatabase {
  return createSshDatabaseFromClient(createSshTestClient(), accountId);
}

/** Views the same test database from another signed-in account. */
export function scopeSshTestDatabase(db: SshDatabase, accountId: string): SshDatabase {
  return { ...db, accountId };
}
