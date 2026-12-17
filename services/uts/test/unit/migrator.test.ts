import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateClientOptions, pinMigrationSession } from '../../scripts/migrate';
import { type Migration, MigrationStateError, applyMigrations } from '../../scripts/migrator';

type Row = Record<string, unknown>;

type RecordedQuery = { text: string; values?: unknown[]; queryMode?: string };

class FakeMigrationClient {
  readonly queries: RecordedQuery[] = [];
  readonly applied: { name: string; checksum: string }[] = [];
  failOn?: string;
  onQuery?: (text: string) => void;

  async query(
    config: string | { text: string; queryMode?: string },
    values?: unknown[]
  ): Promise<{ rows: Row[] }> {
    const text = typeof config === 'string' ? config : config.text;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    this.queries.push({ text, values, queryMode });
    this.onQuery?.(text);
    if (this.failOn !== undefined && text.includes(this.failOn)) {
      throw new Error(`failed: ${this.failOn}`);
    }
    const trimmed = text.trim();
    if (trimmed.startsWith('SELECT pg_catalog.pg_try_advisory_lock')) {
      return { rows: [{ locked: true }] };
    }
    if (trimmed === 'ROLLBACK') return { rows: [] };
    if (
      trimmed.includes("to_regclass('uts_migrations.applied') IS NOT NULL AS present") &&
      trimmed.startsWith('SELECT')
    ) {
      return { rows: [{ present: true }] };
    }
    if (trimmed.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: [...this.applied].sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (trimmed.startsWith('INSERT INTO uts_migrations.applied')) {
      const [name, checksum] = values as [string, string];
      this.applied.push({ name, checksum });
      return { rows: [] };
    }
    return { rows: [] };
  }

  asClient(): pg.Client {
    return this as unknown as pg.Client;
  }
}

function migration(name: string, sql: string): Migration {
  return { name, sql, checksum: 'a'.repeat(64) };
}

function texts(client: FakeMigrationClient): string[] {
  return client.queries.map(query => query.text.trim());
}

function indexOfQuery(client: FakeMigrationClient, predicate: (query: RecordedQuery) => boolean) {
  return client.queries.findIndex(predicate);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('UTS migrator', () => {
  it('sets a bounded default lock_timeout inside every transactional migration', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      'drizzle/0001_transactional.sql',
      'SET LOCAL ROLE uts_owner;--> statement-breakpoint\nCREATE TABLE uts.example (id int);'
    );

    const run = await applyMigrations(client.asClient(), [entry]);

    expect(run).toEqual({ applied: [entry.name], alreadyApplied: [] });
    const all = texts(client);
    expect(all).toContain("SET lock_timeout = '5s'");
    const begin = all.indexOf('BEGIN');
    const localLock = all.indexOf("SET LOCAL lock_timeout = '5s'");
    const role = all.indexOf('SET LOCAL ROLE uts_owner');
    const create = indexOfQuery(
      client,
      query => query.text.includes('CREATE TABLE uts.example') && query.queryMode === 'extended'
    );
    const commit = all.indexOf('COMMIT');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(localLock).toBeGreaterThan(begin);
    expect(role).toBeGreaterThan(localLock);
    expect(create).toBeGreaterThan(role);
    expect(commit).toBeGreaterThan(create);
  });

  it('runs opted-in CONCURRENTLY migrations outside a transaction and lifts timeouts per statement', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      'drizzle/0002_concurrent.sql',
      [
        '-- migrator: no-transaction',
        'CREATE INDEX CONCURRENTLY uts_idx ON uts.example (id);',
        '--> statement-breakpoint',
        'DROP INDEX CONCURRENTLY IF EXISTS uts.old_idx;',
      ].join('\n')
    );

    const run = await applyMigrations(client.asClient(), [entry]);

    expect(run).toEqual({ applied: [entry.name], alreadyApplied: [] });
    const all = texts(client);
    expect(all).not.toContain('BEGIN');
    expect(all).not.toContain('COMMIT');
    const role = all.indexOf('SET ROLE uts_owner');
    const create = indexOfQuery(
      client,
      query => query.text.includes('CREATE INDEX CONCURRENTLY') && query.queryMode === 'extended'
    );
    const drop = indexOfQuery(
      client,
      query => query.text.includes('DROP INDEX CONCURRENTLY') && query.queryMode === 'extended'
    );
    expect(role).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(role);
    expect(drop).toBeGreaterThan(create);

    for (const statementIndex of [create, drop]) {
      const around = all.slice(statementIndex - 2, statementIndex + 3);
      expect(around).toEqual([
        'SET lock_timeout = 0',
        'SET statement_timeout = 0',
        all[statementIndex],
        "SET lock_timeout = '5s'",
        'RESET statement_timeout',
      ]);
    }
    const insert = all.indexOf(
      'INSERT INTO uts_migrations.applied (name, checksum) VALUES ($1, $2)'
    );
    const resetRole = all.indexOf('RESET ROLE');
    expect(resetRole).toBeGreaterThan(drop);
    expect(insert).toBeGreaterThan(resetRole);
    expect(client.applied).toEqual([{ name: entry.name, checksum: entry.checksum }]);
  });

  it('restores role and timeouts after a failed non-transactional statement and records nothing', async () => {
    const client = new FakeMigrationClient();
    client.failOn = 'SELECT 1 / 0';
    const entry = migration(
      'drizzle/0003_concurrent_failure.sql',
      [
        '-- migrator: no-transaction',
        'CREATE INDEX CONCURRENTLY uts_idx ON uts.example (id);',
        '--> statement-breakpoint',
        'SELECT 1 / 0;',
      ].join('\n')
    );

    await expect(applyMigrations(client.asClient(), [entry])).rejects.toThrow(
      'failed: SELECT 1 / 0'
    );

    const all = texts(client);
    expect(all).not.toContain('BEGIN');
    expect(all).not.toContain('COMMIT');
    expect(client.applied).toEqual([]);
    const failed = all.findIndex(text => text.includes('SELECT 1 / 0'));
    expect(failed).toBeGreaterThanOrEqual(0);
    expect(all.slice(failed + 1)).toEqual(
      expect.arrayContaining([
        'RESET ROLE',
        "SET lock_timeout = '5s'",
        'RESET statement_timeout',
        'SELECT pg_catalog.pg_advisory_unlock($1)',
      ])
    );
    expect(all.indexOf('INSERT INTO uts_migrations.applied (name, checksum) VALUES ($1, $2)')).toBe(
      -1
    );
  });

  it('rejects transactional Drizzle CONCURRENTLY DDL and invalid non-transactional statements upfront', async () => {
    const transactional = new FakeMigrationClient();
    const concurrent = migration(
      'drizzle/0004_rejected.sql',
      'CREATE UNIQUE INDEX CONCURRENTLY uts_idx ON uts.example (id);'
    );
    await expect(applyMigrations(transactional.asClient(), [concurrent])).rejects.toThrow(
      MigrationStateError
    );
    await expect(applyMigrations(transactional.asClient(), [concurrent])).rejects.toThrow(
      /CONCURRENTLY.*no-transaction/
    );
    expect(texts(transactional)).not.toContain('BEGIN');
    expect(transactional.queries.some(query => query.queryMode === 'extended')).toBe(false);

    const setLocal = new FakeMigrationClient();
    const invalid = migration(
      'drizzle/0005_set_local.sql',
      "-- migrator: no-transaction\nSET LOCAL lock_timeout = '1s';\n--> statement-breakpoint\nSELECT 1;"
    );
    await expect(applyMigrations(setLocal.asClient(), [invalid])).rejects.toThrow(
      /may not use SET LOCAL/
    );
    expect(setLocal.queries.some(query => query.queryMode === 'extended')).toBe(false);

    const empty = new FakeMigrationClient();
    const emptyEntry = migration(
      '0006_empty.sql',
      '-- migrator: no-transaction\n-- only comments\n'
    );
    await expect(applyMigrations(empty.asClient(), [emptyEntry])).rejects.toThrow(/Empty/);
  });

  it('rejects SET LOCAL hidden by comments in non-transactional migrations', async () => {
    for (const statement of [
      "SET /*x*/ LOCAL lock_timeout = '1s';",
      "SET -- comment\nLOCAL lock_timeout = '1s';",
    ]) {
      const client = new FakeMigrationClient();
      const entry = migration(
        'drizzle/0005_comment_set_local.sql',
        `-- migrator: no-transaction\n${statement}\n--> statement-breakpoint\nSELECT 1;`
      );
      await expect(applyMigrations(client.asClient(), [entry])).rejects.toThrow(
        /may not use SET LOCAL/
      );
      expect(client.queries.some(query => query.queryMode === 'extended')).toBe(false);
    }
  });

  it('splits legacy non-transactional migrations on semicolons and validates every statement', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      '0008_legacy_nontransactional.sql',
      '-- migrator: no-transaction\nSET ROLE uts_owner;\nSELECT 1;\nSELECT 2;'
    );

    const run = await applyMigrations(client.asClient(), [entry]);

    expect(run).toEqual({ applied: [entry.name], alreadyApplied: [] });
    const extended = client.queries
      .filter(query => query.queryMode === 'extended')
      .map(query => query.text.trim());
    expect(extended).toEqual(['SET ROLE uts_owner;', 'SELECT 1;', 'SELECT 2;']);
    expect(texts(client)).not.toContain('BEGIN');
    expect(texts(client)).toContain('RESET ROLE');
    expect(client.applied).toEqual([{ name: entry.name, checksum: entry.checksum }]);

    const rejected = new FakeMigrationClient();
    const laterCommit = migration(
      '0009_legacy_later_commit.sql',
      '-- migrator: no-transaction\nSELECT 1;\n/* hidden */ COMMIT;'
    );
    await expect(applyMigrations(rejected.asClient(), [laterCommit])).rejects.toThrow(
      /may not control transactions/
    );
    expect(rejected.queries.some(query => query.queryMode === 'extended')).toBe(false);
  });

  it('splits legacy non-transactional escape strings without shifting statement offsets', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      '0010_legacy_escape.sql',
      [
        '-- migrator: no-transaction',
        String.raw`SELECT E'\\'; SELECT 2;`,
        String.raw`SELECT E'\\\\'; SELECT 3;`,
      ].join('\n')
    );

    const run = await applyMigrations(client.asClient(), [entry]);

    expect(run).toEqual({ applied: [entry.name], alreadyApplied: [] });
    const extended = client.queries
      .filter(query => query.queryMode === 'extended')
      .map(query => query.text.trim());
    expect(extended).toEqual([
      String.raw`SELECT E'\\';`,
      'SELECT 2;',
      String.raw`SELECT E'\\\\';`,
      'SELECT 3;',
    ]);
    expect(texts(client)).not.toContain('BEGIN');
    expect(client.applied).toEqual([{ name: entry.name, checksum: entry.checksum }]);
  });

  it('caps concurrent statement timeouts by the remaining window and restores them on failure', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const bounded = new FakeMigrationClient();
    const boundedEntry = migration(
      'drizzle/0006_deadline_concurrent.sql',
      '-- migrator: no-transaction\nCREATE INDEX CONCURRENTLY uts_idx ON uts.example (id);'
    );
    await applyMigrations(bounded.asClient(), [boundedEntry], () => true, now + 4_000);
    expect(texts(bounded)).toContain('SET lock_timeout = 4000');
    expect(texts(bounded)).toContain('SET statement_timeout = 4000');
    expect(texts(bounded)).toContain("SET lock_timeout = '5s'");
    expect(texts(bounded)).toContain('RESET statement_timeout');

    now = 2_000_000;
    const failed = new FakeMigrationClient();
    failed.failOn = 'CREATE INDEX CONCURRENTLY';
    const failedEntry = migration(
      'drizzle/0007_concurrent_failure.sql',
      '-- migrator: no-transaction\nCREATE INDEX CONCURRENTLY uts_idx ON uts.example (id);'
    );
    await expect(applyMigrations(failed.asClient(), [failedEntry])).rejects.toThrow(
      /failed: CREATE INDEX CONCURRENTLY/
    );
    const all = texts(failed);
    const index = all.findIndex(text => text.includes('CREATE INDEX CONCURRENTLY'));
    expect(index).toBeGreaterThan(0);
    expect(all.slice(index - 2, index)).toEqual([
      'SET lock_timeout = 0',
      'SET statement_timeout = 0',
    ]);
    expect(all.slice(index + 1, index + 3)).toEqual([
      "SET lock_timeout = '5s'",
      'RESET statement_timeout',
    ]);
    expect(all.slice(index + 3)).toContain('RESET ROLE');
    expect(failed.applied).toEqual([]);
  });

  it('parses REINDEX CONCURRENTLY boolean options including off, no, 0 and quoted false', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      'drizzle/0008_reindex_false.sql',
      ['false', 'off', 'no', '0', "'false'", "' false '", "E'false'", '$$false$$', '"off"']
        .map(value => `REINDEX (CONCURRENTLY ${value}) INDEX uts.old_idx;`)
        .join('\n--> statement-breakpoint\n')
    );

    const run = await applyMigrations(client.asClient(), [entry]);

    expect(run).toEqual({ applied: [entry.name], alreadyApplied: [] });
    expect(texts(client)).toContain('BEGIN');
    expect(texts(client)).toContain('COMMIT');

    const mixed = new FakeMigrationClient();
    const mixedEntry = migration(
      'drizzle/0009_reindex_mixed.sql',
      [
        '-- migrator: no-transaction',
        "REINDEX (CONCURRENTLY 'off') INDEX uts.old_idx;",
        '--> statement-breakpoint',
        'REINDEX (CONCURRENTLY on) INDEX uts.old_idx;',
      ].join('\n')
    );
    await applyMigrations(mixed.asClient(), [mixedEntry]);
    expect(texts(mixed).filter(text => text === 'SET lock_timeout = 0')).toHaveLength(1);

    const rejected = new FakeMigrationClient();
    const trueEntry = migration(
      'drizzle/0010_reindex_true.sql',
      'REINDEX (CONCURRENTLY true) INDEX uts.old_idx;'
    );
    await expect(applyMigrations(rejected.asClient(), [trueEntry])).rejects.toThrow(
      /CONCURRENTLY.*no-transaction/
    );
  });

  it('classifies post-target REINDEX CONCURRENTLY and ignores non-option concurrently tokens', async () => {
    for (const statement of [
      'REINDEX TABLE CONCURRENTLY off;',
      'REINDEX SCHEMA CONCURRENTLY no;',
      'REINDEX INDEX CONCURRENTLY f.my_idx;',
    ]) {
      const client = new FakeMigrationClient();
      const entry = migration('drizzle/0011_post_target.sql', statement);
      await expect(applyMigrations(client.asClient(), [entry])).rejects.toThrow(
        /CONCURRENTLY.*no-transaction/
      );
    }

    const nonTransactional = new FakeMigrationClient();
    const optedIn = migration(
      'drizzle/0012_post_target_opted_in.sql',
      '-- migrator: no-transaction\nREINDEX TABLE CONCURRENTLY off;'
    );
    await applyMigrations(nonTransactional.asClient(), [optedIn]);
    expect(texts(nonTransactional)).toContain('SET lock_timeout = 0');

    const transactional = new FakeMigrationClient();
    const options = migration(
      'drizzle/0013_reindex_option_values.sql',
      [
        'REINDEX (TABLESPACE concurrently) INDEX uts.old_idx;',
        '--> statement-breakpoint',
        "REINDEX (CONCURRENTLY E'false') INDEX uts.old_idx;",
      ].join('\n')
    );
    await applyMigrations(transactional.asClient(), [options]);
    expect(texts(transactional)).toContain('BEGIN');
    expect(texts(transactional)).toContain('COMMIT');
  });

  it('keeps the bounded lock_timeout for non-CONCURRENTLY statements in mixed migrations', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      'drizzle/0006_mixed.sql',
      [
        '-- migrator: no-transaction',
        'CREATE INDEX CONCURRENTLY uts_idx ON uts.example (id);',
        '--> statement-breakpoint',
        'ALTER TABLE uts.example ADD COLUMN concurrently text; -- create index concurrently',
        '--> statement-breakpoint',
        'REINDEX (CONCURRENTLY false) INDEX uts.old_idx;',
        '--> statement-breakpoint',
        'DROP INDEX uts.old_idx; -- not concurrently',
      ].join('\n')
    );

    await applyMigrations(client.asClient(), [entry]);

    const all = texts(client);
    expect(all.filter(text => text === 'SET lock_timeout = 0')).toHaveLength(1);
    expect(all.filter(text => text === 'SET statement_timeout = 0')).toHaveLength(1);
    for (const snippet of [
      'ALTER TABLE uts.example ADD COLUMN concurrently text',
      'REINDEX (CONCURRENTLY false) INDEX uts.old_idx',
      'DROP INDEX uts.old_idx',
    ]) {
      const index = all.findIndex(
        text => text.includes(snippet) && text !== 'SET lock_timeout = 0'
      );
      expect(index).toBeGreaterThan(-1);
      expect(all.slice(index - 2, index)).not.toContain('SET lock_timeout = 0');
      expect(client.queries[index]?.queryMode).toBe('extended');
    }
    const create = all.findIndex(text => text.includes('CREATE INDEX CONCURRENTLY uts_idx'));
    expect(all.slice(create - 2, create)).toEqual([
      'SET lock_timeout = 0',
      'SET statement_timeout = 0',
    ]);
  });

  it('rejects only true CONCURRENTLY index DDL in transactional Drizzle migrations', async () => {
    const client = new FakeMigrationClient();
    const entry = migration(
      'drizzle/0007_false_positives.sql',
      [
        'ALTER TABLE uts.example ADD COLUMN concurrently text; -- create index concurrently',
        '--> statement-breakpoint',
        'CREATE INDEX idx ON uts.example (concurrently);',
        '--> statement-breakpoint',
        'DROP INDEX uts.old_idx; -- concurrently',
        '--> statement-breakpoint',
        'REINDEX (CONCURRENTLY false) INDEX uts.old_idx;',
      ].join('\n')
    );

    const run = await applyMigrations(client.asClient(), [entry]);

    expect(run).toEqual({ applied: [entry.name], alreadyApplied: [] });
    const all = texts(client);
    expect(all).toContain('BEGIN');
    expect(all).toContain('COMMIT');
  });

  it('rechecks the approved window before each non-transactional statement', async () => {
    const client = new FakeMigrationClient();
    let now = 1_000_000;
    const deadline = now + 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    client.onQuery = text => {
      if (text.includes('SELECT 1;')) now = deadline + 1;
    };
    const entry = migration(
      '0007_window.sql',
      '-- migrator: no-transaction\nSELECT 1;\n--> statement-breakpoint\nSELECT 2;'
    );

    await expect(applyMigrations(client.asClient(), [entry], () => true, deadline)).rejects.toThrow(
      /window has ended/
    );

    expect(client.queries.some(query => query.text.includes('SELECT 1;'))).toBe(true);
    expect(client.queries.some(query => query.text.includes('SELECT 2;'))).toBe(false);
    expect(client.applied).toEqual([]);
  });
});

describe('migration launcher session policy', () => {
  function sessionClient(settings: Record<string, string>) {
    const queries: string[] = [];
    return {
      queries,
      client: {
        async query(config: string | { text: string }) {
          const text = typeof config === 'string' ? config : config.text;
          queries.push(text);
          const match = /^SHOW (\w+)$/.exec(text);
          if (match?.[1] !== undefined) {
            return { rows: [{ [match[1]]: settings[match[1]] }] };
          }
          return { rows: [] };
        },
      } as unknown as pg.Client,
    };
  }

  it('configures lock_timeout in startup options for apply and read-only sessions', () => {
    expect(migrateClientOptions(true)).toContain('-c lock_timeout=5s');
    expect(migrateClientOptions(true)).toContain('-c search_path=public');
    expect(migrateClientOptions(true)).not.toContain('default_transaction_read_only');
    expect(migrateClientOptions(false)).toContain('-c lock_timeout=5s');
    expect(migrateClientOptions(false)).toContain('-c default_transaction_read_only=on');
  });

  it('pins and verifies lock_timeout after connecting for both session modes', async () => {
    const applied = sessionClient({ search_path: 'public', lock_timeout: '5s' });
    await pinMigrationSession(applied.client, true);
    expect(applied.queries).toEqual([
      'SET search_path = public',
      'SHOW search_path',
      "SET lock_timeout = '5s'",
      'SHOW lock_timeout',
    ]);

    const readOnly = sessionClient({ default_transaction_read_only: 'on', lock_timeout: '5s' });
    await pinMigrationSession(readOnly.client, false);
    expect(readOnly.queries).toEqual([
      'SET default_transaction_read_only = on',
      'SHOW default_transaction_read_only',
      "SET lock_timeout = '5s'",
      'SHOW lock_timeout',
    ]);

    const unpinned = sessionClient({ search_path: 'public', lock_timeout: '0' });
    await expect(pinMigrationSession(unpinned.client, true)).rejects.toThrow(/lock timeout/);
  });
});
