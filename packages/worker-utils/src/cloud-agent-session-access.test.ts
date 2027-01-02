import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { cloud_agent_worktrees } from '@kilocode/db/schema';

import {
  checkWorkspaceChatTarget,
  queryAccessibleCloudAgentSession,
  queryAccessibleCloudAgentSessionAndAccount,
  queryAccessibleCloudAgentSessionWithWorktree,
  queryAccessibleCloudAgentSessions,
  queryAccessibleKiloSession,
  queryAccessibleKiloSessionWithSessionScope,
  queryPersonalRuntimeControlAccountAndTarget,
  resolveWorktreeAccess,
} from './cloud-agent-session-access.js';

function createCapturingDb(rows: unknown[] = []) {
  const joins: { table: unknown; condition: unknown }[] = [];
  const whereConditions: unknown[] = [];
  const orderings: unknown[] = [];

  const chain = {
    from: vi.fn((): unknown => chain),
    leftJoin: vi.fn((table: unknown, condition: unknown): unknown => {
      joins.push({ table, condition });
      return chain;
    }),
    where: vi.fn((condition: unknown): unknown => {
      whereConditions.push(condition);
      return chain;
    }),
    orderBy: vi.fn((...conditions: unknown[]): unknown => {
      orderings.push(...conditions);
      return chain;
    }),
    limit: vi.fn(async () => rows),
  };

  return {
    db: { select: vi.fn(() => chain) },
    chain,
    joins,
    whereConditions,
    orderings,
    get whereCondition() {
      return whereConditions.at(-1);
    },
  };
}

function createSequentialCapturingDb(responses: unknown[][]) {
  const captures: Array<{
    joins: { table: unknown; condition: unknown }[];
    whereConditions: unknown[];
  }> = [];

  const select = vi.fn(() => {
    const capture = {
      joins: [] as { table: unknown; condition: unknown }[],
      whereConditions: [] as unknown[],
    };
    captures.push(capture);
    const rows = responses.shift() ?? [];
    const chain = {
      from: vi.fn((): unknown => chain),
      leftJoin: vi.fn((table: unknown, condition: unknown): unknown => {
        capture.joins.push({ table, condition });
        return chain;
      }),
      where: vi.fn((condition: unknown): unknown => {
        capture.whereConditions.push(condition);
        return chain;
      }),
      then: (resolve: (value: unknown) => void, reject?: (reason: unknown) => void) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  });

  return { db: { select }, captures };
}

function createUnionCapturingDb(rows: unknown[] = []) {
  const branches: Array<{
    selection: Record<string, unknown>;
    joins: { table: unknown; condition: unknown }[];
    whereConditions: unknown[];
    limits: unknown[];
  }> = [];
  const unionAll = vi.fn();
  const unionResult = {
    unionAll: (branch: unknown): unknown => {
      unionAll(branch);
      return unionResult;
    },
    then: (resolve: (value: unknown) => void, reject?: (reason: unknown) => void) =>
      Promise.resolve(rows).then(resolve, reject),
  };

  const select = vi.fn((selection: Record<string, unknown>) => {
    const branch = {
      selection,
      joins: [] as { table: unknown; condition: unknown }[],
      whereConditions: [] as unknown[],
      limits: [] as unknown[],
    };
    branches.push(branch);
    const chain = {
      from: vi.fn((): unknown => chain),
      leftJoin: vi.fn((table: unknown, condition: unknown): unknown => {
        branch.joins.push({ table, condition });
        return chain;
      }),
      where: vi.fn((condition: unknown): unknown => {
        branch.whereConditions.push(condition);
        return chain;
      }),
      limit: vi.fn((limit: unknown): unknown => {
        branch.limits.push(limit);
        return chain;
      }),
      unionAll: (branch: unknown): unknown => {
        unionAll(branch);
        return unionResult;
      },
    };
    return chain;
  });

  return { db: { select }, branches, select, unionAll };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('checkWorkspaceChatTarget', () => {
  it('checks the requested chat and reads workspace state from its worktree', async () => {
    const captured = createCapturingDb();
    await expect(
      checkWorkspaceChatTarget(captured.db as never, {
        cloudAgentSessionId: 'workspace-chat',
        userId: 'usr_1',
        organizationId: null,
      })
    ).resolves.toBe('not_found');

    const dialect = new PgDialect();
    expect(captured.joins).toHaveLength(1);
    expect(captured.joins.map(join => dialect.sqlToQuery(join.condition as never).sql)).toEqual([
      '"cli_sessions_v2"."cloud_agent_worktree_id" = "cloud_agent_worktrees"."worktree_id"',
    ]);
    expect(dialect.sqlToQuery(captured.whereCondition as never)).toMatchObject({
      sql: '"cli_sessions_v2"."cloud_agent_session_id" = $1',
      params: ['workspace-chat'],
    });
    expect(captured.db.select).toHaveBeenCalledWith(
      expect.objectContaining({ deletionStartedAt: cloud_agent_worktrees.deletion_started_at })
    );
  });

  it('scopes the manifest lookup to the caller tenant and orders it deterministically', async () => {
    const captured = createCapturingDb();
    await checkWorkspaceChatTarget(captured.db as never, {
      cloudAgentSessionId: 'workspace-chat',
      userId: 'usr_1',
      organizationId: null,
    });

    const dialect = new PgDialect();
    const manifestWhere = dialect.sqlToQuery(captured.whereConditions[0] as never);
    // Another owner's manifest entry names a client-supplied runtime id, so it must not decide
    // this caller's answer: the lookup is scoped to the caller and its personal tenant.
    expect(manifestWhere.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" = $1');
    expect(manifestWhere.sql).toContain('"cloud_agent_worktrees"."organization_id" is null');
    expect(manifestWhere.sql).toContain('@>');
    expect(manifestWhere.sql).toContain('::jsonb');
    expect(manifestWhere.sql).not.toContain('jsonb_array_elements');
    expect(manifestWhere.params).toEqual(
      expect.arrayContaining(['usr_1', JSON.stringify([{ cloudAgentSessionId: 'workspace-chat' }])])
    );
    expect(
      captured.orderings.map(ordering => dialect.sqlToQuery(ordering as never).sql).join(' ')
    ).toContain('"cloud_agent_worktrees"."worktree_id"');
  });

  it('encodes arbitrary runtime ids into a bound JSONB containment probe', async () => {
    const captured = createCapturingDb();
    const cloudAgentSessionId = `workspace_'";\\}]`;
    await checkWorkspaceChatTarget(captured.db as never, {
      cloudAgentSessionId,
      userId: 'usr_1',
      organizationId: null,
    });

    const dialect = new PgDialect();
    const manifestWhere = dialect.sqlToQuery(captured.whereConditions[0] as never);
    expect(manifestWhere.sql).toContain('@>');
    expect(manifestWhere.sql).not.toContain('jsonb_array_elements');
    expect(manifestWhere.sql).not.toContain(cloudAgentSessionId);
    expect(manifestWhere.params).toContain(JSON.stringify([{ cloudAgentSessionId }]));
    expect(manifestWhere.params).not.toContain(cloudAgentSessionId);
  });

  it('treats lone surrogates and NUL as matches-nothing rather than a failing jsonb cast', async () => {
    const dialect = new PgDialect();
    for (const cloudAgentSessionId of ['workspace_\ud800', 'workspace_\udc00', 'workspace_\0']) {
      const captured = createCapturingDb();
      await checkWorkspaceChatTarget(captured.db as never, {
        cloudAgentSessionId,
        userId: 'usr_1',
        organizationId: null,
      });
      const manifestWhere = dialect.sqlToQuery(captured.whereConditions[0] as never);
      expect(manifestWhere.sql).not.toContain('::jsonb');
      expect(manifestWhere.params).not.toContain(JSON.stringify([{ cloudAgentSessionId }]));
    }
  });
});

describe('queryAccessibleCloudAgentSessionWithWorktree', () => {
  const manifestRow = {
    sourcePriority: 0,
    worktreeId: 'worktree_1',
    organizationId: null,
    sessionManifest: [
      {
        sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
        cloudAgentSessionId: 'agent_1',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    kiloSessionId: null,
    cloudAgentSessionScopeId: null,
  };
  const legacyRow = {
    sourcePriority: 1,
    worktreeId: 'worktree_legacy',
    organizationId: null,
    sessionManifest: null,
    kiloSessionId: 'ses_legacy',
    cloudAgentSessionScopeId: 'agent_legacy',
  };

  it('returns the manifest worktree id from one union query while preserving the plain contract', async () => {
    const captured = createUnionCapturingDb([manifestRow]);

    await expect(
      queryAccessibleCloudAgentSessionWithWorktree(captured.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_1',
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn',
      organizationId: null,
      worktreeId: 'worktree_1',
    });
    expect(captured.select).toHaveBeenCalledTimes(2);
    expect(captured.unionAll).toHaveBeenCalledTimes(1);
    expect(captured.branches.map(branch => branch.limits)).toEqual([[1], [1]]);
    expect(captured.branches.map(branch => branch.joins.length)).toEqual([0, 4]);

    const dialect = new PgDialect();
    expect(
      captured.branches.map(branch => {
        const field = branch.selection.sourcePriority as { sql?: unknown };
        return dialect.sqlToQuery((field.sql ?? field) as never).sql;
      })
    ).toEqual(['0', '1']);

    const plain = createUnionCapturingDb([manifestRow]);
    await expect(
      queryAccessibleCloudAgentSession(plain.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_1',
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn',
      organizationId: null,
    });
    expect(plain.unionAll).toHaveBeenCalledTimes(1);
  });

  it('returns the legacy worktree id or null without a second round trip', async () => {
    const attached = createUnionCapturingDb([legacyRow]);
    await expect(
      queryAccessibleCloudAgentSessionWithWorktree(attached.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_legacy',
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_legacy',
      organizationId: null,
      worktreeId: 'worktree_legacy',
    });
    expect(attached.unionAll).toHaveBeenCalledTimes(1);

    const detached = createUnionCapturingDb([{ ...legacyRow, worktreeId: null }]);
    await expect(
      queryAccessibleCloudAgentSessionWithWorktree(detached.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_legacy',
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_legacy',
      organizationId: null,
      worktreeId: null,
    });
    expect(detached.unionAll).toHaveBeenCalledTimes(1);
  });

  it('prefers the manifest match when both union branches return a row', async () => {
    const captured = createUnionCapturingDb([legacyRow, manifestRow]);
    await expect(
      queryAccessibleCloudAgentSessionWithWorktree(captured.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_1',
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn',
      organizationId: null,
      worktreeId: 'worktree_1',
    });
    expect(captured.unionAll).toHaveBeenCalledTimes(1);
  });

  it('falls back to the legacy row when the manifest workspace does not carry the session', async () => {
    const captured = createUnionCapturingDb([{ ...manifestRow, sessionManifest: [] }, legacyRow]);
    await expect(
      queryAccessibleCloudAgentSessionWithWorktree(captured.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_legacy',
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_legacy',
      organizationId: null,
      worktreeId: 'worktree_legacy',
    });
  });
});

describe('queryAccessibleCloudAgentSessions', () => {
  it('uses one manifest query and one fallback query for manifest misses', async () => {
    const manifestRow = {
      worktree_id: 'worktree_1',
      kilo_user_id: 'usr_1',
      organization_id: null,
      deletion_started_at: null,
      session_manifest: [
        {
          sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
          cloudAgentSessionId: 'agent_1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    const legacyRow = {
      kiloUserId: 'usr_1',
      cloudAgentSessionId: 'agent_2',
      kiloSessionId: 'ses_000000000001AbCdEfGhIjKlMn',
      organizationId: null,
      cloudAgentSessionScopeId: 'agent_2',
    };
    const rows = [[manifestRow], [legacyRow]];
    const select = vi.fn(() => {
      const response = rows.shift() ?? [];
      const chain = {
        from: vi.fn((): unknown => chain),
        leftJoin: vi.fn((): unknown => chain),
        where: vi.fn((): unknown => chain),
        limit: vi.fn(async () => response),
        then: (resolve: (value: unknown) => void) => Promise.resolve(response).then(resolve),
      };
      return chain;
    });

    await expect(
      queryAccessibleCloudAgentSessions({ select } as never, [
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1', expectedOrganizationId: null },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_2', expectedOrganizationId: null },
      ])
    ).resolves.toEqual([
      { kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn', organizationId: null },
      { kiloSessionId: 'ses_000000000001AbCdEfGhIjKlMn', organizationId: null },
    ]);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('groups manifest and legacy predicates by tenant and combines session ids per group', async () => {
    const legacyRows = [
      {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_1',
        kiloSessionId: 'kilo_1',
        organizationId: null,
      },
      {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_2',
        kiloSessionId: 'kilo_2',
        organizationId: null,
      },
      {
        kiloUserId: 'usr_1',
        cloudAgentSessionId: 'agent_3',
        kiloSessionId: 'kilo_3',
        organizationId: 'org_a',
      },
      {
        kiloUserId: 'usr_2',
        cloudAgentSessionId: 'agent_4',
        kiloSessionId: 'kilo_4',
        organizationId: 'org_b',
      },
    ];
    const { db, captures } = createSequentialCapturingDb([[], legacyRows]);

    await expect(
      queryAccessibleCloudAgentSessions(db as never, [
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1', expectedOrganizationId: null },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_2', expectedOrganizationId: null },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_3', expectedOrganizationId: 'org_a' },
        { kiloUserId: 'usr_2', cloudAgentSessionId: 'agent_4' },
      ])
    ).resolves.toEqual([
      { kiloSessionId: 'kilo_1', organizationId: null },
      { kiloSessionId: 'kilo_2', organizationId: null },
      { kiloSessionId: 'kilo_3', organizationId: 'org_a' },
      { kiloSessionId: 'kilo_4', organizationId: 'org_b' },
    ]);
    expect(db.select).toHaveBeenCalledTimes(2);

    const dialect = new PgDialect();
    const manifest = dialect.sqlToQuery(captures[0]!.whereConditions[0] as never);
    // Three groups: (usr_1, personal), (usr_1, org_a), (usr_2, any scope). The two personal
    // session ids share one group predicate rather than repeating the owner and deletion filters.
    expect(countOccurrences(manifest.sql, '"cloud_agent_worktrees"."kilo_user_id" = ')).toBe(3);
    expect(
      countOccurrences(manifest.sql, '"cloud_agent_worktrees"."deletion_started_at" is null')
    ).toBe(3);
    expect(
      countOccurrences(manifest.sql, '"cloud_agent_worktrees"."deletion_completed_at" is null')
    ).toBe(3);
    expect(manifest.sql).toContain('"cloud_agent_worktrees"."organization_id" is null');
    expect(manifest.sql).toContain('"organization_memberships"');
    expect(manifest.sql).toContain('parent_organization_id');
    expect(manifest.sql).toContain('@>');
    expect(manifest.sql).not.toContain('jsonb_array_elements');
    expect(manifest.params).toEqual(
      expect.arrayContaining([
        'usr_1',
        'usr_2',
        'org_a',
        JSON.stringify([{ cloudAgentSessionId: 'agent_1' }]),
        JSON.stringify([{ cloudAgentSessionId: 'agent_2' }]),
        JSON.stringify([{ cloudAgentSessionId: 'agent_3' }]),
        JSON.stringify([{ cloudAgentSessionId: 'agent_4' }]),
      ])
    );

    const legacy = dialect.sqlToQuery(captures[1]!.whereConditions[0] as never);
    expect(countOccurrences(legacy.sql, '"cli_sessions_v2"."kilo_user_id" = ')).toBe(3);
    expect(countOccurrences(legacy.sql, '"cli_sessions_v2"."cloud_agent_session_id" in')).toBe(3);
    expect(legacy.sql).toContain('"cli_sessions_v2"."organization_id" is null');
    expect(legacy.sql).toContain('"parent_organizations"');
    expect(legacy.sql).toContain('"parent_organization_memberships"');
    expect(captures[1]!.joins).toHaveLength(4);
    const legacyJoinSql = captures[1]!.joins
      .map(join => dialect.sqlToQuery(join.condition as never).sql)
      .join(' ');
    expect(countOccurrences(legacyJoinSql, 'NOT EXISTS')).toBe(2);
    expect(legacyJoinSql).toContain(
      '"organization_service_accounts"."kilo_user_id" = "organization_memberships"."kilo_user_id"'
    );
    expect(legacyJoinSql).toContain(
      '"organization_service_accounts"."kilo_user_id" = "parent_organization_memberships"."kilo_user_id"'
    );
    expect(legacy.params).toEqual(
      expect.arrayContaining([
        'usr_1',
        'usr_2',
        'org_a',
        'agent_1',
        'agent_2',
        'agent_3',
        'agent_4',
      ])
    );
  });

  it('matches legacy fallback rows only to queries with the same expected tenant', async () => {
    const { db } = createSequentialCapturingDb([
      [],
      [
        {
          kiloUserId: 'usr_1',
          cloudAgentSessionId: 'agent_1',
          kiloSessionId: 'kilo_org',
          organizationId: 'org_a',
        },
        {
          kiloUserId: 'usr_1',
          cloudAgentSessionId: 'agent_2',
          kiloSessionId: 'kilo_personal',
          organizationId: null,
        },
      ],
    ]);

    await expect(
      queryAccessibleCloudAgentSessions(db as never, [
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1', expectedOrganizationId: null },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1', expectedOrganizationId: 'org_a' },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_2', expectedOrganizationId: 'org_a' },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_2', expectedOrganizationId: null },
      ])
    ).resolves.toEqual([
      null,
      { kiloSessionId: 'kilo_org', organizationId: 'org_a' },
      null,
      { kiloSessionId: 'kilo_personal', organizationId: null },
    ]);
  });

  it('filters manifest workspaces by each query tenant in a mixed-tenant batch', async () => {
    const manifestRow = {
      worktree_id: 'worktree_1',
      kilo_user_id: 'usr_1',
      organization_id: 'org_a',
      deletion_started_at: null,
      session_manifest: [
        {
          sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
          cloudAgentSessionId: 'agent_1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    const { db } = createSequentialCapturingDb([[manifestRow], []]);

    await expect(
      queryAccessibleCloudAgentSessions(db as never, [
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1', expectedOrganizationId: null },
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1', expectedOrganizationId: 'org_a' },
      ])
    ).resolves.toEqual([
      null,
      { kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn', organizationId: 'org_a' },
    ]);
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('skips every query for an empty batch and skips the fallback when the manifest answers', async () => {
    const select = vi.fn();
    await expect(queryAccessibleCloudAgentSessions({ select } as never, [])).resolves.toEqual([]);
    expect(select).not.toHaveBeenCalled();

    const manifestRow = {
      worktree_id: 'worktree_1',
      kilo_user_id: 'usr_1',
      organization_id: null,
      deletion_started_at: null,
      session_manifest: [
        {
          sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
          cloudAgentSessionId: 'agent_1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    const chain = {
      from: vi.fn((): unknown => chain),
      leftJoin: vi.fn((): unknown => chain),
      where: vi.fn((): unknown => chain),
      limit: vi.fn(async () => []),
      then: (resolve: (value: unknown) => void) => Promise.resolve([manifestRow]).then(resolve),
    };
    const manifestSelect = vi.fn(() => chain);
    await expect(
      queryAccessibleCloudAgentSessions({ select: manifestSelect } as never, [
        { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1' },
      ])
    ).resolves.toEqual([{ kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn', organizationId: null }]);
    expect(manifestSelect).toHaveBeenCalledTimes(1);
  });
});

describe('the retired-row fallback', () => {
  const excludesDeletedWorkspace = (condition: unknown) => {
    const { sql } = new PgDialect().sqlToQuery(condition as never);
    const guard = sql.slice(sql.indexOf('NOT EXISTS'));
    expect(sql).toContain('NOT EXISTS');
    expect(guard).toContain(
      '"cloud_agent_worktrees"."worktree_id" = "cli_sessions_v2"."cloud_agent_worktree_id"'
    );
    expect(guard).toContain('"cloud_agent_worktrees"."deletion_started_at" IS NOT NULL');
    expect(guard).toContain('"cloud_agent_worktrees"."deletion_completed_at" IS NOT NULL');
  };

  it('excludes a chat whose workspace is being deleted from a single lookup', async () => {
    const captured = createUnionCapturingDb();
    await queryAccessibleCloudAgentSession(captured.db as never, {
      kiloUserId: 'usr_1',
      cloudAgentSessionId: 'agent_1',
    });
    expect(captured.unionAll).toHaveBeenCalledTimes(1);
    excludesDeletedWorkspace(captured.branches[1]?.whereConditions[0]);
  });

  it('excludes a chat whose workspace is being deleted from a batch lookup', async () => {
    const captured = createSequentialCapturingDb([[], []]);
    await queryAccessibleCloudAgentSessions(captured.db as never, [
      { kiloUserId: 'usr_1', cloudAgentSessionId: 'agent_1' },
    ]);
    excludesDeletedWorkspace(captured.captures[1]?.whereConditions[0]);
  });
});

describe('queryAccessibleKiloSession', () => {
  it('honours parent-organization inheritance in the session read predicate', async () => {
    const captured = createUnionCapturingDb();

    await expect(
      queryAccessibleKiloSession(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId: 'ses_1',
      })
    ).resolves.toBeNull();

    expect(captured.select).toHaveBeenCalledTimes(2);
    expect(captured.unionAll).toHaveBeenCalledTimes(1);
    expect(captured.branches.map(branch => branch.limits)).toEqual([[1], [1]]);
    // Direct membership, live target organization, live parent organization,
    // and the permitted parent-role membership are each joined.
    expect(captured.branches[1]?.joins).toHaveLength(4);

    const dialect = new PgDialect();
    const generated = dialect.sqlToQuery(captured.branches[1]?.whereConditions[0] as never).sql;
    expect(generated).toContain('organization_memberships');
    expect(generated).toContain('"parent_organizations"."deleted_at"');
    expect(generated).toContain('"parent_organization_memberships"."id"');

    const joinSql = (captured.branches[1]?.joins ?? [])
      .map(join => dialect.sqlToQuery(join.condition as never).sql)
      .join(' ');
    expect(joinSql).toContain('"parent_organization_memberships"."kilo_user_id"');
    expect(joinSql).toContain('"parent_organization_memberships"."role"');
    expect(joinSql).toContain('"parent_organizations"."deleted_at"');
  });

  it('prefers a manifest match over a legacy row returned by the same union query', async () => {
    const captured = createUnionCapturingDb([
      {
        sourcePriority: 1,
        worktreeId: null,
        organizationId: null,
        sessionManifest: null,
        kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn',
        cloudAgentSessionScopeId: 'agent_legacy',
      },
      {
        sourcePriority: 0,
        worktreeId: 'worktree_1',
        organizationId: null,
        sessionManifest: [
          {
            sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
            cloudAgentSessionId: 'agent_1',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        kiloSessionId: null,
        cloudAgentSessionScopeId: null,
      },
    ]);

    await expect(
      queryAccessibleKiloSessionWithSessionScope(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn',
        expectedCloudAgentSessionScopeId: 'agent_1',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn',
      organizationId: null,
      cloudAgentSessionScopeId: 'agent_1',
    });
    expect(captured.unionAll).toHaveBeenCalledTimes(1);
  });

  it('encodes arbitrary Kilo session ids into a bound JSONB containment probe', async () => {
    const captured = createUnionCapturingDb();
    const kiloSessionId = `ses_'";\\}]`;

    await expect(
      queryAccessibleKiloSession(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId,
      })
    ).resolves.toBeNull();

    const dialect = new PgDialect();
    const manifestWhere = dialect.sqlToQuery(captured.branches[0]?.whereConditions[0] as never);
    expect(manifestWhere.sql).toContain('@>');
    expect(manifestWhere.sql).toContain('::jsonb');
    expect(manifestWhere.sql).not.toContain('jsonb_array_elements');
    expect(manifestWhere.sql).not.toContain(kiloSessionId);
    expect(manifestWhere.params).toContain(JSON.stringify([{ sessionId: kiloSessionId }]));
    expect(manifestWhere.params).not.toContain(kiloSessionId);
  });
});

describe('queryPersonalRuntimeControlAccountAndTarget', () => {
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';

  it('merges the account, manifest, and legacy lookups into one round trip', async () => {
    const row = {
      source_priority: 0,
      blocked_at: null,
      blocked_reason: null,
      kilo_session_id: null,
      session_manifest: null,
      worktree_id: null,
    };
    const captured = createUnionCapturingDb([row]);

    await expect(
      queryPersonalRuntimeControlAccountAndTarget(
        captured.db as never,
        'usr_1',
        cloudAgentSessionId
      )
    ).resolves.toEqual({ account: { blocked: false }, target: null });

    expect(captured.select).toHaveBeenCalledTimes(3);
    expect(captured.unionAll).toHaveBeenCalledTimes(2);
    expect(captured.branches).toHaveLength(3);
    expect(captured.branches.map(branch => branch.limits)).toEqual([[1], [1], [1]]);
    const keys = captured.branches.map(branch => Object.keys(branch.selection));
    expect(keys[1]).toEqual(keys[0]);
    expect(keys[2]).toEqual(keys[0]);

    const dialect = new PgDialect();
    const accountWhere = dialect.sqlToQuery(captured.branches[0]!.whereConditions[0] as never);
    expect(accountWhere.sql).toContain('"kilocode_users"."id" = $1');
    expect(accountWhere.params).toEqual(['usr_1']);
    const manifestWhere = dialect.sqlToQuery(captured.branches[1]!.whereConditions[0] as never);
    expect(manifestWhere.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" = $1');
    expect(manifestWhere.sql).toContain('"cloud_agent_worktrees"."organization_id" is null');
    expect(manifestWhere.sql).toContain('@>');
    expect(manifestWhere.sql).toContain('::jsonb');
    const legacyWhere = dialect.sqlToQuery(captured.branches[2]!.whereConditions[0] as never);
    expect(legacyWhere.sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" = $');
    expect(legacyWhere.sql).toContain('"cli_sessions_v2"."organization_id" is null');
    expect(legacyWhere.sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(legacyWhere.params).toEqual(expect.arrayContaining(['usr_1', cloudAgentSessionId]));
    expect(captured.branches[2]!.joins).toHaveLength(1);
  });

  it('reports missing and blocked accounts from the account branch', async () => {
    const missing = createUnionCapturingDb([]);
    await expect(
      queryPersonalRuntimeControlAccountAndTarget(missing.db as never, 'usr_1', cloudAgentSessionId)
    ).resolves.toEqual({ account: null, target: null });

    const blocked = createUnionCapturingDb([
      {
        source_priority: 0,
        blocked_at: '2026-01-01T00:00:00.000Z',
        blocked_reason: null,
        kilo_session_id: null,
        session_manifest: null,
        worktree_id: null,
      },
    ]);
    await expect(
      queryPersonalRuntimeControlAccountAndTarget(blocked.db as never, 'usr_1', cloudAgentSessionId)
    ).resolves.toEqual({ account: { blocked: true }, target: null });
  });

  it('resolves a manifest member and falls back to the legacy row', async () => {
    const manifest = createUnionCapturingDb([
      {
        source_priority: 0,
        blocked_at: null,
        blocked_reason: null,
        kilo_session_id: null,
        session_manifest: null,
        worktree_id: null,
      },
      {
        source_priority: 1,
        blocked_at: null,
        blocked_reason: null,
        kilo_session_id: null,
        session_manifest: [
          {
            sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
            cloudAgentSessionId,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        worktree_id: 'worktree_1',
      },
      {
        source_priority: 2,
        blocked_at: null,
        blocked_reason: null,
        kilo_session_id: 'ses_legacy',
        session_manifest: null,
        worktree_id: 'worktree_legacy',
      },
    ]);
    await expect(
      queryPersonalRuntimeControlAccountAndTarget(
        manifest.db as never,
        'usr_1',
        cloudAgentSessionId
      )
    ).resolves.toEqual({
      account: { blocked: false },
      target: { kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn', worktreeId: 'worktree_1' },
    });

    const legacy = createUnionCapturingDb([
      {
        source_priority: 0,
        blocked_at: null,
        blocked_reason: null,
        kilo_session_id: null,
        session_manifest: null,
        worktree_id: null,
      },
      {
        source_priority: 2,
        blocked_at: null,
        blocked_reason: null,
        kilo_session_id: 'ses_legacy',
        session_manifest: null,
        worktree_id: 'worktree_legacy',
      },
    ]);
    await expect(
      queryPersonalRuntimeControlAccountAndTarget(legacy.db as never, 'usr_1', cloudAgentSessionId)
    ).resolves.toEqual({
      account: { blocked: false },
      target: { kiloSessionId: 'ses_legacy', worktreeId: 'worktree_legacy' },
    });
  });
});

describe('queryAccessibleCloudAgentSessionAndAccount', () => {
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const accountRow = {
    source_priority: 0,
    blocked_at: null,
    blocked_reason: null,
    worktree_id: null,
    organization_id: null,
    session_manifest: null,
    kilo_session_id: null,
    cloud_agent_session_scope_id: null,
  };
  const manifestRow = {
    source_priority: 1,
    blocked_at: null,
    blocked_reason: null,
    worktree_id: 'worktree_1',
    organization_id: null,
    session_manifest: [
      {
        sessionId: 'ses_000000000000AbCdEfGhIjKlMn',
        cloudAgentSessionId,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    kilo_session_id: null,
    cloud_agent_session_scope_id: null,
  };
  const legacyRow = {
    source_priority: 2,
    blocked_at: null,
    blocked_reason: null,
    worktree_id: 'worktree_legacy',
    organization_id: null,
    session_manifest: null,
    kilo_session_id: 'ses_legacy',
    cloud_agent_session_scope_id: cloudAgentSessionId,
  };

  it('merges the account, manifest, and legacy lookups into one identical-shape union', async () => {
    const captured = createUnionCapturingDb([accountRow, manifestRow, legacyRow]);

    await expect(
      queryAccessibleCloudAgentSessionAndAccount(captured.db as never, {
        kiloUserId: 'usr_1',
        cloudAgentSessionId,
      })
    ).resolves.toEqual({
      account: { blocked: false },
      session: { kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn', organizationId: null },
    });

    expect(captured.select).toHaveBeenCalledTimes(3);
    expect(captured.unionAll).toHaveBeenCalledTimes(2);
    expect(captured.branches.map(branch => branch.limits)).toEqual([[1], [1], [1]]);
    expect(captured.branches.map(branch => branch.joins.length)).toEqual([0, 0, 4]);

    const expectedKeys = [
      'source_priority',
      'blocked_at',
      'blocked_reason',
      'worktree_id',
      'organization_id',
      'session_manifest',
      'kilo_session_id',
      'cloud_agent_session_scope_id',
    ];
    for (const branch of captured.branches) {
      expect(Object.keys(branch.selection)).toEqual(expectedKeys);
    }

    const dialect = new PgDialect();
    const accountWhere = dialect.sqlToQuery(captured.branches[0]!.whereConditions[0] as never);
    expect(accountWhere.sql).toContain('"kilocode_users"."id" = $1');
    expect(accountWhere.params).toEqual(['usr_1']);

    const fieldSql = (branchIndex: number, key: string): string => {
      const field = captured.branches[branchIndex]!.selection[key] as { sql?: unknown };
      return dialect.sqlToQuery(field.sql as never).sql;
    };
    expect(fieldSql(0, 'blocked_at')).toContain('"kilocode_users"."blocked_at"');
    expect(fieldSql(0, 'blocked_reason')).toContain('"kilocode_users"."blocked_reason"');
    expect(fieldSql(0, 'worktree_id')).toContain('NULL::text');
    expect(fieldSql(0, 'organization_id')).toContain('NULL::uuid');
    expect(fieldSql(0, 'session_manifest')).toContain('NULL::jsonb');
    expect(fieldSql(1, 'blocked_at')).toContain('NULL::timestamptz');
    expect(fieldSql(1, 'blocked_reason')).toContain('NULL::text');
    expect(fieldSql(2, 'blocked_at')).toContain('NULL::timestamptz');
    expect(fieldSql(2, 'session_manifest')).toContain('NULL::jsonb');
  });

  it('shares the manifest and legacy access predicates with queryAccessibleCloudAgentSession', async () => {
    const combined = createUnionCapturingDb();
    const plain = createUnionCapturingDb();
    const query = { kiloUserId: 'usr_1', cloudAgentSessionId };

    await queryAccessibleCloudAgentSessionAndAccount(combined.db as never, query);
    await queryAccessibleCloudAgentSession(plain.db as never, query);

    const dialect = new PgDialect();
    const combinedManifest = dialect.sqlToQuery(combined.branches[1]!.whereConditions[0] as never);
    const plainManifest = dialect.sqlToQuery(plain.branches[0]!.whereConditions[0] as never);
    expect(combinedManifest).toEqual(plainManifest);
    expect(combinedManifest.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" = $1');
    expect(combinedManifest.sql).toContain('@>');
    expect(combinedManifest.sql).toContain('::jsonb');

    const combinedLegacy = dialect.sqlToQuery(combined.branches[2]!.whereConditions[0] as never);
    const plainLegacy = dialect.sqlToQuery(plain.branches[1]!.whereConditions[0] as never);
    expect(combinedLegacy).toEqual(plainLegacy);
    expect(combinedLegacy.sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" = $');
    expect(combinedLegacy.sql).toContain('NOT EXISTS');
    expect(combinedLegacy.sql).toContain('"parent_organizations"."deleted_at"');

    const legacyJoinSql = combined.branches[2]!.joins.map(
      join => dialect.sqlToQuery(join.condition as never).sql
    ).join(' ');
    expect(legacyJoinSql).toContain('"parent_organization_memberships"."role"');
    expect(legacyJoinSql).toContain('"parent_organizations"."deleted_at"');
  });

  it('reports missing and blocked accounts from either blocked column', async () => {
    const query = { kiloUserId: 'usr_1', cloudAgentSessionId };

    const missing = createUnionCapturingDb([]);
    await expect(
      queryAccessibleCloudAgentSessionAndAccount(missing.db as never, query)
    ).resolves.toEqual({ account: null, session: null });

    for (const account of [
      { ...accountRow, blocked_at: '2026-01-01T00:00:00.000Z' },
      { ...accountRow, blocked_reason: 'terms' },
    ]) {
      const blocked = createUnionCapturingDb([account]);
      await expect(
        queryAccessibleCloudAgentSessionAndAccount(blocked.db as never, query)
      ).resolves.toEqual({ account: { blocked: true }, session: null });
    }
  });

  it('prefers a manifest match and falls back to the legacy row', async () => {
    const query = { kiloUserId: 'usr_1', cloudAgentSessionId };

    const both = createUnionCapturingDb([legacyRow, manifestRow, accountRow]);
    await expect(
      queryAccessibleCloudAgentSessionAndAccount(both.db as never, query)
    ).resolves.toEqual({
      account: { blocked: false },
      session: { kiloSessionId: 'ses_000000000000AbCdEfGhIjKlMn', organizationId: null },
    });

    const fallback = createUnionCapturingDb([
      accountRow,
      { ...manifestRow, session_manifest: [] },
      legacyRow,
    ]);
    await expect(
      queryAccessibleCloudAgentSessionAndAccount(fallback.db as never, query)
    ).resolves.toEqual({
      account: { blocked: false },
      session: { kiloSessionId: 'ses_legacy', organizationId: null },
    });
  });
});

describe('resolveWorktreeAccess', () => {
  const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';

  it('authorizes the exact owner and organization from the worktree row alone', async () => {
    const row = {
      worktreeId,
      kiloUserId: 'usr_1',
      organizationId: '22222222-2222-4222-8222-222222222222',
    };
    const captured = createCapturingDb([row]);

    await expect(
      resolveWorktreeAccess(captured.db as never, {
        kiloUserId: 'usr_1',
        worktreeId,
        organizationId: row.organizationId,
      })
    ).resolves.toEqual(row);

    expect(captured.joins).toHaveLength(4);
    const joinSql = captured.joins
      .map(join => new PgDialect().sqlToQuery(join.condition as never).sql)
      .join(' ');
    expect(joinSql).toContain('"organization_memberships"."organization_id"');
    expect(joinSql).toContain('"parent_organization_memberships"."kilo_user_id"');
    const query = new PgDialect().sqlToQuery(captured.whereCondition as never);
    expect(query.sql).toContain('"cloud_agent_worktrees"."worktree_id" = ');
    expect(query.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" = ');
    expect(query.sql).toContain('"cloud_agent_worktrees"."organization_id" = ');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is null');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_completed_at" is null');
    expect(query.params).toEqual(expect.arrayContaining([worktreeId, 'usr_1', row.organizationId]));
  });

  it('requires an exact null tenant for a personal workspace', async () => {
    const captured = createCapturingDb();
    await expect(
      resolveWorktreeAccess(captured.db as never, {
        kiloUserId: 'usr_1',
        worktreeId,
        organizationId: null,
      })
    ).resolves.toBeNull();
    const query = new PgDialect().sqlToQuery(captured.whereCondition as never);
    expect(query.sql).toContain('"cloud_agent_worktrees"."organization_id" is null');
    expect(captured.joins).toHaveLength(4);
    expect(query.params).toEqual(expect.arrayContaining([worktreeId, 'usr_1']));
  });
});
