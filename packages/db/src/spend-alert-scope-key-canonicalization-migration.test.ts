/**
 * Guards the data migration that brings pre-existing mixed-case organization
 * `spend_alert_settings.scope_key` rows onto their canonical lowercase key and
 * removes duplicate rows for the same organization. It reads generated files
 * only, so it runs in the DB-less `workspace-tests` matrix.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const MIGRATION_TAG = '0546_canonicalize_spend_alert_scope_keys';
const PREVIOUS_TAG = '0545_cli_sessions_v2_user_session_index';

type JournalEntry = { idx: number; when: number; tag: string };

function readJournal(): { entries: JournalEntry[] } {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: JournalEntry[] };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`), 'utf-8');
}

describe('spend alert scope key canonicalization migration', () => {
  it('appends after the previous migration with a linked snapshot', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    expect(entry).toBeDefined();
    expect(previous).toBeDefined();
    if (!entry || !previous) throw new Error('missing journal entry');

    expect(entry.idx).toBe(previous.idx + 1);
    expect(entry.when).toBeGreaterThan(previous.when);

    const snapshotPath = path.join(
      __dirname,
      'migrations',
      'meta',
      `${entry.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const previousSnapshotPath = path.join(
      __dirname,
      'migrations',
      'meta',
      `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as {
      id: string;
      prevId: string;
    };
    const previousSnapshot = JSON.parse(fs.readFileSync(previousSnapshotPath, 'utf-8')) as {
      id: string;
    };
    expect(snapshot.prevId).toBe(previousSnapshot.id);
  });

  it('removes duplicate organization rows before rewriting their scope keys', () => {
    const sql = readMigrationSql();
    const deleteAt = sql.search(/DELETE FROM spend_alert_settings/);
    const updateAt = sql.search(/UPDATE spend_alert_settings/);

    expect(deleteAt).toBeGreaterThanOrEqual(0);
    expect(updateAt).toBeGreaterThan(deleteAt);
    expect(sql).toContain('PARTITION BY canonical_key');
    // A row already stored under the canonical key wins, matching what the
    // canonical lookup reads today; otherwise the newest settings row wins.
    expect(sql).toContain('ORDER BY is_canonical DESC, updated_at DESC, id DESC');
    expect(sql).toContain('ranked_scope_keys.scope_rank > 1');
  });

  it('lowercases only organization UUID scope keys and leaves other keys alone', () => {
    const sql = readMigrationSql();

    expect(sql).toContain(
      "scope_key ~ '^org:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'"
    );
    expect(sql).toContain("SET scope_key = 'org:' || lower(substr(scope_key, 5))");
    expect(sql).toContain("AND scope_key <> ('org:' || lower(substr(scope_key, 5)))");
    expect(sql).not.toMatch(/\bALTER TABLE\b|\bCREATE\b|\bDROP\b/);
  });
});
