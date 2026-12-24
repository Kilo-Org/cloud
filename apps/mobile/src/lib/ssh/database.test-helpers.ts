/* eslint-disable import/no-nodejs-modules -- this helper runs the shipped migrations through real SQL under Node, as `encrypted-kv.test.ts` does */
import { DatabaseSync } from 'node:sqlite';

import { z } from 'zod';

import migrations from '../../../drizzle/migrations';
import { enableForeignKeys } from '../persist/foreign-keys';
import { requireSshUserId, type SqlValue, type SshDatabase } from './database';

/** The synchronous surface the ssh stores use on the encrypted database. */
export type SshTestClient = Pick<SshDatabase, 'getAllSync' | 'runSync' | 'withTransactionSync'>;

function openMigratedDatabase(): DatabaseSync {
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
  return database;
}

function clientOf(database: DatabaseSync): SshTestClient {
  return {
    getAllSync: <T>(source: string, params: SqlValue[]): T[] =>
      database.prepare(source).all(...params) as T[],
    runSync: (source: string, params: SqlValue[]) => {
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

function scopedDatabase(client: SshTestClient, userId: string): SshDatabase {
  return {
    userId: requireSshUserId(userId),
    getAllSync: client.getAllSync,
    runSync: client.runSync,
    withTransactionSync: client.withTransactionSync,
  };
}

/**
 * The ssh tables on a fresh in-memory database, built from the migrations the
 * app ships: this is the same `drizzle/migrations` bundle `encrypted-kv.ts`
 * hands to the migrator, so a migration that moves breaks the suites that use
 * this helper rather than passing against a copy.
 */
export function createSshTestDatabase(userId = 'user-1'): SshDatabase {
  return scopedDatabase(clientOf(openMigratedDatabase()), userId);
}

/**
 * One migrated in-memory database shared by several account-scoped handles,
 * for isolation tests that must prove two accounts on the same device never
 * observe each other's rows.
 */
export function createSshTestDatabases(
  userIds: readonly [string, string]
): [SshDatabase, SshDatabase];
export function createSshTestDatabases(
  userIds: readonly [string, ...string[]]
): [SshDatabase, ...SshDatabase[]];
export function createSshTestDatabases(userIds: readonly string[]): SshDatabase[] {
  const client = clientOf(openMigratedDatabase());
  const [first, ...rest] = userIds;
  if (first === undefined) {
    throw new Error('createSshTestDatabases requires at least one account');
  }
  return [scopedDatabase(client, first), ...rest.map(userId => scopedDatabase(client, userId))];
}

/** One migrated in-memory database and its raw client, for store cleanup tests. */
export function createSshTestBackend(): {
  client: SshTestClient;
  dbFor: (userId: string) => SshDatabase;
} {
  const client = clientOf(openMigratedDatabase());
  return { client, dbFor: userId => scopedDatabase(client, userId) };
}
