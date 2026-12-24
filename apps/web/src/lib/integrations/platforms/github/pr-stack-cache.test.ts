import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  attachStackObservedAt,
  buildStackCacheConflictSet,
  normalizeStackMetadata,
  normalizeStackObservedAt,
} from './pr-stack-cache';

const dialect = new PgDialect();

describe('normalizeStackMetadata', () => {
  it('derives size and 1-based position from pull_requests, ignoring a conflicting size', () => {
    expect(
      normalizeStackMetadata(
        {
          number: 12,
          position: 1,
          size: 99,
          pull_requests: [{ number: 100 }, { number: 101 }, { number: 102 }],
        },
        101
      )
    ).toEqual({ number: 12, position: 2, size: 3 });
  });

  it('accepts numeric pull_requests entries', () => {
    expect(normalizeStackMetadata({ number: 4, pull_requests: [7, 8] }, 8)).toEqual({
      number: 4,
      position: 2,
      size: 2,
    });
  });

  it('returns null position when the current PR is absent from pull_requests', () => {
    expect(normalizeStackMetadata({ number: 4, pull_requests: [{ number: 7 }] }, 8)).toEqual({
      number: 4,
      position: null,
      size: 1,
    });
  });

  it('clears orphan position and size for unnumbered stacks', () => {
    expect(normalizeStackMetadata({ number: null, position: 2, size: 3 }, 100)).toEqual({
      number: null,
      position: null,
      size: null,
    });
    expect(normalizeStackMetadata(null, 100)).toEqual({
      number: null,
      position: null,
      size: null,
    });
  });

  it('drops non-positive and inconsistent scalar values', () => {
    expect(normalizeStackMetadata({ number: 9, position: 0, size: -1 }, 100)).toEqual({
      number: 9,
      position: null,
      size: null,
    });
    expect(normalizeStackMetadata({ number: 9, position: 4, size: 3 }, 100)).toEqual({
      number: 9,
      position: null,
      size: 3,
    });
    expect(normalizeStackMetadata({ number: 9, position: 2, size: 3 }, 100)).toEqual({
      number: 9,
      position: 2,
      size: 3,
    });
  });

  it('bounds values to the PostgreSQL integer range', () => {
    expect(normalizeStackMetadata({ number: 2_147_483_647, position: 1, size: 2 }, 100)).toEqual({
      number: 2_147_483_647,
      position: 1,
      size: 2,
    });
    expect(normalizeStackMetadata({ number: 2_147_483_648, position: 1, size: 2 }, 100)).toEqual({
      number: null,
      position: null,
      size: null,
    });
    expect(
      normalizeStackMetadata(
        { number: 9, pull_requests: [{ number: 100 }, { number: 2 ** 31 }] },
        2 ** 31
      )
    ).toEqual({ number: 9, position: null, size: 2 });
  });
});

describe('normalizeStackObservedAt', () => {
  it('normalizes valid timestamps to UTC and rejects invalid values', () => {
    expect(normalizeStackObservedAt('2026-01-02T03:04:05+02:00')).toBe('2026-01-02T01:04:05.000Z');
    expect(normalizeStackObservedAt('not-a-date')).toBeNull();
    expect(normalizeStackObservedAt(undefined)).toBeNull();
  });
});

describe('attachStackObservedAt', () => {
  it('adds the watermark without mutating the input', () => {
    const observations = { version: 1 };
    const attached = attachStackObservedAt(observations, '2026-01-02T00:00:00.000Z');
    expect(attached).toEqual({
      version: 1,
      stackObservedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(observations).toEqual({ version: 1 });
    expect(attachStackObservedAt(observations, null)).toBe(observations);
  });
});

describe('buildStackCacheConflictSet', () => {
  function build(stack: ReturnType<typeof normalizeStackMetadata>, observedAt: string | null) {
    return buildStackCacheConflictSet({
      stack,
      observedAt,
      incoming: {
        number: sql`excluded.stack_number`,
        position: sql`excluded.stack_position`,
        size: sql`excluded.stack_size`,
        baseRef: sql`excluded.pr_base_ref`,
        observations: sql`excluded.pr_observations`,
      },
    });
  }

  it('guards stack updates with the stored stackObservedAt watermark', () => {
    const set = build({ number: 5, position: 2, size: 3 }, '2026-01-02T00:00:00.000Z');
    for (const expression of [
      set.stack_number,
      set.stack_position,
      set.stack_size,
      set.pr_base_ref,
      set.pr_observations,
    ]) {
      const query = dialect.sqlToQuery(expression);
      expect(query.sql).toContain('stackObservedAt');
      expect(query.sql).toContain('CASE WHEN');
      expect(query.params).toContain('2026-01-02T00:00:00.000Z');
    }
    expect(dialect.sqlToQuery(set.stack_number).sql).toContain('extract(epoch from');
  });

  it('requires a newer timestamp or a base-ref retarget to clear a stack', () => {
    const set = build({ number: null, position: null, size: null }, '2026-01-02T00:00:00.000Z');
    const query = dialect.sqlToQuery(set.stack_number);
    expect(query.sql).toContain('>');
    expect(query.sql).toContain('IS DISTINCT FROM');
    expect(query.sql).toContain('stackObservedAt');
  });

  it('only applies unstamped deliveries when no watermark is stored', () => {
    const set = build({ number: null, position: null, size: null }, null);
    const query = dialect.sqlToQuery(set.stack_size);
    expect(query.sql).toContain("->>'stackObservedAt' IS NULL");
    expect(query.sql).not.toContain('::timestamptz');
  });

  it('exposes the watermark guard for writers that must skip the whole update', () => {
    const set = build({ number: 5, position: 2, size: 3 }, '2026-01-02T00:00:00.000Z');
    const query = dialect.sqlToQuery(set.applies);
    expect(query.sql).toContain('stackObservedAt');
    expect(query.params).toContain('2026-01-02T00:00:00.000Z');
  });
});
