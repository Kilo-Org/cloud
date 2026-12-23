import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  normalizePrStackObservation,
  prStackConflictSet,
  prStackInsertValues,
  prStackRowUpdate,
} from './pr-stack-cache';

const dialect = new PgDialect();

function query(sql: SQL) {
  return dialect.sqlToQuery(sql);
}

describe('pr-stack-cache', () => {
  describe('normalizePrStackObservation', () => {
    it('accepts a complete positive bottom-to-top membership', () => {
      expect(
        normalizePrStackObservation({ number: 7, position: 2, size: 3 }, '2026-02-01T10:00:00Z')
      ).toEqual({
        kind: 'membership',
        membership: { number: 7, position: 2, size: 3 },
        observedAt: '2026-02-01T10:00:00.000Z',
      });
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['all-null members', { number: null, position: null, size: null }],
      ['all-undefined members', { number: undefined, position: undefined, size: undefined }],
    ])('treats %s stack metadata as explicit absence', (_label, raw) => {
      expect(normalizePrStackObservation(raw, '2026-02-01T10:00:00.000Z')).toEqual({
        kind: 'absent',
        observedAt: '2026-02-01T10:00:00.000Z',
      });
    });

    it.each([
      ['missing position', { number: 7, size: 3 }],
      ['missing size', { number: 7, position: 2 }],
      ['zero size', { number: 7, position: 1, size: 0 }],
      ['negative number', { number: -1, position: 1, size: 2 }],
      ['non-integer position', { number: 7, position: 1.5, size: 2 }],
      ['position beyond size', { number: 7, position: 3, size: 2 }],
    ])('rejects inconsistent metadata: %s', (_label, raw) => {
      expect(normalizePrStackObservation(raw, '2026-02-01T10:00:00.000Z')).toEqual({
        kind: 'invalid',
      });
    });

    it('drops unparseable observation timestamps', () => {
      expect(
        normalizePrStackObservation({ number: 7, position: 1, size: 2 }, 'not-a-timestamp')
      ).toEqual({
        kind: 'membership',
        membership: { number: 7, position: 1, size: 2 },
        observedAt: null,
      });
    });
  });

  it('inserts an empty tuple with no timestamp for an invalid observation', () => {
    expect(prStackInsertValues({ kind: 'invalid' })).toEqual({
      stack_number: null,
      stack_position: null,
      stack_size: null,
      stack_updated_at: null,
    });
  });

  it('inserts absent membership with the observation timestamp', () => {
    expect(prStackInsertValues({ kind: 'absent', observedAt: '2026-02-01T10:00:00.000Z' })).toEqual(
      {
        stack_number: null,
        stack_position: null,
        stack_size: null,
        stack_updated_at: '2026-02-01T10:00:00.000Z',
      }
    );
  });

  it('leaves all existing stack columns untouched for an invalid conflict observation', () => {
    const set = prStackConflictSet({ kind: 'invalid' });
    for (const [column, expression] of Object.entries(set)) {
      const compiled = query(expression);
      expect(compiled.sql).toContain(`"github_branch_pull_requests"."${column}"`);
      expect(compiled.sql).not.toContain('excluded.');
      expect(compiled.params).toEqual([]);
    }
  });

  it('guards conflict updates on the incoming stack observation timestamp', () => {
    const set = prStackConflictSet({
      kind: 'membership',
      membership: { number: 7, position: 2, size: 3 },
      observedAt: '2026-02-01T10:00:00.000Z',
    });
    for (const [column, expression] of Object.entries(set)) {
      const compiled = query(expression);
      expect(compiled.sql).toContain('"stack_updated_at" IS NULL');
      expect(compiled.sql).toContain('excluded.stack_updated_at IS NOT NULL');
      expect(compiled.sql).toContain('excluded.stack_updated_at >= ');
      expect(compiled.sql).toContain(`excluded.${column}`);
      expect(compiled.sql).toContain(`ELSE "github_branch_pull_requests"."${column}"`);
    }
  });

  it('skips invalid direct updates and guards dated ones against older cached observations', () => {
    expect(prStackRowUpdate({ kind: 'invalid' })).toBeNull();

    const dated = prStackRowUpdate({
      kind: 'membership',
      membership: { number: 7, position: 2, size: 3 },
      observedAt: '2026-02-01T10:00:00.000Z',
    });
    expect(dated?.values).toEqual({
      stack_number: 7,
      stack_position: 2,
      stack_size: 3,
      stack_updated_at: '2026-02-01T10:00:00.000Z',
    });
    const datedQuery = query(dated!.guard);
    expect(datedQuery.sql).toContain('"stack_updated_at" IS NULL');
    expect(datedQuery.sql).toContain('CAST(');
    expect(datedQuery.sql).toContain('>= "github_branch_pull_requests"."stack_updated_at"');

    const undated = prStackRowUpdate({ kind: 'absent', observedAt: null });
    expect(undated?.values).toEqual({
      stack_number: null,
      stack_position: null,
      stack_size: null,
      stack_updated_at: null,
    });
    expect(query(undated!.guard).sql.trim()).toBe(
      '"github_branch_pull_requests"."stack_updated_at" IS NULL'
    );
  });
});
