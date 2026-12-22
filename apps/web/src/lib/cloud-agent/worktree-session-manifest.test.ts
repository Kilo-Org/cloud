import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  readWorkspacePullRequests,
  workspacePullRequestKey,
  type WorkspacePullRequest,
} from './worktree-session-manifest';

type ReadDatabase = Parameters<typeof readWorkspacePullRequests>[0];

const USER_ID = 'oauth/github|manifest-owner';
const ORG_ID = 'org_manifest';
const REPO_A = 'https://github.com/acme/repo-a';
const REPO_B = 'https://github.com/acme/repo-b';
const dialect = new PgDialect();

/** Splits a SQL predicate into top-level AND conjuncts, respecting parentheses. */
function splitTopLevelAnd(predicate: string): string[] {
  const parts: string[] = [];
  const lowered = predicate.toLowerCase();
  let depth = 0;
  let start = 0;
  for (let i = 0; i < predicate.length; i++) {
    const char = predicate[i];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (depth === 0 && lowered.startsWith(' and ', i)) {
      parts.push(predicate.slice(start, i));
      i += 4;
      start = i + 1;
    }
  }
  parts.push(predicate.slice(start));
  return parts;
}

function row(overrides: Partial<WorkspacePullRequest> = {}): WorkspacePullRequest {
  return {
    gitUrl: REPO_A,
    gitBranch: 'main',
    prUrl: `${REPO_A}/pull/12`,
    prNumber: 12,
    prState: 'open',
    prTitle: 'Example PR',
    prHeadSha: 'a'.repeat(40),
    prObservations: null,
    prLastSyncedAt: '2026-01-02T03:04:05Z',
    prReviewDecision: null,
    reviewDecisionPending: false,
    prBaseRef: 'main',
    stackNumber: null,
    stackPosition: null,
    stackSize: null,
    updatedAt: '2026-01-02T04:05:06Z',
    ...overrides,
  };
}

function fakeDatabase(rows: WorkspacePullRequest[] = []) {
  let where: SQL | undefined;
  let orderBy: unknown[] = [];
  const selectDistinctOn = jest.fn((_distinct: unknown, _selection: unknown) => ({
    from: () => ({
      where: (predicate: SQL) => {
        where = predicate;
        return {
          orderBy: (...args: unknown[]) => {
            orderBy = args;
            return Promise.resolve(rows);
          },
        };
      },
    }),
  }));
  return {
    database: { selectDistinctOn } as unknown as ReadDatabase,
    selectDistinctOn,
    where: () => {
      if (!where) throw new Error('Expected a WHERE predicate');
      return dialect.sqlToQuery(where);
    },
    orderBySql: () => orderBy.map(arg => dialect.sqlToQuery(arg as SQL).sql),
  };
}

describe('readWorkspacePullRequests', () => {
  it.each([
    { name: 'empty pairs', pairs: [] },
    { name: 'missing branch', pairs: [{ gitUrl: REPO_A, gitBranch: null }] },
    { name: 'empty branch', pairs: [{ gitUrl: REPO_A, gitBranch: '' }] },
    { name: 'missing url', pairs: [{ gitUrl: null, gitBranch: 'main' }] },
    { name: 'empty url', pairs: [{ gitUrl: '', gitBranch: 'main' }] },
  ])('skips the database query for $name', async ({ pairs }) => {
    const fake = fakeDatabase();
    const result = await readWorkspacePullRequests(
      fake.database,
      { userId: USER_ID, organizationId: null },
      pairs
    );

    expect(result.size).toBe(0);
    expect(fake.selectDistinctOn).not.toHaveBeenCalled();
  });

  it('bounds a multi-branch repository query with git_url and git_branch predicates', async () => {
    const fake = fakeDatabase([
      row({ gitUrl: REPO_A, gitBranch: 'feature', prNumber: 9 }),
      row({ gitUrl: REPO_A, gitBranch: 'unrequested', prNumber: 3 }),
    ]);

    const result = await readWorkspacePullRequests(
      fake.database,
      { userId: USER_ID, organizationId: null },
      [
        { gitUrl: REPO_A, gitBranch: 'main' },
        { gitUrl: REPO_A, gitBranch: 'feature' },
        { gitUrl: REPO_A, gitBranch: 'feature' },
      ]
    );

    const query = fake.where();
    expect(query.params).toEqual([REPO_A, 'main', 'feature', USER_ID]);
    expect(query.sql).toMatch(/git_url"\s*=\s*\$1/i);
    expect(query.sql).toMatch(/git_branch"\s+in\s+\(\$2,\s*\$3\)/i);
    expect([...result.keys()]).toEqual([workspacePullRequestKey(REPO_A, 'feature')]);
  });

  it('groups predicates per repository so cross-repo pairs are not cartesian', async () => {
    const fake = fakeDatabase();

    await readWorkspacePullRequests(fake.database, { userId: USER_ID, organizationId: null }, [
      { gitUrl: REPO_A, gitBranch: 'main' },
      { gitUrl: REPO_B, gitBranch: 'develop' },
    ]);

    const query = fake.where();
    expect(query.params).toEqual([REPO_A, 'main', REPO_B, 'develop', USER_ID]);
    const conjuncts = splitTopLevelAnd(query.sql);
    expect(conjuncts).toHaveLength(3);
    expect(conjuncts[0]).toMatch(
      /^\(\s*\([^)]*git_url"\s*=\s*\$1[^)]*git_branch"\s*=\s*\$2\)\s+or\s+\([^)]*git_url"\s*=\s*\$3[^)]*git_branch"\s*=\s*\$4\)\s*\)$/i
    );
    expect(conjuncts[1]).toMatch(/pr_number"\s+is not null/i);
    expect(conjuncts[2]).toMatch(/owned_by_user_id"\s*=\s*\$5/i);
  });

  it('scopes the bounded query to the owning user or organization', async () => {
    const personal = fakeDatabase();
    await readWorkspacePullRequests(personal.database, { userId: USER_ID, organizationId: null }, [
      { gitUrl: REPO_A, gitBranch: 'main' },
    ]);
    const personalQuery = personal.where();
    expect(personalQuery.sql).toContain('owned_by_user_id');
    expect(personalQuery.sql).not.toContain('owned_by_organization_id');
    expect(personalQuery.params).toEqual([REPO_A, 'main', USER_ID]);

    const organization = fakeDatabase();
    await readWorkspacePullRequests(
      organization.database,
      { userId: USER_ID, organizationId: ORG_ID },
      [
        { gitUrl: REPO_A, gitBranch: 'main' },
        { gitUrl: REPO_B, gitBranch: 'develop' },
      ]
    );
    const organizationQuery = organization.where();
    expect(organizationQuery.sql).toContain('owned_by_organization_id');
    expect(organizationQuery.sql).not.toContain('owned_by_user_id');
    expect(organizationQuery.params).toEqual([REPO_A, 'main', REPO_B, 'develop', ORG_ID]);
    const organizationConjuncts = splitTopLevelAnd(organizationQuery.sql);
    expect(organizationConjuncts).toHaveLength(3);
    expect(organizationConjuncts[1]).toMatch(/pr_number"\s+is not null/i);
    expect(organizationConjuncts[2]).toMatch(/owned_by_organization_id"\s*=\s*\$5/i);
  });

  it('preserves PR priority ordering and normalizes timestamps', async () => {
    const fake = fakeDatabase([
      row({
        prNumber: 7,
        prState: 'open',
        prLastSyncedAt: '2026-01-02T03:04:05.123456Z',
        updatedAt: '2026-01-03T04:05:06+00:00',
      }),
    ]);

    const result = await readWorkspacePullRequests(
      fake.database,
      { userId: USER_ID, organizationId: null },
      [{ gitUrl: REPO_A, gitBranch: 'main' }]
    );

    const orderSql = fake.orderBySql().join(', ');
    expect(orderSql).toMatch(/git_url/i);
    expect(orderSql).toMatch(/git_branch/i);
    expect(orderSql).toMatch(/pr_state.*IN \('open', 'draft'\).*DESC/i);
    expect(orderSql).toMatch(/pr_number.*DESC/i);

    const pr = result.get(workspacePullRequestKey(REPO_A, 'main'));
    expect(pr?.prLastSyncedAt).toBe('2026-01-02T03:04:05.123Z');
    expect(pr?.updatedAt).toBe('2026-01-03T04:05:06.000Z');
  });
});
