import { runInDurableObject } from 'cloudflare:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import sessionMigrations from '../../drizzle/migrations';
import relayMigrations from '../../drizzle-relay/migrations';
import tenantMigrations from '../../drizzle-tenant/migrations';
import { ACTIVE_SESSION_STATUSES, createdSessions } from '../../src/db/tenant-sqlite-schema';
import { getRelayStub } from '../../src/dos/SessionRelayDO';
import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import { migrationsCurrent } from '../../src/dos/migrations';
import { getTenantStub } from '../../src/dos/SessionSyncTenantDO';
import { batch, newSessionID, personal, testEnv } from '../helpers';

type Migrations = typeof sessionMigrations;

/**
 * The journal entries before the named migration, with their own SQL. Pinning the tag keeps a
 * baseline test on the schema it was written for when later migrations are added.
 */
function migrationsBefore(journal: Migrations['journal'], migrations: Migrations, tag: string) {
  const index = journal.entries.findIndex(entry => entry.tag === tag);
  if (index < 0) throw new Error(`Unknown migration tag ${tag}`);
  return {
    journal: { entries: journal.entries.slice(0, index) },
    migrations: migrations.migrations,
  };
}

function columns(db: DrizzleSqliteDODatabase, table: string): string[] {
  return db
    .all<{ name: string }>(sql`SELECT name FROM pragma_table_info(${table})`)
    .map(row => row.name);
}

describe('SessionSyncDO migration', () => {
  it('upgrades an existing session row to the hosted lease columns', async () => {
    const principal = personal(`migrate-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const sourceID = crypto.randomUUID();

    const result = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const journal = migrationsBefore(
        sessionMigrations.journal,
        sessionMigrations,
        '0006_strong_excalibur'
      );
      await migrate(db, journal);
      db.run(sql`
        INSERT INTO session (
          key, session_id, tenant_type, tenant_id, creator_id, source_id, position, revision,
          batches, entity_count, inline_bytes, blob_bytes, tenant_lease, created_at, updated_at,
          last_write_at, deleted_at
        ) VALUES (
          1, ${sessionID}, 'user', ${principal.userID}, ${principal.userID}, ${sourceID}, 7, 3,
          2, 1, 12, 0, 0, 100, 200, 200, NULL
        )
      `);
      db.run(sql`
        INSERT INTO session_roles (principal_id, role) VALUES (${principal.userID}, 'owner')
      `);
      expect(columns(db, 'session')).not.toContain('producer_epoch');

      await migrate(db, sessionMigrations);

      expect(migrationsCurrent(db, sessionMigrations.journal.entries.at(-1)?.when ?? 0)).toBe(true);
      expect(columns(db, 'session')).toEqual(
        expect.arrayContaining([
          'producer_epoch',
          'hosted_allocation_id',
          'last_transition_id',
          'retention_policy',
          'cloud_agent_session_id',
          'created_on_platform',
          'title_override',
          'generated_title',
          'last_activity_at',
        ])
      );
      expect(columns(db, 'blobs')).toContain('producer_epoch');

      const migrated = await instance.getState({ principal, sessionID });
      expect(migrated).toMatchObject({
        ok: true,
        value: { sourceID, position: 7, revision: 3, deleted: false },
      });
      // The migrated row is a local idle session and keeps registering without an allocation.
      expect(
        await instance.register({
          principal,
          sessionID,
          request: { version: 1, sourceID },
        })
      ).toMatchObject({ ok: true, value: { created: false, state: { sourceID } } });
      return true;
    });
    expect(result).toBe(true);
  });
});

describe('SessionRelayDO migration', () => {
  it('orders journal timestamps so existing relay objects still apply later migrations', () => {
    const timestamps = relayMigrations.journal.entries.map(entry => entry.when);
    for (let index = 1; index < timestamps.length; index += 1)
      expect(timestamps[index]).toBeGreaterThan(timestamps[index - 1]);
    expect(timestamps.at(-1)).toBeLessThanOrEqual(Date.now());
  });

  it('adds active mailbox and receipt indexes over existing relay commands', async () => {
    const principal = personal(`migrate-relay-${crypto.randomUUID()}`);
    const stub = getRelayStub(testEnv, principal.tenant, newSessionID());

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      for (const table of [
        'relay_commands',
        'relay_rates',
        'relay_watches',
        'relay_state',
        '__drizzle_migrations',
      ]) {
        db.run(sql.raw(`DROP TABLE IF EXISTS ${table}`));
      }

      await migrate(
        db,
        migrationsBefore(relayMigrations.journal, relayMigrations, '0001_relay_command_indexes')
      );
      db.run(sql`
        INSERT INTO relay_commands (
          command_id, "from", type, payload, bytes, live_only, created_at, expires_at,
          delivered_at, status, finished_at
        ) VALUES
          ('active', 'runner', 'send_message', '{"prompt":"hi"}', 16, 0, 100, 1000, NULL, 'queued', NULL),
          ('receipt', 'runner', 'send_message', NULL, 0, 0, 100, 200, 150, 'delivered', 150)
      `);

      await migrate(db, relayMigrations);

      const indexes = db
        .all<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'relay_commands'`
        )
        .map(index => index.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          'relay_commands_active_idx',
          'relay_commands_finished_idx',
          'relay_commands_receipt_idx',
          'relay_commands_live_only_idx',
          'relay_commands_mailbox_idx',
        ])
      );

      const rows = db.all<{
        command_id: string;
        payload: string | null;
        finished_at: number | null;
      }>(sql`SELECT command_id, payload, finished_at FROM relay_commands ORDER BY command_id`);
      expect(rows).toEqual([
        { command_id: 'active', payload: '{"prompt":"hi"}', finished_at: null },
        { command_id: 'receipt', payload: null, finished_at: 150 },
      ]);

      const plan = (query: string) =>
        db
          .all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${query}`))
          .map(row => row.detail)
          .join('\n');

      const activeExpiry = plan(
        'SELECT expires_at FROM relay_commands WHERE payload IS NOT NULL ORDER BY expires_at ASC LIMIT 1'
      );
      expect(activeExpiry).toContain('relay_commands_active_idx');
      expect(activeExpiry).not.toMatch(/TEMP B-TREE/i);

      const activeTotals = plan(
        'SELECT count(*), sum(bytes) FROM relay_commands WHERE payload IS NOT NULL AND expires_at >= 0'
      );
      expect(activeTotals).toContain('relay_commands_active_idx');

      const receiptExpiry = plan(
        'SELECT finished_at FROM relay_commands WHERE finished_at IS NOT NULL ORDER BY finished_at ASC LIMIT 1'
      );
      expect(receiptExpiry).toContain('relay_commands_finished_idx');
      expect(receiptExpiry).not.toMatch(/TEMP B-TREE/i);

      const receiptRoom = plan(
        'SELECT ordinal FROM relay_commands WHERE payload IS NULL ORDER BY finished_at ASC LIMIT 1'
      );
      expect(receiptRoom).toContain('relay_commands_receipt_idx');
      expect(receiptRoom).not.toMatch(/TEMP B-TREE/i);

      const receiptPrune = plan(
        'DELETE FROM relay_commands WHERE payload IS NULL AND finished_at <= 150'
      );
      expect(receiptPrune).toContain('relay_commands_receipt_idx');

      const liveOnly = plan(
        'SELECT ordinal FROM relay_commands WHERE live_only = 1 AND payload IS NOT NULL LIMIT 1'
      );
      expect(liveOnly).toContain('relay_commands_live_only_idx');
      expect(liveOnly).not.toMatch(/TEMP B-TREE/i);

      const mailbox = plan(
        'SELECT * FROM relay_commands WHERE payload IS NOT NULL ORDER BY ordinal ASC'
      );
      expect(mailbox).toContain('relay_commands_mailbox_idx');
      expect(mailbox).not.toMatch(/TEMP B-TREE/i);
      return true;
    });
    expect(result).toBe(true);
  });
});

describe('SessionSyncTenantDO migration', () => {
  it('adds the summary columns and indexes over an existing creator index', async () => {
    const principal = personal(`migrate-tenant-${crypto.randomUUID()}`);
    const target = JSON.stringify([principal.tenant.type, principal.tenant.id, 'ses_old']);
    const stub = getTenantStub(testEnv, principal.tenant);

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      for (const table of ['created_sessions', 'leases', 'usage', 'user_erasure']) {
        db.run(sql.raw(`DROP TABLE IF EXISTS ${table}`));
      }
      db.run(sql`DROP TABLE IF EXISTS __drizzle_migrations`);

      const journal = migrationsBefore(
        tenantMigrations.journal,
        tenantMigrations,
        '0003_high_frank_castle'
      );
      await migrate(db, journal);
      expect(columns(db, 'created_sessions')).not.toContain('last_activity_at');
      db.run(sql`
        INSERT INTO created_sessions (target, tenant_type, tenant_id, session_id, created_at)
        VALUES (${target}, 'user', ${principal.userID}, 'ses_old', 42)
      `);

      await migrate(db, tenantMigrations);

      expect(columns(db, 'created_sessions')).toEqual(
        expect.arrayContaining([
          'title',
          'status',
          'status_updated_at',
          'updated_at',
          'last_activity_at',
          'cloud_agent_session_id',
          'created_on_platform',
          'deleted_at',
        ])
      );
      const indexes = db.all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'created_sessions'`
      );
      expect(indexes.map(index => index.name)).toEqual(
        expect.arrayContaining([
          'created_sessions_newest',
          'created_sessions_activity',
          'created_sessions_cloud_agent',
          'created_sessions_active',
        ])
      );
      const row = db.get<{ session_id: string; created_at: number; updated_at: number }>(
        sql`SELECT session_id, created_at, updated_at FROM created_sessions WHERE target = ${target}`
      );
      expect(row).toMatchObject({ session_id: 'ses_old', created_at: 42, updated_at: 0 });
      return true;
    });
    expect(result).toBe(true);
  });

  it('adds partial live-row indexes and uses them for summary and listing queries', async () => {
    const principal = personal(`migrate-tenant-live-${crypto.randomUUID()}`);
    const liveTarget = JSON.stringify([principal.tenant.type, principal.tenant.id, 'ses_live']);
    const deletedTarget = JSON.stringify([
      principal.tenant.type,
      principal.tenant.id,
      'ses_deleted',
    ]);
    const stub = getTenantStub(testEnv, principal.tenant);

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      for (const table of ['created_sessions', 'leases', 'usage', 'user_erasure']) {
        db.run(sql.raw(`DROP TABLE IF EXISTS ${table}`));
      }
      db.run(sql`DROP TABLE IF EXISTS __drizzle_migrations`);

      await migrate(
        db,
        migrationsBefore(
          tenantMigrations.journal,
          tenantMigrations,
          '0004_created_sessions_live_indexes'
        )
      );
      db.run(sql`
        INSERT INTO created_sessions (
          target, tenant_type, tenant_id, session_id, created_at, last_activity_at, deleted_at
        ) VALUES
          (${liveTarget}, ${principal.tenant.type}, ${principal.tenant.id}, 'ses_live', 100, 200, NULL),
          (${deletedTarget}, ${principal.tenant.type}, ${principal.tenant.id}, 'ses_deleted', 300, 400, 500)
      `);

      await migrate(db, tenantMigrations);

      const indexes = db.all<{ name: string; sql: string | null }>(
        sql`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'created_sessions'`
      );
      const indexSQL = new Map(indexes.map(index => [index.name, index.sql]));
      expect([...indexSQL.keys()]).toEqual(
        expect.arrayContaining([
          'created_sessions_newest',
          'created_sessions_activity',
          'created_sessions_cloud_agent',
          'created_sessions_active',
          'created_sessions_session_live',
          'created_sessions_activity_live',
          'created_sessions_tenant_newest_live',
          'created_sessions_newest_live',
        ])
      );
      for (const name of [
        'created_sessions_session_live',
        'created_sessions_activity_live',
        'created_sessions_tenant_newest_live',
        'created_sessions_newest_live',
      ]) {
        expect(indexSQL.get(name)).toContain('WHERE "created_sessions"."deleted_at" IS NULL');
      }

      const rows = db.all<{ session_id: string; deleted_at: number | null }>(sql`
        SELECT session_id, deleted_at FROM created_sessions ORDER BY session_id
      `);
      expect(rows).toEqual([
        { session_id: 'ses_deleted', deleted_at: 500 },
        { session_id: 'ses_live', deleted_at: null },
      ]);

      const plan = (query: string) =>
        db
          .all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${query}`))
          .map(row => row.detail)
          .join('\n');

      const summaries = plan(
        "SELECT * FROM created_sessions WHERE tenant_type = 'user' AND tenant_id = 'tenant-live' AND session_id IN ('ses_live', 'ses_missing') AND deleted_at IS NULL"
      );
      expect(summaries).toContain('created_sessions_session_live');
      expect(summaries).not.toContain('created_sessions_activity ');

      const lookup = plan(
        "SELECT * FROM created_sessions WHERE deleted_at IS NULL AND session_id = 'ses_live' ORDER BY last_activity_at DESC, target DESC LIMIT 1"
      );
      expect(lookup).toContain('created_sessions_session_live');

      const summaryList = plan(
        "SELECT * FROM created_sessions WHERE tenant_type = 'user' AND tenant_id = 'tenant-live' AND deleted_at IS NULL ORDER BY last_activity_at DESC, target DESC LIMIT 11"
      );
      expect(summaryList).toContain('created_sessions_activity_live');
      expect(summaryList).not.toMatch(/TEMP B-TREE/i);

      const tenantList = plan(
        "SELECT * FROM created_sessions WHERE deleted_at IS NULL AND tenant_type = 'user' AND tenant_id = 'tenant-live' ORDER BY created_at DESC, target DESC LIMIT 11"
      );
      expect(tenantList).toContain('created_sessions_tenant_newest_live');
      expect(tenantList).not.toMatch(/TEMP B-TREE/i);

      const allTenantsList = plan(
        'SELECT * FROM created_sessions WHERE deleted_at IS NULL ORDER BY created_at DESC, target DESC LIMIT 11'
      );
      expect(allTenantsList).toContain('created_sessions_newest_live');
      expect(allTenantsList).not.toMatch(/TEMP B-TREE/i);
      return true;
    });
    expect(result).toBe(true);

    for (const name of [
      'created_sessions_session_live',
      'created_sessions_activity_live',
      'created_sessions_tenant_newest_live',
      'created_sessions_newest_live',
    ]) {
      const index = getTableConfig(createdSessions).indexes.find(
        candidate => candidate.config.name === name
      );
      expect(index).toBeDefined();
      const where = index?.config.where;
      expect(where).toBeDefined();
      if (where === undefined) throw new Error(`Missing ${name} predicate`);
      const serialized = new SQLiteSyncDialect().sqlToQuery(where);
      expect(serialized.params).toEqual([]);
      expect(serialized.sql).toBe('"created_sessions"."deleted_at" IS NULL');
    }
  });

  it('keeps the created_sessions_active index predicate aligned with ACTIVE_SESSION_STATUSES and migration 0003', () => {
    const index = getTableConfig(createdSessions).indexes.find(
      candidate => candidate.config.name === 'created_sessions_active'
    );
    expect(index).toBeDefined();
    const where = index?.config.where;
    expect(where).toBeDefined();
    if (where === undefined) throw new Error('Missing created_sessions_active predicate');

    const expectedWhere = `"created_sessions"."status" IN (${ACTIVE_SESSION_STATUSES.map(status => `'${status}'`).join(', ')})`;
    const serialized = new SQLiteSyncDialect().sqlToQuery(where);
    expect(serialized.params).toEqual([]);
    expect(serialized.sql).toBe(expectedWhere);
    expect(tenantMigrations.migrations.m0003).toContain(
      `CREATE INDEX \`created_sessions_active\` ON \`created_sessions\` (\`tenant_type\`,\`tenant_id\`,\`status\`) WHERE ${expectedWhere};`
    );
  });
});

describe('SessionSyncDO blob attempt upgrade', () => {
  it('keeps an existing attempt row when the blob key becomes per attempt', async () => {
    const principal = personal(`migrate-blob-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const hash = 'a'.repeat(64);

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      await migrate(
        db,
        migrationsBefore(sessionMigrations.journal, sessionMigrations, '0007_lonely_nemesis')
      );
      db.run(sql`
        INSERT INTO blobs (hash, attempt, producer_epoch, bytes, state, deadline, created_at)
        VALUES (${hash}, 'attempt-old', 1, 12, 'ready', 500, 100)
      `);

      await migrate(db, sessionMigrations);

      expect(
        db.get<{ attempt: string; bytes: number; producer_epoch: number; state: string }>(
          sql`SELECT attempt, bytes, producer_epoch, state FROM blobs WHERE hash = ${hash}`
        )
      ).toMatchObject({ attempt: 'attempt-old', bytes: 12, producer_epoch: 1, state: 'ready' });
      // Two attempts of the same hash can coexist, so a fenced attempt keeps its cleanup row
      // while the replacement producer uploads the same content under a new key.
      db.run(sql`
        INSERT INTO blobs (hash, attempt, producer_epoch, bytes, state, deadline, created_at)
        VALUES (${hash}, 'attempt-new', 2, 12, 'pending', 900, 200)
      `);
      expect(
        db.get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM blobs WHERE hash = ${hash}`)
          ?.count
      ).toBe(2);
      return true;
    });
    expect(result).toBe(true);
  });
});

describe('SessionSyncDO receipt tail upgrade', () => {
  it('initializes the run counter from the retained tail and keeps the bound after a write', async () => {
    const principal = personal(`migrate-tail-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const sourceID = crypto.randomUUID();

    const result = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      await migrate(
        db,
        migrationsBefore(sessionMigrations.journal, sessionMigrations, '0006_strong_excalibur')
      );
      db.run(sql`
        INSERT INTO session (
          key, session_id, tenant_type, tenant_id, creator_id, source_id, position, revision,
          batches, entity_count, inline_bytes, blob_bytes, tenant_lease, created_at, updated_at,
          last_write_at, deleted_at
        ) VALUES (
          1, ${sessionID}, 'user', ${principal.userID}, ${principal.userID}, ${sourceID}, 256, 256,
          256, 0, 0, 0, 0, 1000, 1000, 1000, NULL
        )
      `);
      db.run(sql`
        INSERT INTO session_roles (principal_id, role) VALUES (${principal.userID}, 'owner')
      `);
      for (let through = 1; through <= 256; through++) {
        db.run(sql`
          INSERT INTO receipts (batch_id, digest, after, through, revision, changes, committed_at)
          VALUES (${`batch-${through}`}, ${'a'.repeat(64)}, ${through - 1}, ${through}, ${through}, 0, ${through})
        `);
      }

      await migrate(db, sessionMigrations);

      expect(
        db.get<{ run_batches: number }>(sql`SELECT run_batches FROM session`)?.run_batches
      ).toBe(256);
      // The first post-upgrade write prunes its oldest predecessor instead of keeping 257.
      expect(
        await instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(batch(sourceID, 256, 257, [])),
        })
      ).toMatchObject({ ok: true });
      expect(db.get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM receipts`)?.count).toBe(
        256
      );
      expect(
        db.get<{ oldest: number }>(sql`SELECT MIN(through) AS oldest FROM receipts`)?.oldest
      ).toBe(2);
      expect(
        db.get<{ newest: number }>(sql`SELECT MAX(through) AS newest FROM receipts`)?.newest
      ).toBe(257);
      return true;
    });
    expect(result).toBe(true);
  });
});
