import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQL } from 'drizzle-orm';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { PROCESS_STATUSES, requests } from './sqlite-schema';

type Row = Record<string, unknown>;

async function executeMigration(db: DatabaseSync, filename: string): Promise<void> {
  const sql = await readFile(resolve(import.meta.dirname, '../../drizzle', filename), 'utf8');
  for (const statement of sql.split('--> statement-breakpoint')) {
    db.exec(statement);
  }
}

function insertLegacyRows(db: DatabaseSync, includeVariant: boolean): void {
  const insert = db.prepare(
    `INSERT INTO trigger_config (
      trigger_id, namespace, user_id, created_at, is_active, target_type, github_repo,
      mode, model, ${includeVariant ? 'variant, ' : ''}prompt_template, profile_id, auto_commit,
      condense_on_complete, activation_mode, cron_expression, cron_timezone, last_scheduled_at,
      next_scheduled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${includeVariant ? '?, ' : ''}?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const [triggerId, activationMode, cronExpression, variant] of [
    ['legacy-scheduled', 'scheduled', '* * * * *', 'high'],
    ['legacy-webhook', 'webhook', null, null],
  ] as const) {
    insert.run(
      triggerId,
      'user/user-1',
      'user-1',
      '2026-01-01T00:00:00.000Z',
      1,
      'cloud_agent',
      'owner/repo',
      'code',
      'openai/gpt-4.1',
      ...(includeVariant ? [variant] : []),
      'Process {{body}}',
      'profile-1',
      1,
      0,
      activationMode,
      cronExpression,
      'UTC',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:01:00.000Z'
    );
  }
}

describe('trigger config migrations', () => {
  it('adds a nullable execution identity while preserving legacy webhook and scheduled configurations', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
      ]) {
        await executeMigration(db, filename);
      }
      insertLegacyRows(db, true);
      const before = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];
      await executeMigration(db, '0005_open_morph.sql');
      const after = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];
      expect(after).toEqual(before.map(row => ({ ...row, execution_user_id: null })));
      db.prepare('UPDATE trigger_config SET execution_user_id = ? WHERE trigger_id = ?').run(
        'oauth/creator',
        'legacy-webhook'
      );
      expect(
        db
          .prepare('SELECT execution_user_id FROM trigger_config WHERE trigger_id = ?')
          .get('legacy-webhook')
      ).toMatchObject({ execution_user_id: 'oauth/creator' });
    } finally {
      db.close();
    }
  });

  it('preserves legacy webhook and scheduled rows when migrating from 0002 to 0003', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      await executeMigration(db, '0000_lumpy_loners.sql');
      await executeMigration(db, '0001_dear_tombstone.sql');
      await executeMigration(db, '0002_first_mephisto.sql');
      insertLegacyRows(db, false);
      const before = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];

      await executeMigration(db, '0003_sparkling_kate_bishop.sql');
      const after = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];

      expect(after).toEqual(before.map(row => ({ ...row, variant: null })));
    } finally {
      db.close();
    }
  });

  it('preserves existing configurations and variants from 0003 to 0004', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      await executeMigration(db, '0000_lumpy_loners.sql');
      await executeMigration(db, '0001_dear_tombstone.sql');
      await executeMigration(db, '0002_first_mephisto.sql');
      await executeMigration(db, '0003_sparkling_kate_bishop.sql');
      insertLegacyRows(db, true);
      const before = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];

      await executeMigration(db, '0004_bumpy_firebird.sql');
      const after = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];

      expect(after).toEqual(before.map(row => ({ ...row, sandbox_allocation: null })));
    } finally {
      db.close();
    }
  });

  it('adds a nullable environment selection while preserving existing configurations', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
        '0005_open_morph.sql',
        '0006_noisy_daredevil.sql',
      ]) {
        await executeMigration(db, filename);
      }
      insertLegacyRows(db, true);
      const before = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];

      await executeMigration(db, '0007_fresh_manta.sql');
      const after = db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all() as Row[];

      expect(after).toEqual(before.map(row => ({ ...row, environment_id: null })));
      db.prepare('UPDATE trigger_config SET environment_id = ? WHERE trigger_id = ?').run(
        '11111111-1111-4111-8111-111111111111',
        'legacy-webhook'
      );
      expect(
        db
          .prepare('SELECT environment_id FROM trigger_config WHERE trigger_id = ?')
          .get('legacy-webhook')
      ).toMatchObject({ environment_id: '11111111-1111-4111-8111-111111111111' });
    } finally {
      db.close();
    }
  });
});

describe('requests status and created_at covering index', () => {
  it('defines the covering composite index in the Drizzle schema', () => {
    const index = getTableConfig(requests).indexes.find(
      tableIndex => tableIndex.config.name === 'idx_requests_status_created_at_id'
    );
    expect(index).toBeDefined();
    const columns = index?.config.columns ?? [];
    expect(columns).toHaveLength(3);
    expect(columns[0]).toMatchObject({ name: 'process_status' });
    expect(columns[2]).toMatchObject({ name: 'id' });
  });

  it('applies idempotently while preserving data and serves lookups from the covering index', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
        '0005_open_morph.sql',
        '0006_noisy_daredevil.sql',
        '0007_fresh_manta.sql',
        '0008_existing_chat_target.sql',
        '0009_callback_capability.sql',
        '0010_automation_runtime_claim.sql',
        '0011_skip_if_running.sql',
        '0012_requests_created_at_index.sql',
      ]) {
        await executeMigration(db, filename);
      }
      insertLegacyRows(db, true);
      const insertRequest = db.prepare(
        `INSERT INTO requests (
          id, timestamp, method, path, headers, body, process_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const statuses = ['captured', 'inprogress', 'success', 'failed'] as const;
      for (let i = 0; i < 40; i++) {
        insertRequest.run(
          `request-${i}`,
          '2026-01-01T00:00:00.000Z',
          'POST',
          '/',
          '{}',
          '{}',
          statuses[i % statuses.length],
          1700000000 + i
        );
      }
      const requestsBefore = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];
      const triggersBefore = db
        .prepare('SELECT * FROM trigger_config ORDER BY trigger_id')
        .all() as Row[];

      await executeMigration(db, '0013_requests_status_created_at_id_index.sql');
      await executeMigration(db, '0013_requests_status_created_at_id_index.sql');

      expect(db.prepare('SELECT * FROM requests ORDER BY id').all()).toEqual(requestsBefore);
      expect(db.prepare('SELECT * FROM trigger_config ORDER BY trigger_id').all()).toEqual(
        triggersBefore
      );

      const indexColumns = db
        .prepare(`PRAGMA index_xinfo('idx_requests_status_created_at_id')`)
        .all() as { name: string | null; desc: number; key: number }[];
      expect(
        indexColumns.filter(column => column.key === 1).map(column => [column.name, column.desc])
      ).toEqual([
        ['process_status', 0],
        ['created_at', 1],
        ['id', 0],
      ]);

      const retentionPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM requests
           WHERE process_status IN ('success', 'failed')
           ORDER BY created_at DESC LIMIT -1 OFFSET 20`
        )
        .all() as { detail: string }[];
      const retentionDetails = retentionPlan.map(row => row.detail).join('\n');
      expect(retentionDetails).toContain('USING COVERING INDEX idx_requests_status_created_at_id');
      expect(retentionDetails).not.toContain('SCAN requests');

      const activeRunPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM requests
           WHERE process_status IN ('captured', 'inprogress') AND created_at > ? LIMIT 1`
        )
        .all(1700000010) as { detail: string }[];
      const activeRunDetails = activeRunPlan.map(row => row.detail).join('\n');
      expect(activeRunDetails).toContain('USING COVERING INDEX idx_requests_status_created_at_id');
      expect(activeRunDetails).not.toContain('SCAN requests');
    } finally {
      db.close();
    }
  });
});

describe('requests process status schema and constraint parity', () => {
  it('derives the Drizzle enum and CHECK constraint from one status tuple', () => {
    const tableConfig = getTableConfig(requests);
    const statusColumn = tableConfig.columns.find(
      column => column.name === 'process_status'
    ) as unknown as { enumValues?: readonly string[] } | undefined;
    expect(statusColumn).toBeDefined();
    expect(statusColumn?.enumValues).toEqual([...PROCESS_STATUSES]);

    const statusCheck = tableConfig.checks.find(
      check => check.name === 'process_status_check'
    ) as unknown as
      | {
          value?: unknown;
          config?: { sql?: unknown; value?: unknown };
        }
      | undefined;
    expect(statusCheck).toBeDefined();
    const checkValue = statusCheck?.value ?? statusCheck?.config?.sql ?? statusCheck?.config?.value;
    expect(checkValue).toBeDefined();
    const { sql: checkSql } = new SQLiteSyncDialect().sqlToQuery(checkValue as SQL);
    const expected = `process_status in (${PROCESS_STATUSES.map(status => `'${status}'`).join(', ')})`;
    expect(checkSql).toBe(expected);
    expect(checkSql).toBe("process_status in ('captured', 'inprogress', 'success', 'failed')");
  });

  it('accepts every ProcessStatus and rejects unknown statuses in the migrated SQLite schema', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
        '0005_open_morph.sql',
        '0006_noisy_daredevil.sql',
        '0007_fresh_manta.sql',
        '0008_existing_chat_target.sql',
        '0009_callback_capability.sql',
        '0010_automation_runtime_claim.sql',
        '0011_skip_if_running.sql',
        '0012_requests_created_at_index.sql',
        '0013_requests_status_created_at_id_index.sql',
        '0014_requests_idempotency_key.sql',
      ]) {
        await executeMigration(db, filename);
      }
      const insert = db.prepare(
        `INSERT INTO requests (
          id, timestamp, method, path, headers, body, process_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const status of PROCESS_STATUSES) {
        expect(() =>
          insert.run(
            `status-${status}`,
            '2026-01-01T00:00:00.000Z',
            'POST',
            '/',
            '{}',
            '{}',
            status,
            1700000000
          )
        ).not.toThrow();
      }
      expect(() =>
        insert.run(
          'status-invalid',
          '2026-01-01T00:00:00.000Z',
          'POST',
          '/',
          '{}',
          '{}',
          'invalid',
          1700000000
        )
      ).toThrow(/process_status_check|CHECK constraint failed/);
    } finally {
      db.close();
    }
  });
});

describe('requests idempotency_key column and index', () => {
  it('defines idempotency_key and idx_requests_idempotency_key_status in the Drizzle schema', () => {
    const index = getTableConfig(requests).indexes.find(
      tableIndex => tableIndex.config.name === 'idx_requests_idempotency_key_status'
    );
    expect(index).toBeDefined();
    expect(index?.config.columns).toHaveLength(2);
    expect(index?.config.columns[0]).toMatchObject({ name: 'idempotency_key' });
    expect(index?.config.columns[1]).toMatchObject({ name: 'process_status' });
  });

  it('adds nullable idempotency_key while preserving existing rows and indexing lookups', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
        '0005_open_morph.sql',
        '0006_noisy_daredevil.sql',
        '0007_fresh_manta.sql',
        '0008_existing_chat_target.sql',
        '0009_callback_capability.sql',
        '0010_automation_runtime_claim.sql',
        '0011_skip_if_running.sql',
        '0012_requests_created_at_index.sql',
        '0013_requests_status_created_at_id_index.sql',
      ]) {
        await executeMigration(db, filename);
      }
      db.prepare(
        `INSERT INTO requests (
          id, timestamp, method, path, headers, body, process_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'req-legacy',
        '2026-01-01T00:00:00.000Z',
        'POST',
        '/',
        '{}',
        '{}',
        'success',
        1700000000
      );
      const before = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];

      await executeMigration(db, '0014_requests_idempotency_key.sql');
      const after = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];
      expect(after).toEqual(before.map(row => ({ ...row, idempotency_key: null })));

      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id, process_status FROM requests
           WHERE idempotency_key = ? AND process_status IN ('captured', 'inprogress', 'success')
           LIMIT 1`
        )
        .all('cloud:pr:123:sha') as { detail: string }[];
      const details = plan.map(row => row.detail).join('\n');
      expect(details).toContain('idx_requests_idempotency_key_status');
      expect(details).not.toContain('SCAN requests');
    } finally {
      db.close();
    }
  });
});

describe('requests enqueue_pending column', () => {
  it('defines a nullable enqueue_pending column in the Drizzle schema', () => {
    const column = getTableConfig(requests).columns.find(
      tableColumn => tableColumn.name === 'enqueue_pending'
    );
    expect(column).toBeDefined();
    expect(column?.notNull).toBe(false);
  });

  it('adds nullable enqueue_pending while preserving existing rows', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
        '0005_open_morph.sql',
        '0006_noisy_daredevil.sql',
        '0007_fresh_manta.sql',
        '0008_existing_chat_target.sql',
        '0009_callback_capability.sql',
        '0010_automation_runtime_claim.sql',
        '0011_skip_if_running.sql',
        '0012_requests_created_at_index.sql',
        '0013_requests_status_created_at_id_index.sql',
        '0014_requests_idempotency_key.sql',
      ]) {
        await executeMigration(db, filename);
      }
      db.prepare(
        `INSERT INTO requests (
          id, timestamp, method, path, headers, body, process_status, created_at, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'req-legacy',
        '2026-01-01T00:00:00.000Z',
        'POST',
        '/',
        '{}',
        '{}',
        'captured',
        1700000000,
        'legacy-key'
      );
      const before = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];

      await executeMigration(db, '0015_requests_enqueue_pending.sql');
      const after = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];
      expect(after).toEqual(before.map(row => ({ ...row, enqueue_pending: null })));

      db.prepare('UPDATE requests SET enqueue_pending = ? WHERE id = ?').run(1, 'req-legacy');
      expect(
        db.prepare('SELECT enqueue_pending FROM requests WHERE id = ?').get('req-legacy')
      ).toMatchObject({ enqueue_pending: 1 });
    } finally {
      db.close();
    }
  });
});

describe('requests manual_invocation column', () => {
  it('defines a nullable manual_invocation column in the Drizzle schema', () => {
    const column = getTableConfig(requests).columns.find(
      tableColumn => tableColumn.name === 'manual_invocation'
    );
    expect(column).toBeDefined();
    expect(column?.notNull).toBe(false);
  });

  it('adds nullable manual_invocation while preserving existing rows', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const filename of [
        '0000_lumpy_loners.sql',
        '0001_dear_tombstone.sql',
        '0002_first_mephisto.sql',
        '0003_sparkling_kate_bishop.sql',
        '0004_bumpy_firebird.sql',
        '0005_open_morph.sql',
        '0006_noisy_daredevil.sql',
        '0007_fresh_manta.sql',
        '0008_existing_chat_target.sql',
        '0009_callback_capability.sql',
        '0010_automation_runtime_claim.sql',
        '0011_skip_if_running.sql',
        '0012_requests_created_at_index.sql',
        '0013_requests_status_created_at_id_index.sql',
        '0014_requests_idempotency_key.sql',
        '0015_requests_enqueue_pending.sql',
      ]) {
        await executeMigration(db, filename);
      }
      db.prepare(
        `INSERT INTO requests (
          id, timestamp, method, path, headers, body, process_status, created_at, idempotency_key,
          enqueue_pending
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'req-legacy',
        '2026-01-01T00:00:00.000Z',
        'POST',
        '/',
        '{}',
        '{}',
        'captured',
        1700000000,
        'legacy-key',
        1
      );
      const before = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];

      await executeMigration(db, '0016_requests_manual_invocation.sql');
      const after = db.prepare('SELECT * FROM requests ORDER BY id').all() as Row[];
      expect(after).toEqual(before.map(row => ({ ...row, manual_invocation: null })));

      db.prepare('UPDATE requests SET manual_invocation = ? WHERE id = ?').run(1, 'req-legacy');
      expect(
        db.prepare('SELECT manual_invocation FROM requests WHERE id = ?').get('req-legacy')
      ).toMatchObject({ manual_invocation: 1 });
    } finally {
      db.close();
    }
  });
});
