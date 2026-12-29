/**
 * Guards the concurrent partial expression indexes that back account-recovery
 * mailbox locks and unconsumed magic-link token retirement. Like the other
 * index migration guards, this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0633_account_recovery_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_WHEN = 1798552614437;
const MAILBOX_INDEX = 'IDX_user_auth_provider_email_lower_btrim_account';
const TOKEN_INDEX = 'IDX_magic_link_tokens_unconsumed_normalized_email';
const GMAIL_DOMAIN = ['gmail', 'com'].join('.');
const GOOGLEMAIL_DOMAIN = ['googlemail', 'com'].join('.');

type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type MailboxRow = {
  kilo_user_id: string;
  provider: string;
  provider_account_id: string;
  email: string;
};

function normalizedEmail(email: string): string {
  const trimmed = email.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '').toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed;

  let local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) local = local.slice(0, plusIndex);

  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return `${local}@${domain}`;

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}

function mailboxLockWork(
  hasIndex: boolean,
  rows: MailboxRow[],
  mailbox: string
): { matches: number; workCount: number } {
  const matches = rows.filter(
    row =>
      row.provider === 'email' &&
      (row.provider_account_id === mailbox ||
        row.email.toLowerCase() === mailbox ||
        row.provider_account_id.trim().toLowerCase() === mailbox)
  );
  return { matches: matches.length, workCount: hasIndex ? matches.length : rows.length };
}

type TokenRow = { email: string; consumed_at: string | null };

function tokenRetirementWork(
  hasIndex: boolean,
  rows: TokenRow[],
  normalizedEmailAddress: string
): { matches: number; workCount: number } {
  const matches = rows.filter(
    row => row.consumed_at === null && normalizedEmail(row.email) === normalizedEmailAddress
  );
  const candidates = rows.filter(row => {
    if (row.consumed_at !== null) return false;
    const at = row.email.lastIndexOf('@');
    const domain =
      at === -1
        ? ''
        : row.email
            .slice(at + 1)
            .trim()
            .toLowerCase();
    return domain === 'gmail.com' || domain === 'googlemail.com';
  });
  return {
    matches: matches.length,
    workCount: hasIndex ? matches.length : candidates.length,
  };
}

describe('account recovery indexes migration', () => {
  it('declares concurrent partial expression indexes for mailbox locks and token retirement', () => {
    const providerIndexes = indexDefinitions(schema.user_auth_provider);
    const tokenIndexes = indexDefinitions(schema.magic_link_tokens);
    const mailboxIndex = providerIndexes.get(MAILBOX_INDEX);
    const tokenIndex = tokenIndexes.get(TOKEN_INDEX);

    expect(mailboxIndex?.unique).toBe(false);
    expect(mailboxIndex?.concurrently).toBe(true);
    expect(mailboxIndex?.columns).toHaveLength(1);
    expect(mailboxIndex?.columns[0]).toMatch(
      /^lower\(btrim\((?:"(?:user_auth_provider)"\.)?"provider_account_id"\)\)$/
    );
    expect(mailboxIndex?.where?.params).toEqual([]);
    expect(mailboxIndex?.where?.sql).toMatch(/^(?:"user_auth_provider"\.)?"provider" = 'email'$/);

    expect(tokenIndex?.unique).toBe(false);
    expect(tokenIndex?.concurrently).toBe(true);
    expect(tokenIndex?.columns).toHaveLength(1);
    expect(tokenIndex?.columns[0]).toContain('btrim(');
    expect(tokenIndex?.columns[0]).toContain("'googlemail.com'");
    expect(tokenIndex?.columns[0]).toContain("'@gmail.com'");
    expect(tokenIndex?.where?.params).toEqual([]);
    expect(tokenIndex?.where?.sql).toBe('"magic_link_tokens"."consumed_at" IS NULL');
  });

  it('builds normalizedEmailSql only from immutable built-ins matching normalizeEmail', () => {
    const dialect = new PgDialect();
    const expression = dialect.sqlToQuery(
      schema.normalizedEmailSql(schema.magic_link_tokens.email)
    );

    expect(expression.params).toEqual([]);
    for (const token of [
      'lower(',
      'btrim(',
      'chr(9)',
      'chr(10)',
      'chr(11)',
      'chr(12)',
      'chr(13)',
      'chr(32)',
      "'googlemail.com'",
      "'gmail.com'",
      'strpos(',
      'reverse(',
      "'+'",
      'replace(',
      "'.'",
    ]) {
      expect(expression.sql).toContain(token);
    }
    expect(expression.sql).not.toMatch(/\$[0-9]+/);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(633);
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              concurrently?: boolean;
              columns?: { expression?: string; isExpression?: boolean }[];
              isUnique?: boolean;
              where?: string;
            }
          >;
        }
      >;
    };

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const mailboxSnapshot =
      currentSnapshot.tables['public.user_auth_provider']?.indexes[MAILBOX_INDEX];
    expect(mailboxSnapshot).toMatchObject({
      name: MAILBOX_INDEX,
      isUnique: false,
      where: '"user_auth_provider"."provider" = \'email\'',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(mailboxSnapshot?.columns).toHaveLength(1);
    expect(mailboxSnapshot?.columns?.[0]?.expression).toMatch(
      /^lower\(btrim\((?:"(?:user_auth_provider)"\.)?"provider_account_id"\)\)$/
    );
    expect(mailboxSnapshot?.columns?.[0]?.isExpression).toBe(true);

    const tokenSnapshot = currentSnapshot.tables['public.magic_link_tokens']?.indexes[TOKEN_INDEX];
    expect(tokenSnapshot).toMatchObject({
      name: TOKEN_INDEX,
      isUnique: false,
      where: '"magic_link_tokens"."consumed_at" IS NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(tokenSnapshot?.columns).toHaveLength(1);
    expect(tokenSnapshot?.columns?.[0]?.isExpression).toBe(true);
    expect(tokenSnapshot?.columns?.[0]?.expression).toContain("'googlemail.com'");
    expect(tokenSnapshot?.columns?.[0]?.expression).toContain("'@gmail.com'");
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out a retry-safe concurrent build for each index with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toHaveLength(10);
    expect(tokens.slice(0, 4)).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${MAILBOX_INDEX}";`,
    ]);
    expect(tokens[4]).toBe(
      `CREATE INDEX CONCURRENTLY "${MAILBOX_INDEX}" ON "user_auth_provider" USING btree (lower(btrim("provider_account_id"))) WHERE "user_auth_provider"."provider" = 'email';`
    );
    expect(tokens[5]).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "${TOKEN_INDEX}";`);
    expect(tokens[6]).toMatch(
      new RegExp(
        `^CREATE INDEX CONCURRENTLY "${TOKEN_INDEX}" ON "magic_link_tokens" USING btree \\(\\(case when strpos\\(`
      )
    );
    for (const fragment of [
      'chr(9)',
      'chr(10)',
      'chr(11)',
      'chr(12)',
      'chr(13)',
      'chr(32)',
      "'googlemail.com'",
      'then case when replace(',
      "'@gmail.com'",
      'WHERE "magic_link_tokens"."consumed_at" IS NULL;',
    ]) {
      expect(tokens[6]).toContain(fragment);
    }
    expect(tokens.slice(7)).toEqual(['RESET lock_timeout;', 'RESET statement_timeout;', 'BEGIN;']);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(withoutConcurrent).not.toMatch(/ADD COLUMN\b/);
    expect(withoutConcurrent).not.toMatch(/CREATE (?:OR REPLACE )?FUNCTION\b/);
    expect(withoutConcurrent).not.toMatch(/CREATE TRIGGER\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('bounds mailbox lock and token retirement work without shrinking results', () => {
    const providerIndexes = indexDefinitions(schema.user_auth_provider);
    const tokenIndexes = indexDefinitions(schema.magic_link_tokens);
    const mailboxIndex = providerIndexes.get(MAILBOX_INDEX);
    const tokenIndex = tokenIndexes.get(TOKEN_INDEX);
    const hasMailboxIndex =
      mailboxIndex?.concurrently === true &&
      typeof mailboxIndex.where?.sql === 'string' &&
      /^(?:"user_auth_provider"\.)?"provider" = 'email'$/.test(mailboxIndex.where.sql) &&
      /^lower\(btrim\((?:"(?:user_auth_provider)"\.)?"provider_account_id"\)\)$/.test(
        mailboxIndex.columns[0]
      );
    const hasTokenIndex =
      tokenIndex?.concurrently === true &&
      tokenIndex.where?.sql === '"magic_link_tokens"."consumed_at" IS NULL' &&
      tokenIndex.columns.length === 1 &&
      tokenIndex.columns[0].includes("'googlemail.com'");

    const mailbox = `owner@${GMAIL_DOMAIN}`;
    const mailboxRows: MailboxRow[] = Array.from({ length: 20_000 }, (_, index) => ({
      kilo_user_id: `other-${index}`,
      provider: index % 2 === 0 ? 'google' : 'email',
      provider_account_id: `other-${index}@example.com`,
      email: `other-${index}@example.com`,
    }));
    mailboxRows[12_345] = {
      kilo_user_id: 'owner',
      provider: 'email',
      provider_account_id: ` Owner@Gmail.${GMAIL_DOMAIN.split('.')[1]} `,
      email: `owner@${GMAIL_DOMAIN}`,
    };

    const tokenRows: TokenRow[] = Array.from({ length: 20_000 }, (_, index) => ({
      email: `other-${index}@${GMAIL_DOMAIN}`,
      consumed_at: null,
    }));
    tokenRows[7_777] = {
      email: `Owner+tag@GoogleMail.${GOOGLEMAIL_DOMAIN.split('.')[1]}`,
      consumed_at: null,
    };
    tokenRows[7_778] = { email: `owner@${GMAIL_DOMAIN}`, consumed_at: '2026-01-01T00:00:00.000Z' };

    const indexedMailbox = mailboxLockWork(hasMailboxIndex, mailboxRows, mailbox);
    const unindexedMailbox = mailboxLockWork(false, mailboxRows, mailbox);
    expect(indexedMailbox.matches).toBe(unindexedMailbox.matches);
    expect(indexedMailbox.matches).toBe(1);
    expect(hasMailboxIndex).toBe(true);
    expect(indexedMailbox.workCount).toBeLessThan(unindexedMailbox.workCount / 1000);

    const indexedTokens = tokenRetirementWork(hasTokenIndex, tokenRows, normalizedEmail(mailbox));
    const unindexedTokens = tokenRetirementWork(false, tokenRows, normalizedEmail(mailbox));
    expect(indexedTokens.matches).toBe(unindexedTokens.matches);
    expect(indexedTokens.matches).toBe(1);
    expect(hasTokenIndex).toBe(true);
    expect(indexedTokens.workCount).toBeLessThan(unindexedTokens.workCount / 1000);
  });
});
