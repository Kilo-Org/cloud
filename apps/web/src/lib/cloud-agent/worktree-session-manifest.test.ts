/**
 * @jest-environment node
 */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  legacyWorkspaceSessionScopeSql,
  readManifestWorkspacesForSessions,
  readWorkspacePullRequests,
  readWorkspaceRootMemberships,
  readWorktreeSessionManifest,
  workspaceOpenTabOrderSql,
  workspaceRootMembershipSql,
  workspaceScopeSql,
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

  it('chunks manifest probes so a large import stays below parameter limits', async () => {
    const select = jest.fn(() => ({
      from: () => ({
        where: () => ({
          orderBy: async () => [],
        }),
      }),
    }));
    const database = { select } as never;
    const ids = Array.from({ length: 601 }, (_, index) => `ses_${String(index).padStart(34, '0')}`);

    await expect(
      readManifestWorkspacesForSessions(database, { userId: USER_ID, organizationId: null }, ids, {
        keys: ['sessionId'],
      })
    ).resolves.toEqual([]);
    expect(select).toHaveBeenCalledTimes(4);
  });

  it('probes only session ids when resolving imported root memberships', async () => {
    let predicate: SQL | undefined;
    const database = {
      select: () => ({
        from: () => ({
          where: (where: SQL) => {
            predicate = where;
            return {
              orderBy: async () => [
                {
                  worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
                  gitUrl: GIT_URL,
                  gitBranch: GIT_BRANCH,
                  sessionManifest: [
                    {
                      sessionId: SESSION_ID,
                      cloudAgentSessionId: CLOUD_SESSION_ID,
                      createdAt: '2026-01-01T00:00:00.000Z',
                    },
                  ],
                },
              ],
            };
          },
        }),
      }),
    } as never;

    const memberships = await readWorkspaceRootMemberships(
      database,
      { userId: USER_ID, organizationId: null },
      [SESSION_ID]
    );

    if (predicate === undefined) throw new Error('expected a manifest query');
    const query = new PgDialect().sqlToQuery(predicate);
    expect(query.params).toContain(JSON.stringify([{ sessionId: SESSION_ID }]));
    expect(query.params).not.toContain(JSON.stringify([{ cloudAgentSessionId: SESSION_ID }]));
    expect(memberships.get(SESSION_ID)).toBe('worktree_11111111-1111-4111-8111-111111111111');
  });

  it('drops ids PostgreSQL cannot bind before querying memberships', async () => {
    const select = jest.fn();
    const database = { select } as never;

    await expect(
      readWorkspaceRootMemberships(database, { userId: USER_ID, organizationId: null }, [
        '',
        '\uD800',
        'bad\0id',
      ])
    ).resolves.toEqual(new Map());
    expect(select).not.toHaveBeenCalled();
  });

  it('parses manifest entries individually so one bad entry keeps the valid chats', () => {
    const valid = {
      sessionId: SESSION_ID,
      cloudAgentSessionId: CLOUD_SESSION_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    expect(
      readWorktreeSessionManifest([valid, { sessionId: 'broken', extra: true }, null])
    ).toEqual([valid]);
  });
});

describe('workspace membership helpers', () => {
  it('accepts manifest and legacy root membership behind owner, organization, and deletion guards', () => {
    const query = new PgDialect().sqlToQuery(
      workspaceRootMembershipSql({ userId: USER_ID, organizationId: ORGANIZATION_ID }, SESSION_ID)
    );
    expect(query.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" =');
    expect(query.sql).toContain('"cloud_agent_worktrees"."organization_id" =');
    expect(query.sql).toContain('"active_member_membership"."organization_id"');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is null');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_completed_at" is null');
    expect(query.sql).not.toContain('jsonb_array_length');
    expect(query.sql).toContain('manifest_entry');
    expect(query.sql).toContain('"cli_sessions_v2"."session_id"');
    expect(query.params).toContain(SESSION_ID);
  });

  it('guards legacy fallback without blocking partially backfilled workspaces', () => {
    const query = new PgDialect().sqlToQuery(
      legacyWorkspaceSessionScopeSql({ userId: USER_ID, organizationId: ORGANIZATION_ID })
    );
    expect(query.sql).toContain('"cli_sessions_v2"."kilo_user_id" =');
    expect(query.sql).toContain('"active_member_membership"."organization_id"');
    expect(query.sql).toContain('"deletion_started_at" is not null');
    expect(query.sql).toContain('"deletion_completed_at" is not null');
    expect(query.sql).not.toContain('jsonb_array_length');
  });

  it('does not bind ids PostgreSQL rejects in membership predicates', () => {
    const query = new PgDialect().sqlToQuery(
      workspaceRootMembershipSql({ userId: USER_ID, organizationId: null }, 'bad\0id')
    );
    expect(query.sql).toContain('false');
    expect(query.params).not.toContain('bad\0id');
  });

  it('unions manifest entries and pre-manifest legacy chats in open tab order', () => {
    const query = new PgDialect().sqlToQuery(
      workspaceOpenTabOrderSql({ userId: USER_ID, organizationId: null })
    );
    expect(query.sql).toContain('manifest_entry');
    expect(query.sql).toContain('union all');
    expect(query.sql).toContain('array_position');
    expect(query.sql).toContain('"cli_sessions_v2"."created_at"');
    expect(query.sql).toContain('"closed_session_ids"');
  });

  it('scopes workspace rows to owner, tenant, active membership, and not deleting', () => {
    const query = new PgDialect().sqlToQuery(
      workspaceScopeSql({ userId: USER_ID, organizationId: ORGANIZATION_ID }, 'worktree_1')
    );
    expect(query.sql).toContain('"cloud_agent_worktrees"."worktree_id" =');
    expect(query.sql).toContain('"deletion_started_at" is null');
    expect(query.sql).toContain('"deletion_completed_at" is null');
    expect(query.sql).toContain('"active_member_membership"."organization_id"');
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
