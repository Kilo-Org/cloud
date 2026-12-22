import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import drizzleConfig from '../drizzle.config.js';
import { checkMigrations, watchedMigrationPaths } from '../scripts/check-migrations.js';
import { inlineMigrations } from '../scripts/inline-migrations.js';
import { INLINED_MIGRATIONS_PATH, MIGRATIONS_DIR } from '../scripts/migration-paths.js';

const packageRoot = join(import.meta.dirname, '..');

const withTempMigrationRepo = (run: (tempRoot: string) => void): void => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'harness-sdk-migrations-'));
  try {
    const migrationsDest = join(tempRoot, MIGRATIONS_DIR);
    const inlinedDest = join(tempRoot, INLINED_MIGRATIONS_PATH);

    cpSync(join(packageRoot, MIGRATIONS_DIR), migrationsDest, { recursive: true });
    mkdirSync(dirname(inlinedDest), { recursive: true });
    inlineMigrations(tempRoot);

    const git = (...args: readonly string[]): string =>
      execFileSync('git', args, { cwd: tempRoot, encoding: 'utf8' });

    git('init', '-b', 'main');
    git('add', '--', MIGRATIONS_DIR, INLINED_MIGRATIONS_PATH);
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'baseline');

    run(tempRoot);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
};

describe('migration path consolidation', () => {
  it('aligns drizzle config, drift check, and checked-in artifacts on the canonical paths', () => {
    expect(drizzleConfig.out).toBeDefined();
    expect(resolve(packageRoot, drizzleConfig.out ?? '')).toBe(
      resolve(packageRoot, MIGRATIONS_DIR)
    );
    expect(watchedMigrationPaths).toEqual([MIGRATIONS_DIR, INLINED_MIGRATIONS_PATH]);
    expect(existsSync(join(packageRoot, MIGRATIONS_DIR, 'meta', '_journal.json'))).toBe(true);
    expect(existsSync(join(packageRoot, INLINED_MIGRATIONS_PATH))).toBe(true);
  });

  it('passes drift check when regenerated migrations match the committed baseline', () => {
    withTempMigrationRepo(tempRoot => {
      const result = checkMigrations(tempRoot, () => {
        const { count, target } = inlineMigrations(tempRoot);
        expect(count).toBeGreaterThan(0);
        expect(target).toBe(join(tempRoot, INLINED_MIGRATIONS_PATH));
      });

      expect(result.ok).toBe(true);
      expect(result.message).toContain('the migrations match the schema');
    });
  });

  it('reports drift when regeneration adds SQL or updates the inlined migrations module', () => {
    withTempMigrationRepo(tempRoot => {
      const journalPath = join(tempRoot, MIGRATIONS_DIR, 'meta', '_journal.json');
      const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
        entries: {
          idx: number;
          version: string;
          when: number;
          tag: string;
          breakpoints: boolean;
        }[];
      };
      const nextTag = '9999_drift_check_probe';

      const result = checkMigrations(tempRoot, () => {
        writeFileSync(
          join(tempRoot, MIGRATIONS_DIR, `${nextTag}.sql`),
          'CREATE TABLE drift_probe (id TEXT PRIMARY KEY);\n'
        );
        journal.entries.push({
          idx: journal.entries.length,
          version: '6',
          when: 0,
          tag: nextTag,
          breakpoints: true,
        });
        writeFileSync(journalPath, JSON.stringify(journal, null, 2));
        inlineMigrations(tempRoot);
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain(MIGRATIONS_DIR);
      expect(result.message).toContain(INLINED_MIGRATIONS_PATH);
      expect(result.message).toContain(`${nextTag}.sql`);
    });
  });

  it('refuses to run regeneration when watched migration paths are already dirty', () => {
    withTempMigrationRepo(tempRoot => {
      const inlinedDest = join(tempRoot, INLINED_MIGRATIONS_PATH);
      writeFileSync(inlinedDest, `${readFileSync(inlinedDest, 'utf8')}// local edit\n`);

      let regenerated = false;
      const result = checkMigrations(tempRoot, () => {
        regenerated = true;
      });

      expect(regenerated).toBe(false);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('already modified');
      expect(result.message).toContain(INLINED_MIGRATIONS_PATH);
    });
  });
});
