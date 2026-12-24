/**
 * @jest-environment node
 */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  readManifestWorkspacesForSessions,
  readWorkspacePullRequests,
} from './worktree-session-manifest';

const USER_ID = 'user-1';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const GIT_URL = 'https://github.com/o/r';
const GIT_BRANCH = 'feature/scoped';
const SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLOUD_SESSION_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('readManifestWorkspacesForSessions', () => {
  it('returns nothing without querying when no valid session or runtime ids are provided', async () => {
    const select = jest.fn();
    const database = { select } as never;

    await expect(
      readManifestWorkspacesForSessions(database, { userId: USER_ID, organizationId: null }, [
        '',
        '\uD800',
        'bad\0id',
      ])
    ).resolves.toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

  it('probes the manifest index and projects only placement fields', async () => {
    let selected: Record<string, unknown> | undefined;
    let predicate: SQL | undefined;
    let ordering: SQL | undefined;
    const manifest = [
      {
        sessionId: SESSION_ID,
        cloudAgentSessionId: CLOUD_SESSION_ID,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const database = {
      select: (fields: Record<string, unknown>) => {
        selected = fields;
        return {
          from: () => ({
            where: (where: SQL) => {
              predicate = where;
              return {
                orderBy: async (by: SQL) => {
                  ordering = by;
                  return [
                    {
                      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
                      gitUrl: GIT_URL,
                      gitBranch: GIT_BRANCH,
                      sessionManifest: manifest,
                    },
                  ];
                },
              };
            },
          }),
        };
      },
    } as never;

    const rows = await readManifestWorkspacesForSessions(
      database,
      { userId: USER_ID, organizationId: ORGANIZATION_ID },
      [SESSION_ID, CLOUD_SESSION_ID]
    );

    expect(Object.keys(selected ?? {})).toEqual([
      'worktreeId',
      'gitUrl',
      'gitBranch',
      'sessionManifest',
    ]);
    if (predicate === undefined) throw new Error('expected a manifest query');
    const query = new PgDialect().sqlToQuery(predicate);
    expect(query.sql).toContain('"session_manifest" @>');
    expect(query.sql).toContain('"kilo_user_id" =');
    expect(query.sql).toContain('"organization_id" =');
    expect(query.sql).toContain('"deletion_started_at" is null');
    expect(query.sql).toContain('"deletion_completed_at" is null');
    expect(query.params).toContain(USER_ID);
    expect(query.params).toContain(ORGANIZATION_ID);
    expect(query.params).toContain(JSON.stringify([{ sessionId: SESSION_ID }]));
    expect(query.params).toContain(JSON.stringify([{ cloudAgentSessionId: SESSION_ID }]));
    expect(query.params).toContain(JSON.stringify([{ sessionId: CLOUD_SESSION_ID }]));
    expect(query.params).toContain(JSON.stringify([{ cloudAgentSessionId: CLOUD_SESSION_ID }]));
    if (ordering === undefined) throw new Error('expected a deterministic manifest ordering');
    expect(new PgDialect().sqlToQuery(ordering).sql).toContain(
      '"cloud_agent_worktrees"."worktree_id" asc'
    );
    expect(rows).toEqual([
      {
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        gitUrl: GIT_URL,
        gitBranch: GIT_BRANCH,
        manifest,
      },
    ]);
  });
});

describe('readWorkspacePullRequests', () => {
  it('returns an empty map without querying when no pair has both url and branch', async () => {
    const selectDistinctOn = jest.fn();
    const database = { selectDistinctOn } as never;

    await expect(
      readWorkspacePullRequests(database, { userId: USER_ID, organizationId: null }, [
        { gitUrl: GIT_URL, gitBranch: null },
        { gitUrl: null, gitBranch: GIT_BRANCH },
      ])
    ).resolves.toEqual(new Map());
    expect(selectDistinctOn).not.toHaveBeenCalled();
  });

  it('filters the PR cache by both git url and branch', async () => {
    let predicate: SQL | undefined;
    const row = {
      gitUrl: GIT_URL,
      gitBranch: GIT_BRANCH,
      prUrl: 'https://github.com/o/r/pull/7',
      prNumber: 7,
      prState: 'OPEN',
      prTitle: 'Scoped PR',
      prHeadSha: 'abc',
      prObservations: null,
      prLastSyncedAt: '2026-01-01T00:00:00.000Z',
      prReviewDecision: null,
      reviewDecisionPending: false,
      prBaseRef: 'main',
      stackNumber: null,
      stackPosition: null,
      stackSize: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const database = {
      selectDistinctOn: () => ({
        from: () => ({
          where: (where: SQL) => {
            predicate = where;
            return {
              orderBy: async () => [row],
            };
          },
        }),
      }),
    } as never;

    const result = await readWorkspacePullRequests(
      database,
      { userId: USER_ID, organizationId: null },
      [{ gitUrl: GIT_URL, gitBranch: GIT_BRANCH }]
    );

    if (predicate === undefined) throw new Error('expected a pull request query');
    const query = new PgDialect().sqlToQuery(predicate);
    expect(query.sql).toContain('"github_branch_pull_requests"."git_url" =');
    expect(query.sql).toContain('"github_branch_pull_requests"."git_branch" =');
    expect(query.params).toContain(GIT_URL);
    expect(query.params).toContain(GIT_BRANCH);
    expect(query.params).toContain(USER_ID);
    expect([...result.keys()]).toEqual([`${GIT_URL}\u0000${GIT_BRANCH}`]);
  });
});
