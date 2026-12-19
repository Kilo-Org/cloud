import { runInDurableObject } from 'cloudflare:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it } from 'vitest';

import sessionMigrations from '../../drizzle/migrations';
import tenantMigrations from '../../drizzle-tenant/migrations';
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

  it('adds partial live-row indexes and uses them after upgrading from 0003', async () => {
    const principal = personal(`migrate-live-indexes-${crypto.randomUUID()}`);
    const stub = getTenantStub(testEnv, principal.tenant);

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      for (const table of ['created_sessions', 'leases', 'usage', 'user_erasure']) {
        db.run(sql.raw(`DROP TABLE IF EXISTS ${table}`));
      }
      db.run(sql`DROP TABLE IF EXISTS __drizzle_migrations`);

      await migrate(
        db,
        migrationsBefore(tenantMigrations.journal, tenantMigrations, '0004_live_session_indexes')
      );
      const indexesBefore = db
        .all<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'created_sessions'`
        )
        .map(row => row.name);
      expect(indexesBefore).not.toContain('created_sessions_session_id_live');

      db.run(sql`
        INSERT INTO created_sessions (
          target, tenant_type, tenant_id, session_id, created_at, last_activity_at, deleted_at
        ) VALUES
          ('["user","tenant-1","ses_live_1"]', 'user', 'tenant-1', 'ses_live_1', 100, 500, NULL),
          ('["user","tenant-1","ses_live_2"]', 'user', 'tenant-1', 'ses_live_2', 200, 600, NULL),
          ('["user","tenant-1","ses_deleted"]', 'user', 'tenant-1', 'ses_deleted', 300, 700, 900)
      `);

      await migrate(db, tenantMigrations);

      const indexes = db.all<{ name: string; sql: string }>(
        sql`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'created_sessions'`
      );
      for (const name of [
        'created_sessions_session_id_live',
        'created_sessions_newest_live',
        'created_sessions_activity_live',
      ]) {
        const index = indexes.find(candidate => candidate.name === name);
        expect(index?.sql).toContain('WHERE');
        expect(index?.sql).toContain('deleted_at');
      }

      const explain = (query: string) =>
        db.all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${query}`)).map(row => row.detail);

      expect(
        explain(
          `SELECT * FROM created_sessions WHERE tenant_type = 'user' AND tenant_id = 'tenant-1' AND session_id IN ('ses_live_1', 'ses_live_2') AND deleted_at IS NULL`
        ).join('\n')
      ).toContain('created_sessions_session_id_live');
      expect(
        explain(
          `SELECT * FROM created_sessions WHERE deleted_at IS NULL AND session_id = 'ses_live_1' ORDER BY last_activity_at DESC, target DESC LIMIT 1`
        ).join('\n')
      ).toContain('created_sessions_session_id_live');
      expect(
        explain(
          `SELECT * FROM created_sessions WHERE deleted_at IS NULL ORDER BY created_at DESC, target DESC LIMIT 11`
        ).join('\n')
      ).toContain('created_sessions_newest_live');
      expect(
        explain(
          `SELECT * FROM created_sessions WHERE tenant_type = 'user' AND tenant_id = 'tenant-1' AND deleted_at IS NULL ORDER BY last_activity_at DESC, target DESC LIMIT 11`
        ).join('\n')
      ).toContain('created_sessions_activity_live');

      const live = db
        .all<{ session_id: string }>(sql`
          SELECT session_id FROM created_sessions
          WHERE tenant_type = 'user' AND tenant_id = 'tenant-1' AND deleted_at IS NULL
          ORDER BY last_activity_at DESC, target DESC
        `)
        .map(row => row.session_id);
      expect(live).toEqual(['ses_live_2', 'ses_live_1']);
      return true;
    });
    expect(result).toBe(true);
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
