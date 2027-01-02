import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  isUsableGradedResult,
  minimumPromptRevisionFloorSql,
  minimumPromptRevisionsCteSql,
  reusablePendingOutputPayloadSql,
  usableGradedResultSql,
} from './case-reuse-predicates';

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

describe('reusable pending-output payload predicate', () => {
  it('accepts only a clean successful result with exact JSON types', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('CREATE TABLE pending (payload TEXT NOT NULL)');
      const insert = sqlite.prepare('INSERT INTO pending (payload) VALUES (?)');
      const select = sqlite.prepare(
        `SELECT (${reusablePendingOutputPayloadSql('pending')}) AS reusable FROM pending`
      );
      const cases: Array<[string, boolean]> = [
        ['{"result":{"exitCode":0,"timedOut":false}}', true],
        ['{"result":{"exitCode":-0,"timedOut":false}}', true],
        ['{"result":{"exitCode":0,"timedOut":false,"unavailableModelId":null}}', true],
        ['{invalid', false],
        ['{"other":true}', false],
        ['{}', false],
        ['[]', false],
        ['"text"', false],
        ['{"result":null}', false],
        ['{"result":{"exitCode":1,"timedOut":false}}', false],
        ['{"result":{"exitCode":0.0,"timedOut":false,"unavailableModelId":null}}', false],
        ['{"result":{"exitCode":"0","timedOut":false}}', false],
        ['{"result":{"exitCode":false,"timedOut":false}}', false],
        ['{"result":{"timedOut":false}}', false],
        ['{"result":{"exitCode":0,"timedOut":true}}', false],
        ['{"result":{"exitCode":0,"timedOut":0}}', false],
        ['{"result":{"exitCode":0,"timedOut":null}}', false],
        ['{"result":{"exitCode":0}}', false],
        ['{"result":{"exitCode":0,"timedOut":false,"unavailableModelId":"vendor/model"}}', false],
        ['{"result":{"exitCode":0,"timedOut":false,"unavailableModelId":false}}', false],
      ];

      for (const [payload, expected] of cases) {
        sqlite.exec('DELETE FROM pending');
        insert.run(payload);
        const row = select.get() as { reusable: unknown };
        expect(Boolean(row.reusable), payload).toBe(expected);
      }
    } finally {
      sqlite.close();
    }
  });

  it('parses each pending payload once without json_type calls', () => {
    const predicate = reusablePendingOutputPayloadSql('source');
    expect(predicate.match(/\bjson_valid\s*\(/g) ?? []).toHaveLength(1);
    expect(predicate.match(/\bjson_extract\s*\(/g) ?? []).toHaveLength(1);
    expect(predicate).not.toContain('json_type');
  });

  it('references a materialized revision-map CTE instead of expanding json_each per row', () => {
    const floor = minimumPromptRevisionFloorSql({
      sourceCaseIdSql: 'source.case_id',
      sourcePromptRevisionSql: 'source.prompt_revision',
    });
    expect(floor).toContain('minimum_prompt_revisions');
    expect(floor).not.toContain('json_each');

    const cte = minimumPromptRevisionsCteSql();
    expect(cte).toContain('minimum_prompt_revisions AS MATERIALIZED');
    expect(cte.match(/\bjson_each\s*\(/g) ?? []).toHaveLength(1);
  });
});
