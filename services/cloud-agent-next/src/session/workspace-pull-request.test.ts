import type { WorkerDb } from '@kilocode/db/client';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readWorkspacePullRequestSummaries,
  summarizeWorkspacePullRequest,
  type WorkspacePullRequestCacheRow,
} from './workspace-pull-request.js';

const mocks = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../db/pg.js', () => ({ getPgDb: mocks.getPgDb }));

const head = 'a'.repeat(40);
const oldHead = 'b'.repeat(40);
const base = 'c'.repeat(40);
const at = '2026-10-21T12:00:00Z';
const later = '2026-10-21T12:01:00Z';

function observation(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    headSha: head,
    checks: [
      {
        key: 'check:1:test',
        id: '1',
        attempt: 1,
        at,
        phase: 2,
        failed: false,
        outcome: 'passed',
      },
    ],
    threads: [],
    threadsObserved: true,
    threadsUnknown: false,
    checksTruncated: false,
    threadsTruncated: false,
    checksObserved: true,
    checksComplete: true,
    threadsComplete: true,
    unavailable: [],
    mergeability: {
      headSha: head,
      baseSha: base,
      baseRef: 'main',
      mergeable: true,
      state: 'clean',
      observedAt: at,
    },
    ...overrides,
  };
}

function row(overrides: Partial<WorkspacePullRequestCacheRow> = {}): WorkspacePullRequestCacheRow {
  return {
    pr_url: 'https://github.com/Kilo-Org/cloud/pull/142',
    pr_number: 142,
    pr_state: 'open',
    pr_title: 'Expose hosted workspace PR status',
    pr_head_sha: head,
    pr_observations: observation(),
    pr_last_synced_at: later,
    pr_review_decision: 'approved',
    review_decision_pending: false,
    ...overrides,
  };
}

describe('summarizeWorkspacePullRequest', () => {
  it('reports an approved PR with passing checks as approved and passed', () => {
    const summary = summarizeWorkspacePullRequest(row());

    expect(summary).toMatchObject({
      url: 'https://github.com/Kilo-Org/cloud/pull/142',
      number: 142,
      state: 'open',
      title: 'Expose hosted workspace PR status',
      headSha: head,
      lastSyncedAt: '2026-10-21T12:01:00.000Z',
      review: { decision: 'approved', available: true, pending: false },
      checks: {
        total: 1,
        passed: 1,
        failed: 0,
        pending: 0,
        skipped: 0,
        unknown: 0,
        complete: true,
        available: true,
      },
      conversations: { unresolved: 0, complete: true },
      mergeability: { mergeable: true, state: 'clean', complete: true },
      partial: false,
    });
  });

  it('reports failing checks as failed', () => {
    const summary = summarizeWorkspacePullRequest(
      row({
        pr_observations: observation({
          checks: [
            {
              key: 'check:1:test',
              id: '1',
              attempt: 1,
              at,
              phase: 2,
              failed: true,
              outcome: 'failed',
            },
          ],
        }),
      })
    );

    expect(summary?.checks).toMatchObject({ total: 1, passed: 0, failed: 1, complete: true });
    expect(summary?.partial).toBe(false);
  });

  it('reports no checks as none, not passed', () => {
    const summary = summarizeWorkspacePullRequest(
      row({ pr_observations: observation({ checks: [] }) })
    );

    expect(summary?.checks).toEqual({
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      skipped: 0,
      unknown: 0,
      complete: true,
      available: true,
    });
  });

  it('keeps a truncated check set visibly partial', () => {
    const summary = summarizeWorkspacePullRequest(
      row({ pr_observations: observation({ checksTruncated: true }) })
    );

    expect(summary?.checks.complete).toBe(false);
    expect(summary?.partial).toBe(true);
  });

  it('keeps unavailable checks partial instead of clean', () => {
    const summary = summarizeWorkspacePullRequest(
      row({
        pr_observations: observation({
          checks: [],
          unavailable: ['checks'],
          checksObserved: false,
        }),
      })
    );

    expect(summary?.checks.available).toBe(false);
    expect(summary?.checks.complete).toBe(false);
    expect(summary?.partial).toBe(true);
    expect(summary?.unavailable).toEqual(['checks']);
  });

  it('does not report checks or mergeability for a stale observation head', () => {
    const summary = summarizeWorkspacePullRequest(
      row({
        pr_observations: observation({
          headSha: oldHead,
          mergeability: {
            headSha: oldHead,
            baseSha: base,
            baseRef: 'main',
            mergeable: true,
            state: 'clean',
            observedAt: at,
          },
        }),
      })
    );

    expect(summary?.checks.available).toBe(false);
    expect(summary?.checks.total).toBe(0);
    expect(summary?.mergeability).toEqual({ mergeable: null, state: null, complete: false });
    expect(summary?.partial).toBe(true);
  });

  it('reports missing observations as unavailable and partial', () => {
    const summary = summarizeWorkspacePullRequest(row({ pr_observations: null }));

    expect(summary).not.toBeNull();
    expect(summary?.checks.available).toBe(false);
    expect(summary?.conversations).toEqual({ unresolved: null, complete: false });
    expect(summary?.mergeability.complete).toBe(false);
    expect(summary?.partial).toBe(true);
  });

  it('treats malformed observations as unavailable rather than a failure', () => {
    const summary = summarizeWorkspacePullRequest(row({ pr_observations: { version: 2 } }));

    expect(summary?.checks.available).toBe(false);
    expect(summary?.partial).toBe(true);
  });

  it('marks unavailable review evidence partial', () => {
    const summary = summarizeWorkspacePullRequest(
      row({ pr_observations: observation({ unavailable: ['reviews'] }) })
    );

    expect(summary?.unavailable).toEqual(['reviews']);
    expect(summary?.partial).toBe(true);
  });

  it('keeps a pending review decision unknown', () => {
    const summary = summarizeWorkspacePullRequest(
      row({ pr_review_decision: 'approved', review_decision_pending: true })
    );

    expect(summary?.review).toEqual({ decision: null, available: false, pending: true });
    expect(summary?.partial).toBe(true);
  });

  it('reports no review requirement as none', () => {
    const summary = summarizeWorkspacePullRequest(row({ pr_review_decision: null }));

    expect(summary?.review).toEqual({ decision: 'none', available: true, pending: false });
  });

  it('treats an unrecognized stored review decision as unavailable', () => {
    const summary = summarizeWorkspacePullRequest(row({ pr_review_decision: 'unexpected' }));

    expect(summary?.review).toEqual({ decision: null, available: false, pending: false });
    expect(summary?.partial).toBe(true);
  });

  it('maps PR states and unknown states', () => {
    expect(summarizeWorkspacePullRequest(row({ pr_state: 'draft' }))?.state).toBe('draft');
    expect(summarizeWorkspacePullRequest(row({ pr_state: 'merged' }))?.state).toBe('merged');
    expect(summarizeWorkspacePullRequest(row({ pr_state: 'closed' }))?.state).toBe('closed');
    expect(summarizeWorkspacePullRequest(row({ pr_state: 'reopened' }))?.state).toBe('closed');
    expect(summarizeWorkspacePullRequest(row({ pr_state: null }))?.state).toBe('unknown');
  });

  it('normalizes production-shaped PostgreSQL timestamps', () => {
    const summary = summarizeWorkspacePullRequest(
      row({ pr_last_synced_at: '2026-04-29 01:16:12.945+00' })
    );

    expect(summary?.lastSyncedAt).toBe('2026-04-29T01:16:12.945Z');
  });

  it('normalizes an unparseable sync timestamp to a valid ISO fallback', () => {
    const summary = summarizeWorkspacePullRequest(row({ pr_last_synced_at: 'not-a-timestamp' }));

    expect(summary?.lastSyncedAt).toBe('1970-01-01T00:00:00.000Z');
  });

  it('returns no summary for the branch sentinel or an invalid head', () => {
    expect(summarizeWorkspacePullRequest(row({ pr_url: null }))).toBeNull();
    expect(summarizeWorkspacePullRequest(row({ pr_number: null }))).toBeNull();
    expect(summarizeWorkspacePullRequest(row({ pr_head_sha: 'not-a-sha' }))?.headSha).toBeNull();
  });

  it('produces the same summary for compact and legacy-wide observations', () => {
    const full = observation();
    const compact: Record<string, unknown> = { ...full };
    delete compact.checks;
    delete compact.threads;
    compact.summary = {
      checks: { total: 1, failed: 0, passed: 1, pending: 0, skipped: 0, unknown: 0 },
      unresolvedThreads: 0,
      hasUnknownThread: false,
    };

    expect(summarizeWorkspacePullRequest(row({ pr_observations: compact }))).toEqual(
      summarizeWorkspacePullRequest(row({ pr_observations: full }))
    );
  });
});

describe('readWorkspacePullRequestSummaries', () => {
  const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as never;

  beforeEach(() => {
    mocks.getPgDb.mockReset();
  });

  it('returns an empty map without querying when no workspaces are requested', async () => {
    const result = await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [],
    });
    expect(result.size).toBe(0);
    expect(mocks.getPgDb).not.toHaveBeenCalled();
  });

  it('maps the selected cache row by workspace id', async () => {
    const { db, execute } = fakeDb([
      { workspaceId: 'worktree_a', organizationId: null, ...row() },
      { workspaceId: 'worktree_b', organizationId: 'org-1', ...row() },
    ]);
    mocks.getPgDb.mockReturnValue(db);

    const result = await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [
        { workspaceId: 'worktree_a', organizationId: null },
        { workspaceId: 'worktree_b', organizationId: 'org-1' },
      ],
    });

    expect([...result.keys()]).toEqual(['personal/worktree_a', 'org-1/worktree_b']);
    expect(result.get('personal/worktree_a')?.number).toBe(142);
    expect(mocks.getPgDb).toHaveBeenCalledWith(env);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps a pre-manifest workspace while a live legacy root row still exists', async () => {
    const { db, renderedQuery } = fakeDb([]);
    mocks.getPgDb.mockReturnValue(db);

    await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [{ workspaceId: 'worktree_a', organizationId: null }],
    });

    const { sql: rendered } = renderedQuery();
    // An empty manifest is allowed only when the retired row names a live chat of that workspace.
    expect(rendered).toContain('jsonb_array_length(cloud_agent_worktrees.session_manifest) > 0');
    expect(rendered).toContain('s.session_id IS NOT NULL');
    expect(rendered).toContain('s.cloud_agent_session_id IS NOT NULL');
    expect(rendered).toContain('s.parent_session_id IS NULL');
    expect(rendered).toContain('OR EXISTS');
  });

  it('resolves requested workspaces through unnest instead of a disjunctive OR', async () => {
    const { db, renderedQuery } = fakeDb([]);
    mocks.getPgDb.mockReturnValue(db);

    await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [
        { workspaceId: 'worktree_a', organizationId: null },
        { workspaceId: 'worktree_b', organizationId: 'org-1' },
        { workspaceId: 'worktree_a', organizationId: null },
      ],
    });

    const { sql: rendered, params } = renderedQuery();
    expect(rendered).toMatch(/FROM\s+unnest\s*\(/i);
    expect(rendered).toContain('SELECT DISTINCT workspace_id, organization_id');
    expect(rendered).toContain('JOIN "cloud_agent_worktrees"');
    expect(rendered).toContain(
      'cloud_agent_worktrees.organization_id IS NOT DISTINCT FROM requested.organization_id'
    );
    expect(rendered).toContain(
      'g.owned_by_organization_id = eligible.organization_id AND g.owned_by_user_id IS NULL'
    );
    expect(rendered).toContain(
      'eligible.organization_id IS NULL AND g.owned_by_organization_id IS NULL AND g.owned_by_user_id = eligible.kilo_user_id'
    );
    // Duplicate targets collapse before binding, and a personal tenant binds as null.
    expect(params[0]).toEqual(['worktree_a', 'worktree_b']);
    expect(params[1]).toEqual([null, 'org-1']);
  });

  it('requires active organization access on eligible workspaces', async () => {
    const { db, renderedQuery } = fakeDb([]);
    mocks.getPgDb.mockReturnValue(db);

    await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [{ workspaceId: 'worktree_a', organizationId: 'org-1' }],
    });

    const { sql: rendered } = renderedQuery();
    const eligibleEnd = rendered.indexOf('SELECT\n      eligible.workspace_id');
    const eligible = rendered.slice(0, eligibleEnd);
    // Organization workspaces require a direct membership in a live organization or inherited
    // access from a live parent; suspended or deleted service accounts never qualify.
    expect(eligible).toContain('"active_member_membership"."organization_id" =');
    expect(eligible).toContain('"active_member_membership"."kilo_user_id" =');
    expect(eligible).toContain('"active_member_organization"."deleted_at" is null');
    expect(eligible).toContain('"active_target_organization"."deleted_at" is null');
    expect(eligible).toContain('"active_parent_organization"."deleted_at" is null');
    expect(eligible).toContain('"active_parent_membership"."kilo_user_id" =');
    expect(eligible).toContain('"organization_service_accounts"."status" <> \'active\'');
    expect(eligible).toContain('"organization_service_accounts"."deleted_at" IS NOT NULL');
  });

  it('short-circuits the verified-link lookup when the branch PR is already open or draft', async () => {
    const { db, renderedQuery } = fakeDb([]);
    mocks.getPgDb.mockReturnValue(db);

    await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [{ workspaceId: 'worktree_a', organizationId: null }],
    });

    const { sql: rendered } = renderedQuery();
    const verifiedLookup = rendered.slice(
      rendered.indexOf('SELECT DISTINCT s.git_url, s.pr_number')
    );
    const stateGate = verifiedLookup.indexOf(
      "NOT coalesce(branch_pr.pr_state IN ('open', 'draft'), false)"
    );
    // The gate is inside the verified lookup so an open/draft branch PR never runs it.
    expect(stateGate).toBeGreaterThan(-1);
    expect(stateGate).toBeLessThan(verifiedLookup.indexOf('JOIN github_branch_pull_requests AS g'));
    expect(rendered).not.toContain(
      "ON NOT coalesce(branch_pr.pr_state IN ('open', 'draft'), false)"
    );
    // Branch and verified lookups share the open/draft-first, newest-number ordering.
    const priorityOrder =
      "ORDER BY coalesce(g.pr_state IN ('open', 'draft'), false) DESC, g.pr_number DESC";
    expect(rendered.split(priorityOrder)).toHaveLength(3);
    // Pre-manifest workspaces only use root rows that still name a live chat.
    expect(verifiedLookup).toContain('eligible.has_manifest');
    expect(verifiedLookup).toContain('s.session_id IS NOT NULL');
    expect(verifiedLookup).toContain('s.cloud_agent_session_id IS NOT NULL');
    // Workspaces without any candidate PR are dropped in SQL instead of sent as all-null rows.
    expect(rendered).toMatch(
      /WHERE\s+branch_pr\.pr_number IS NOT NULL\s+OR verified_pr\.pr_number IS NOT NULL/i
    );
  });

  it('compacts persisted observations in both the branch and verified lookups', async () => {
    const { db, renderedQuery } = fakeDb([]);
    mocks.getPgDb.mockReturnValue(db);

    await readWorkspacePullRequestSummaries(env, {
      userId: 'user-1',
      workspaces: [{ workspaceId: 'worktree_a', organizationId: null }],
    });

    const { sql: rendered } = renderedQuery();
    const compactProjection =
      "CASE WHEN g.pr_observations ? 'summary' THEN g.pr_observations - ARRAY['checks', 'threads'] ELSE g.pr_observations END AS pr_observations";
    expect(rendered.split(compactProjection)).toHaveLength(3);
    const verifiedEnd = rendered.indexOf(') AS verified_pr ON true');
    const verifiedLookup = rendered.slice(
      rendered.lastIndexOf('LEFT JOIN LATERAL (', verifiedEnd),
      verifiedEnd
    );
    expect(verifiedLookup).toContain(compactProjection);
  });
});

function fakeDb(rows: unknown[]) {
  let statement: unknown;
  const execute = vi.fn(async (query: unknown) => {
    statement = query;
    return { rows };
  });
  return {
    db: { execute } as unknown as WorkerDb,
    execute,
    renderedQuery: () => {
      if (!(statement instanceof SQL)) throw new Error('Expected a SQL statement');
      const query = new PgDialect().sqlToQuery(statement);
      return { sql: query.sql, params: query.params };
    },
  };
}
