import { PgDialect } from 'drizzle-orm/pg-core';
import {
  buildRefreshStackConflictSet,
  buildWebhookStackConflictSet,
  normalizePrStack,
  parseGitHubStackMembership,
  resolveWebhookPrStack,
} from './pr-stack-cache';

const dialect = new PgDialect();

describe('parseGitHubStackMembership', () => {
  it('parses flat fields and the pull_requests array', () => {
    expect(
      parseGitHubStackMembership({
        number: 7,
        position: 2,
        size: 9,
        pull_requests: [
          { number: 10, base: { ref: 'main' } },
          { number: 11, base: { ref: 'feature/a' } },
        ],
      })
    ).toEqual({
      number: 7,
      position: 2,
      size: 9,
      pullRequests: [
        { number: 10, baseRef: 'main' },
        { number: 11, baseRef: 'feature/a' },
      ],
    });
  });

  it('rejects non-objects and malformed pull_requests arrays', () => {
    expect(parseGitHubStackMembership(null)).toBeNull();
    expect(parseGitHubStackMembership([])).toBeNull();
    expect(parseGitHubStackMembership({ pull_requests: [{ number: 'x' }] })).toBeNull();
  });
});

describe('normalizePrStack', () => {
  it('derives size from pull_requests.length and ignores a contradictory size field', () => {
    expect(
      normalizePrStack(
        {
          number: 4,
          size: 99,
          position: 99,
          pull_requests: [{ number: 3 }, { number: 4 }, { number: 5 }],
        },
        4
      )
    ).toEqual({ number: 4, position: 2, size: 3 });
  });

  it('returns an empty tuple when pull_requests does not include the PR or the stack number is invalid', () => {
    expect(
      normalizePrStack({ number: 4, pull_requests: [{ number: 3 }, { number: 5 }] }, 4)
    ).toEqual({ number: null, position: null, size: null });
    expect(normalizePrStack({ number: 0, pull_requests: [{ number: 4 }] }, 4)).toEqual({
      number: null,
      position: null,
      size: null,
    });
  });

  it('validates flat summaries and rejects orphan or inconsistent fields', () => {
    expect(normalizePrStack({ number: 4, position: 2, size: 3 }, 4)).toEqual({
      number: 4,
      position: 2,
      size: 3,
    });
    expect(normalizePrStack({ position: 2, size: 3 }, 4)).toEqual({
      number: null,
      position: null,
      size: null,
    });
    expect(normalizePrStack({ number: 4, position: 3, size: 2 }, 4)).toEqual({
      number: null,
      position: null,
      size: null,
    });
    expect(normalizePrStack({ number: 4, position: 1.5, size: 3 }, 4)).toEqual({
      number: null,
      position: null,
      size: null,
    });
    expect(normalizePrStack(null, 4)).toEqual({ number: null, position: null, size: null });
  });
});

describe('resolveWebhookPrStack', () => {
  it('normalizes pull_requests from the pull_request stack object', () => {
    const resolved = resolveWebhookPrStack({
      action: 'opened',
      pull_request: {
        number: 2,
        stack: { number: 5, size: 99, pull_requests: [{ number: 1 }, { number: 2 }] },
      },
    });
    expect(resolved.stack).toEqual({ number: 5, position: 2, size: 2 });
    expect(resolved.hasValidStack).toBe(true);
    expect(resolved.stackAction).toBe(false);
    expect(resolved.baseRetargeting).toBe(false);
  });

  it('detects stacked actions and edited base retargets', () => {
    expect(
      resolveWebhookPrStack({ action: 'stacked', stack: null, pull_request: { number: 2 } })
    ).toMatchObject({ stackAction: true, hasValidStack: false });
    expect(
      resolveWebhookPrStack({
        action: 'edited',
        changes: { base: { ref: { from: 'main' } } },
        pull_request: { number: 2 },
      })
    ).toMatchObject({ baseRetargeting: true });
    expect(
      resolveWebhookPrStack({
        action: 'edited',
        changes: { title: { from: 'old' } },
        pull_request: { number: 2 },
      })
    ).toMatchObject({ baseRetargeting: false });
  });
});

describe('buildWebhookStackConflictSet', () => {
  function sqlFor(action: string, stack: unknown): string {
    const resolvedStack = resolveWebhookPrStack({
      action,
      ...(stack === undefined ? {} : { stack }),
      pull_request: { number: 2, stack },
    });
    const conflictSet = buildWebhookStackConflictSet({ action, resolvedStack });
    return dialect.sqlToQuery(conflictSet.stack_number).sql;
  }

  it('preserves existing columns when a delayed lifecycle delivery omits stack metadata', () => {
    const query = sqlFor('opened', undefined);
    expect(query).toContain('CASE');
    expect(query).toContain('WHEN');
    expect(query).toContain('ELSE "github_branch_pull_requests"."stack_number"');
    expect(query).toContain('WHEN false THEN excluded.stack_number');
  });

  it('clears columns for an authoritative stacked unstack event', () => {
    const query = sqlFor('stacked', null);
    expect(query).toContain('excluded.stack_number');
    expect(query).toContain('ELSE "github_branch_pull_requests"."stack_number"');
  });

  it('writes normalized stack values when metadata is present', () => {
    const query = sqlFor('opened', { number: 3, position: 1, size: 2 });
    expect(query).toContain('CASE');
    expect(query).toContain('WHEN');
    expect(query).toContain('THEN excluded.stack_number');
  });
});

describe('buildRefreshStackConflictSet', () => {
  it('writes the normalized tuple directly, including null clearing', () => {
    const set = buildRefreshStackConflictSet({ number: 3, position: 2, size: 2 });
    expect(dialect.sqlToQuery(set.stack_number)).toMatchObject({
      sql: '$1',
      params: [3],
    });
    expect(
      dialect.sqlToQuery(
        buildRefreshStackConflictSet({ number: null, position: null, size: null }).stack_size
      )
    ).toMatchObject({
      sql: 'null',
      params: [],
    });
  });
});
