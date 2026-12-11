import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { cloud_agent_worktrees } from '@kilocode/db/schema';

import {
  checkWorkspaceChatTarget,
  queryAccessibleKiloSession,
  queryRetiringHostedSession,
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
    expect(manifestWhere.params).toEqual(expect.arrayContaining(['usr_1', 'workspace-chat']));
    expect(
      captured.orderings.map(ordering => dialect.sqlToQuery(ordering as never).sql).join(' ')
    ).toContain('"cloud_agent_worktrees"."worktree_id"');
  });
});

describe('queryAccessibleKiloSession', () => {
  it('honours parent-organization inheritance in the session read predicate', async () => {
    const captured = createCapturingDb();

    await expect(
      queryAccessibleKiloSession(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId: 'ses_1',
      })
    ).resolves.toBeNull();

    // Direct membership, live target organization, live parent organization,
    // and the permitted parent-role membership are each joined.
    expect(captured.joins).toHaveLength(4);
    expect(captured.chain.limit).toHaveBeenCalledWith(1);

    const dialect = new PgDialect();
    const generated = dialect.sqlToQuery(captured.whereCondition as never).sql;
    expect(generated).toContain('organization_memberships');
    expect(generated).toContain('"parent_organizations"."deleted_at"');
    expect(generated).toContain('"parent_organization_memberships"."id"');

    const joinSql = captured.joins
      .map(join => dialect.sqlToQuery(join.condition as never).sql)
      .join(' ');
    expect(joinSql).toContain('"parent_organization_memberships"."kilo_user_id"');
    expect(joinSql).toContain('"parent_organization_memberships"."role"');
    expect(joinSql).toContain('"parent_organizations"."deleted_at"');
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

describe('queryRetiringHostedSession', () => {
  function createSequencedDb(...results: unknown[][]) {
    let calls = 0;
    const conditions: unknown[] = [];
    const chain = {
      from: vi.fn((): unknown => chain),
      where: vi.fn((condition: unknown): unknown => {
        conditions.push(condition);
        return chain;
      }),
      limit: vi.fn(async () => results[calls++] ?? []),
    };
    return {
      db: { select: vi.fn(() => chain) },
      conditions,
      get calls() {
        return calls;
      },
    };
  }

  it('refuses a session a retirement row already names', async () => {
    const captured = createSequencedDb([{ sessionId: 'ses_retiring' }]);

    await expect(
      queryRetiringHostedSession(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId: 'ses_retiring',
        organizationId: null,
      })
    ).resolves.toBe(true);
    expect(captured.calls).toBe(1);
    const query = new PgDialect().sqlToQuery(captured.conditions[0] as never);
    expect(query.sql).toContain('"cli_session_retirements"."session_id" = ');
  });

  it('refuses a session a deleting or completed workspace still records', async () => {
    const captured = createSequencedDb([], [{ worktreeId: 'worktree_1' }]);

    await expect(
      queryRetiringHostedSession(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId: 'ses_retiring',
        organizationId: null,
      })
    ).resolves.toBe(true);
    expect(captured.calls).toBe(2);
    const query = new PgDialect().sqlToQuery(captured.conditions[1] as never);
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is not null');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_completed_at" is not null');
    expect(query.sql).toContain('"cloud_agent_worktrees"."session_manifest"');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deleted_session_ids"');
    expect(query.params).toEqual(expect.arrayContaining(['usr_1', 'ses_retiring']));
  });

  it('finds an organization session by tenant rather than by owner', async () => {
    const captured = createSequencedDb([], []);

    await queryRetiringHostedSession(captured.db as never, {
      kiloUserId: 'usr_member',
      kiloSessionId: 'ses_org',
      organizationId: 'org_1',
    });
    const retirement = new PgDialect().sqlToQuery(captured.conditions[0] as never);
    expect(retirement.sql).not.toContain('"cli_session_retirements"."kilo_user_id"');
    const workspace = new PgDialect().sqlToQuery(captured.conditions[1] as never);
    expect(workspace.sql).toContain('"cloud_agent_worktrees"."organization_id" = ');
    expect(workspace.sql).not.toContain('"cloud_agent_worktrees"."kilo_user_id"');
  });

  it('admits a session with no retirement and no deleting workspace', async () => {
    const captured = createSequencedDb([], []);

    await expect(
      queryRetiringHostedSession(captured.db as never, {
        kiloUserId: 'usr_1',
        kiloSessionId: 'ses_live',
        organizationId: null,
      })
    ).resolves.toBe(false);
    expect(captured.calls).toBe(2);
  });
});
