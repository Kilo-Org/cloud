/**
 * @jest-environment node
 */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  findWorkspaceSessionPlacement,
  legacySessionScopeSql,
  legacySessionWorkspaceIsLiveSql,
  manifestContainsSessionValue,
  readManifestWorkspacesForSessions,
  readWorktreeSessionManifest,
  readWorkspacePullRequests,
  workspaceRootChatSessionIdsSql,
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

  it('chunks large probe lists and deduplicates workspaces across batches', async () => {
    const predicates: SQL[] = [];
    const database = {
      select: () => ({
        from: () => ({
          where: (where: SQL) => {
            predicates.push(where);
            return {
              orderBy: async () => [
                {
                  worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
                  gitUrl: GIT_URL,
                  gitBranch: GIT_BRANCH,
                  sessionManifest: [],
                },
                {
                  worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
                  gitUrl: GIT_URL,
                  gitBranch: GIT_BRANCH,
                  sessionManifest: [],
                },
              ],
            };
          },
        }),
      }),
    } as never;

    const ids = Array.from(
      { length: 401 },
      (_, index) => `ses_${index.toString(16).padStart(26, '0')}`
    );
    const rows = await readManifestWorkspacesForSessions(
      database,
      { userId: USER_ID, organizationId: null },
      ids
    );

    expect(predicates.length).toBeGreaterThan(1);
    for (const predicate of predicates) {
      const query = new PgDialect().sqlToQuery(predicate);
      expect(query.sql.match(/@>/g)?.length ?? 0).toBeLessThanOrEqual(400);
    }
    expect(rows.map(row => row.worktreeId)).toEqual([
      'worktree_11111111-1111-4111-8111-111111111111',
      'worktree_22222222-2222-4222-8222-222222222222',
    ]);
  });
});

describe('shared workspace membership helpers', () => {
  it('probes session manifests with JSONB containment and rejects invalid ids', () => {
    const valid = new PgDialect().sqlToQuery(manifestContainsSessionValue('sessionId', SESSION_ID));
    expect(valid.sql).toContain('"session_manifest" @>');
    expect(valid.params).toContain(JSON.stringify([{ sessionId: SESSION_ID }]));

    const invalid = new PgDialect().sqlToQuery(
      manifestContainsSessionValue('sessionId', 'bad\0id')
    );
    expect(invalid.sql).toBe('false');
    expect(invalid.params).toEqual([]);
  });

  it('scopes legacy rows to the exact owner and tenant with live organization access', () => {
    const personal = new PgDialect().sqlToQuery(
      legacySessionScopeSql({ userId: USER_ID, organizationId: null })
    );
    expect(personal.sql).toContain('"cli_sessions_v2"."kilo_user_id" =');
    expect(personal.sql).toContain('"cli_sessions_v2"."organization_id" is null');
    expect(personal.sql).not.toContain('active_member_membership');

    const organization = new PgDialect().sqlToQuery(
      legacySessionScopeSql({ userId: USER_ID, organizationId: ORGANIZATION_ID })
    );
    expect(organization.sql).toContain('"cli_sessions_v2"."organization_id" =');
    expect(organization.sql).toContain('"active_member_membership"."organization_id"');
    expect(organization.params).toEqual(expect.arrayContaining([USER_ID, ORGANIZATION_ID]));
  });

  it('excludes foreign or deleting workspaces from legacy fallbacks', () => {
    const { sql } = new PgDialect().sqlToQuery(legacySessionWorkspaceIsLiveSql());
    expect(sql).toContain('not exists');
    expect(sql).toContain(
      '"cloud_agent_worktrees"."kilo_user_id" is distinct from "cli_sessions_v2"."kilo_user_id"'
    );
    expect(sql).toContain(
      '"cloud_agent_worktrees"."organization_id" is distinct from "cli_sessions_v2"."organization_id"'
    );
    expect(sql).toContain('"deletion_started_at" is not null');
    expect(sql).toContain('"deletion_completed_at" is not null');
  });

  it('unions manifest and legacy root chats for tab ordering', () => {
    const { sql, params } = new PgDialect().sqlToQuery(
      workspaceRootChatSessionIdsSql({ userId: USER_ID, organizationId: ORGANIZATION_ID })
    );
    expect(sql).toContain('jsonb_array_elements');
    expect(sql).toContain('"session_manifest" @>');
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" =');
    expect(sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(sql).toContain('"closed_session_ids"');
    expect(sql).toContain('array_position');
    expect(params).toContain(USER_ID);
    expect(params).toContain(ORGANIZATION_ID);
  });

  it('resolves a manifest placement before consulting legacy rows', async () => {
    const calls: SQL[] = [];
    let page = 0;
    const pages = [
      [
        {
          worktreeId: 'worktree_00000000-0000-4000-8000-000000000002',
          gitUrl: GIT_URL,
          gitBranch: GIT_BRANCH,
          baseBranch: 'main',
          baseSha: 'abc',
          sessionManifest: [
            {
              sessionId: SESSION_ID,
              cloudAgentSessionId: CLOUD_SESSION_ID,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
      [{ sessionId: SESSION_ID, cloudAgentSessionId: CLOUD_SESSION_ID, worktreeId: null }],
    ];
    const builder = {
      from: () => builder,
      where: (condition: SQL) => {
        calls.push(condition);
        return builder;
      },
      limit: async () => pages[page++] ?? [],
    };
    const database = { select: () => builder } as never;

    const placement = await findWorkspaceSessionPlacement(
      database,
      { userId: USER_ID, organizationId: ORGANIZATION_ID },
      { sessionId: SESSION_ID }
    );

    expect(placement).toMatchObject({
      source: 'manifest',
      worktreeId: 'worktree_00000000-0000-4000-8000-000000000002',
      sessionId: SESSION_ID,
      cloudAgentSessionId: CLOUD_SESSION_ID,
    });
    expect(calls).toHaveLength(1);
    const { sql, params } = new PgDialect().sqlToQuery(calls[0]);
    expect(sql).toContain('"session_manifest" @>');
    expect(sql).toContain('"active_member_membership"."organization_id"');
    expect(sql).toContain('"deletion_started_at" is null');
    expect(sql).toContain('"deletion_completed_at" is null');
    expect(params).toContain(USER_ID);
    expect(params).toContain(ORGANIZATION_ID);
  });

  it('falls back to a live legacy row when no manifest names the chat', async () => {
    const calls: SQL[] = [];
    let page = 0;
    const pages = [
      [],
      [
        {
          sessionId: SESSION_ID,
          cloudAgentSessionId: CLOUD_SESSION_ID,
          worktreeId: 'worktree_00000000-0000-4000-8000-000000000002',
        },
      ],
    ];
    const builder = {
      from: () => builder,
      where: (condition: SQL) => {
        calls.push(condition);
        return builder;
      },
      limit: async () => pages[page++] ?? [],
    };
    const database = { select: () => builder } as never;

    const placement = await findWorkspaceSessionPlacement(
      database,
      { userId: USER_ID, organizationId: null },
      { cloudAgentSessionId: CLOUD_SESSION_ID }
    );

    expect(placement).toMatchObject({
      source: 'legacy',
      worktreeId: 'worktree_00000000-0000-4000-8000-000000000002',
      sessionId: SESSION_ID,
      cloudAgentSessionId: CLOUD_SESSION_ID,
      manifest: [],
    });
    expect(calls).toHaveLength(2);
    const { sql } = new PgDialect().sqlToQuery(calls[1]);
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" =');
    expect(sql).toContain(
      '"cloud_agent_worktrees"."kilo_user_id" is distinct from "cli_sessions_v2"."kilo_user_id"'
    );
    expect(sql).toContain(
      '"cloud_agent_worktrees"."organization_id" is distinct from "cli_sessions_v2"."organization_id"'
    );
    expect(sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is not null');
  });

  it('returns null for malformed placement probes without querying', async () => {
    const select = jest.fn();
    const database = { select } as never;

    await expect(
      findWorkspaceSessionPlacement(
        database,
        { userId: USER_ID, organizationId: null },
        { sessionId: 'bad\0id' }
      )
    ).resolves.toBeNull();
    await expect(
      findWorkspaceSessionPlacement(
        database,
        { userId: USER_ID, organizationId: null },
        { cloudAgentSessionId: '\uD800' }
      )
    ).resolves.toBeNull();
    expect(select).not.toHaveBeenCalled();
  });
});

describe('readWorktreeSessionManifest', () => {
  it('reads valid entries and treats malformed stored values as empty', () => {
    const entry = {
      sessionId: SESSION_ID,
      cloudAgentSessionId: CLOUD_SESSION_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    expect(readWorktreeSessionManifest([entry])).toEqual([entry]);
    expect(readWorktreeSessionManifest([{ ...entry, cloudAgentSessionId: '' }])).toEqual([]);
    expect(readWorktreeSessionManifest({ entries: [entry] })).toEqual([]);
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
