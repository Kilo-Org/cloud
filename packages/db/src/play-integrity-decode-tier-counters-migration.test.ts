import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const MIGRATION_TAG = '0548_play_integrity_decode_tier_counters';
const PREVIOUS_TAG = '0547_admin_factory_access';

const migrationsDir = path.join(__dirname, 'migrations');

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
}

describe('play integrity decode tier counters migration', () => {
  it('adds a separate unauthenticated counter alongside the project-wide total', () => {
    const sql = fs.readFileSync(path.join(migrationsDir, `${MIGRATION_TAG}.sql`), 'utf-8');

    expect(sql).toContain(
      'ALTER TABLE "play_integrity_decode_budget" ADD COLUMN "unauthenticated_decodes" integer DEFAULT 0 NOT NULL;'
    );
    expect(sql).toContain(
      'CONSTRAINT "play_integrity_decode_budget_unauthenticated_decodes_nonnegative" CHECK ("play_integrity_decode_budget"."unauthenticated_decodes" >= 0)'
    );
  });

  it('links the journal entry and snapshot to the previous migration', () => {
    const journal = readJson<{
      entries: { idx: number; when: number; tag: string }[];
    }>(path.join(migrationsDir, 'meta', '_journal.json'));
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);

    expect(entry).toBeDefined();
    expect(previous).toBeDefined();
    if (!entry || !previous) throw new Error('missing journal entry');
    expect(entry.idx).toBe(previous.idx + 1);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readJson<{ id: string }>(
      path.join(migrationsDir, 'meta', `${previous.idx.toString().padStart(4, '0')}_snapshot.json`)
    );
    const snapshot = readJson<{
      prevId: string;
      tables: Record<
        string,
        {
          columns: Record<string, { type: string; notNull: boolean; default?: number }>;
          checkConstraints: Record<string, { value: string }>;
        }
      >;
    }>(path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`));

    expect(snapshot.prevId).toBe(previousSnapshot.id);
    const table = snapshot.tables['public.play_integrity_decode_budget'];
    expect(table?.columns.decodes).toMatchObject({ type: 'integer', notNull: true });
    expect(table?.columns.unauthenticated_decodes).toMatchObject({
      type: 'integer',
      notNull: true,
      default: 0,
    });
    expect(
      table?.checkConstraints['play_integrity_decode_budget_unauthenticated_decodes_nonnegative']
        ?.value
    ).toBe('"play_integrity_decode_budget"."unauthenticated_decodes" >= 0');
  });
});
