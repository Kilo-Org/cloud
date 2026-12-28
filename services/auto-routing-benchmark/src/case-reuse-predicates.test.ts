import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { isUsableGradedResult, usableGradedResultSql } from './case-reuse-predicates';

describe('usable graded-result predicate parity', () => {
  it('matches the SQL predicate for every error, timeout, and exit-code shape', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('CREATE TABLE graded (error TEXT, timed_out INTEGER, exit_code INTEGER)');
      const select = sqlite.prepare(
        `SELECT (${usableGradedResultSql('graded')}) AS usable FROM graded`
      );

      for (const error of [null, '', 'failed'] as const) {
        for (const timedOut of [0, 1] as const) {
          for (const exitCode of [0, 1, null] as const) {
            sqlite.exec('DELETE FROM graded');
            sqlite
              .prepare('INSERT INTO graded (error, timed_out, exit_code) VALUES (?, ?, ?)')
              .run(error, timedOut, exitCode);
            const row = select.get() as { usable: number };
            expect(Boolean(row.usable)).toBe(
              isUsableGradedResult({ error, timed_out: timedOut, exit_code: exitCode })
            );
          }
        }
      }
    } finally {
      sqlite.close();
    }
  });
});
