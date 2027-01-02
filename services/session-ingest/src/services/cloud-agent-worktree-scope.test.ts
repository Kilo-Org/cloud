import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { CloudAgentSessionScopeV2 } from '@kilocode/session-ingest-contracts';
import {
  cloudAgentOrganizationIdSchema,
  encodeCloudAgentSessionScopeV2Headers,
  parseCloudAgentSessionScopeV2Headers,
  tryEncodeCloudAgentSessionScopeV2Headers,
} from '@kilocode/session-ingest-contracts';
import {
  CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH,
  resolveScopedChildSession,
  resolveScopedCreateParent,
  type AncestryNode,
} from './cloud-agent-worktree-scope';

const userId = 'usr_test';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const organizationId = cloudAgentOrganizationIdSchema.parse('33333333-3333-4333-8333-333333333333');
const memberRootId = 'ses_11111111111111111111111111';
const otherRootId = 'ses_22222222222222222222222222';
const childId = 'ses_33333333333333333333333333';
const grandchildId = 'ses_44444444444444444444444444';

const scope: CloudAgentSessionScopeV2 = {
  worktreeId,
  organizationId,
  memberRootKiloSessionIds: [memberRootId],
};

type TargetFields = {
  sessionId: string;
  parentSessionId: string | null;
  organizationId: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  cloudAgentWorktreeId: string | null;
};

function targetRow(overrides: Partial<TargetFields> = {}): TargetFields {
  return {
    sessionId: childId,
    parentSessionId: memberRootId,
    organizationId,
    cloudAgentSessionId: null,
    cloudAgentSessionScopeId: 'workspace_scope',
    cloudAgentWorktreeId: worktreeId,
    ...overrides,
  };
}

function combinedRow(
  target: TargetFields | null,
  root: Partial<AncestryNode> & Pick<AncestryNode, 'sessionId'> = {
    sessionId: memberRootId,
  }
): Record<string, unknown> {
  if (!target) {
    return {
      targetSessionId: null,
      targetParentSessionId: null,
      targetOrganizationId: null,
      targetCloudAgentSessionId: null,
      targetCloudAgentSessionScopeId: null,
      targetCloudAgentWorktreeId: null,
      rootSessionId: null,
      rootParentSessionId: null,
      rootCloudAgentSessionId: null,
      rootCloudAgentSessionScopeId: null,
    };
  }
  return {
    targetSessionId: target.sessionId,
    targetParentSessionId: target.parentSessionId,
    targetOrganizationId: target.organizationId,
    targetCloudAgentSessionId: target.cloudAgentSessionId,
    targetCloudAgentSessionScopeId: target.cloudAgentSessionScopeId,
    targetCloudAgentWorktreeId: target.cloudAgentWorktreeId,
    rootSessionId: root.sessionId,
    rootParentSessionId: root.parentSessionId ?? null,
    rootCloudAgentSessionId: root.cloudAgentSessionId ?? null,
    rootCloudAgentSessionScopeId: root.cloudAgentSessionScopeId ?? null,
  };
}

function makeScopeDb() {
  const executeQueries: SQL[] = [];
  const rows: unknown[][] = [];
  const select = vi.fn(() => {
    throw new Error('scoped resolution must not execute a separate select');
  });
  const execute = vi.fn(async (query: SQL) => {
    executeQueries.push(query);
    return { rows: rows.shift() ?? [] };
  });
  return {
    db: { select, execute } as never,
    select,
    execute,
    executeQueries,
    pushRow: (row: unknown | null) => rows.push(row === null ? [] : [row]),
  };
}

function queryOf(condition: SQL) {
  return new PgDialect().sqlToQuery(condition);
}

function expectSingleStatement(fake: ReturnType<typeof makeScopeDb>) {
  expect(fake.execute).toHaveBeenCalledTimes(1);
  expect(fake.select).not.toHaveBeenCalled();
}

describe('resolveScopedChildSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('resolves the target and ancestry root in one scoped statement', async () => {
    const fake = makeScopeDb();
    fake.pushRow(
      combinedRow(targetRow({ cloudAgentSessionScopeId: 'workspace_root' }), {
        sessionId: memberRootId,
        cloudAgentSessionId: 'workspace_root',
      })
    );

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope,
    });

    expect(result).toEqual({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
    expectSingleStatement(fake);
  });

  it('parameterizes owner, organization, worktree, and membership values in one query', async () => {
    const fake = makeScopeDb();
    fake.pushRow(null);

    await resolveScopedChildSession(fake.db, { kiloUserId: userId, sessionId: childId, scope });

    expectSingleStatement(fake);
    const query = queryOf(fake.executeQueries[0]);
    expect(query.sql).toContain('WITH RECURSIVE');
    expect(query.sql).toContain('scoped_target');
    expect(query.sql).toContain('"organization_memberships"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"organization_service_accounts"."status" <>');
    expect(query.sql).toContain('parent.kilo_user_id =');
    expect(query.sql).toContain('parent.organization_id =');
    expect(query.sql).toContain('parent.cloud_agent_worktree_id =');
    expect(query.sql).toContain('NOT (parent.session_id = ANY(ancestry.path))');
    expect(query.params).toContain(userId);
    expect(query.params).toContain(organizationId);
    expect(query.params).toContain(worktreeId);
    expect(query.params).toContain(childId);
    expect(query.params).toContain(CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH);
  });

  it('uses IS NULL for personal scope and skips organization membership', async () => {
    const fake = makeScopeDb();
    fake.pushRow(null);

    await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope: { ...scope, organizationId: null },
    });

    expectSingleStatement(fake);
    const query = queryOf(fake.executeQueries[0]);
    expect(query.sql).toContain('"cli_sessions_v2"."organization_id" is null');
    expect(query.sql).toContain('parent.organization_id IS NULL');
    expect(query.sql).not.toContain('organization_memberships');
    expect(query.params).not.toContain(organizationId);
  });

  it('denies when the target row is absent without issuing a second statement', async () => {
    const fake = makeScopeDb();
    fake.pushRow(null);

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
    expectSingleStatement(fake);
  });

  it('denies a root target', async () => {
    const fake = makeScopeDb();
    fake.pushRow(combinedRow(targetRow({ parentSessionId: null }), { sessionId: memberRootId }));

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: memberRootId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
    expectSingleStatement(fake);
  });

  it('denies when no terminal ancestor root was reached', async () => {
    const fake = makeScopeDb();
    const row = combinedRow(targetRow());
    row.rootSessionId = null;
    row.rootCloudAgentSessionId = null;
    row.rootCloudAgentSessionScopeId = null;
    fake.pushRow(row);

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
    expectSingleStatement(fake);
  });

  it('denies a child without a scope id', async () => {
    const fake = makeScopeDb();
    fake.pushRow(
      combinedRow(targetRow({ cloudAgentSessionScopeId: null }), {
        sessionId: memberRootId,
        cloudAgentSessionId: 'workspace_root',
      })
    );

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
  });

  it('falls back to the root cloud agent session id only when the root scope id is null', async () => {
    const fake = makeScopeDb();
    fake.pushRow(
      combinedRow(targetRow({ cloudAgentSessionScopeId: 'workspace_root' }), {
        sessionId: memberRootId,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: null,
      })
    );

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope,
    });

    expect(result).toEqual({
      kind: 'ok',
      rootScopeId: 'workspace_root',
      memberRootSessionId: memberRootId,
    });
  });

  it('denies when the walk reaches a root that is not an asserted member', async () => {
    const fake = makeScopeDb();
    fake.pushRow(
      combinedRow(targetRow(), {
        sessionId: otherRootId,
        cloudAgentSessionId: 'workspace_other',
      })
    );

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: grandchildId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
  });

  it('denies when the child scope id does not match the reached member root scope', async () => {
    const fake = makeScopeDb();
    fake.pushRow(
      combinedRow(targetRow({ cloudAgentSessionScopeId: 'workspace_stale' }), {
        sessionId: memberRootId,
        cloudAgentSessionId: 'workspace_root',
        cloudAgentSessionScopeId: 'workspace_root',
      })
    );

    const result = await resolveScopedChildSession(fake.db, {
      kiloUserId: userId,
      sessionId: childId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
  });
});

describe('resolveScopedCreateParent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('resolves a member-root parent and uses its cloud agent session id as scope', async () => {
    const fake = makeScopeDb();
    const target = targetRow({
      sessionId: memberRootId,
      parentSessionId: null,
      cloudAgentSessionId: 'workspace_root',
      cloudAgentSessionScopeId: null,
    });
    const row = combinedRow(target, { sessionId: memberRootId });
    row.rootSessionId = null;
    row.rootCloudAgentSessionId = null;
    row.rootCloudAgentSessionScopeId = null;
    fake.pushRow(row);

    const result = await resolveScopedCreateParent(fake.db, {
      kiloUserId: userId,
      parentSessionId: memberRootId,
      scope,
    });

    expect(result).toEqual({
      kind: 'ok',
      parent: target,
      memberRoot: target,
      memberRootScopeId: 'workspace_root',
    });
    expectSingleStatement(fake);
  });

  it('permits a null parent scope and rejects a mismatching non-null parent scope', async () => {
    const rootFake = makeScopeDb();
    rootFake.pushRow(
      combinedRow(
        targetRow({
          sessionId: memberRootId,
          parentSessionId: null,
          cloudAgentSessionId: 'workspace_root',
          cloudAgentSessionScopeId: null,
        }),
        { sessionId: memberRootId }
      )
    );
    await expect(
      resolveScopedCreateParent(rootFake.db, {
        kiloUserId: userId,
        parentSessionId: memberRootId,
        scope,
      })
    ).resolves.toMatchObject({ kind: 'ok', memberRootScopeId: 'workspace_root' });

    const mismatchFake = makeScopeDb();
    mismatchFake.pushRow(
      combinedRow(
        targetRow({
          sessionId: childId,
          parentSessionId: memberRootId,
          cloudAgentSessionScopeId: 'workspace_other',
        }),
        {
          sessionId: memberRootId,
          cloudAgentSessionId: 'workspace_root',
          cloudAgentSessionScopeId: 'workspace_root',
        }
      )
    );
    await expect(
      resolveScopedCreateParent(mismatchFake.db, {
        kiloUserId: userId,
        parentSessionId: childId,
        scope,
      })
    ).resolves.toEqual({ kind: 'denied' });
  });

  it('resolves a child parent only when its walk reaches an asserted member root', async () => {
    const fake = makeScopeDb();
    fake.pushRow(
      combinedRow(targetRow({ sessionId: childId, cloudAgentSessionScopeId: 'workspace_scope' }), {
        sessionId: memberRootId,
        cloudAgentSessionId: 'workspace_scope',
        cloudAgentSessionScopeId: 'workspace_scope',
      })
    );

    const result = await resolveScopedCreateParent(fake.db, {
      kiloUserId: userId,
      parentSessionId: childId,
      scope,
    });

    expect(result).toMatchObject({
      kind: 'ok',
      parent: { sessionId: childId },
      memberRoot: { sessionId: memberRootId },
      memberRootScopeId: 'workspace_scope',
    });
    expectSingleStatement(fake);
  });

  it('denies a root parent that is not an asserted member root', async () => {
    const fake = makeScopeDb();
    const row = combinedRow(
      targetRow({
        sessionId: otherRootId,
        parentSessionId: null,
        cloudAgentSessionId: 'workspace_other',
      }),
      { sessionId: otherRootId }
    );
    row.rootSessionId = null;
    row.rootCloudAgentSessionId = null;
    row.rootCloudAgentSessionScopeId = null;
    fake.pushRow(row);

    const result = await resolveScopedCreateParent(fake.db, {
      kiloUserId: userId,
      parentSessionId: otherRootId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
  });

  it('denies a missing owned row with one statement', async () => {
    const fake = makeScopeDb();
    fake.pushRow(null);

    const result = await resolveScopedCreateParent(fake.db, {
      kiloUserId: userId,
      parentSessionId: childId,
      scope,
    });

    expect(result).toEqual({ kind: 'denied' });
    expectSingleStatement(fake);
  });
});

describe('Cloud Agent session scope v2 header codec', () => {
  it('round-trips an organization scope', () => {
    const input: CloudAgentSessionScopeV2 = {
      worktreeId,
      organizationId,
      memberRootKiloSessionIds: [memberRootId, otherRootId],
    };
    expect(
      parseCloudAgentSessionScopeV2Headers(encodeCloudAgentSessionScopeV2Headers(input))
    ).toEqual({ kind: 'ok', scope: input });
  });

  it('round-trips a personal scope as the explicit personal sentinel', () => {
    const input: CloudAgentSessionScopeV2 = {
      worktreeId,
      organizationId: null,
      memberRootKiloSessionIds: [memberRootId],
    };
    const headers = encodeCloudAgentSessionScopeV2Headers(input);
    expect(headers.expectedOrganization).toBe('personal');
    expect(parseCloudAgentSessionScopeV2Headers(headers)).toEqual({ kind: 'ok', scope: input });
  });

  it('parses a repeated member root the encoder writes back to the distinct list', () => {
    const input: CloudAgentSessionScopeV2 = {
      worktreeId,
      organizationId,
      memberRootKiloSessionIds: [memberRootId, memberRootId],
    };
    const headers = encodeCloudAgentSessionScopeV2Headers(input);
    expect(headers.memberRootKiloSessionIds).toBe(`${memberRootId},${memberRootId}`);
    expect(parseCloudAgentSessionScopeV2Headers(headers)).toEqual({
      kind: 'ok',
      scope: { ...input, memberRootKiloSessionIds: [memberRootId] },
    });
  });

  it.each([
    ['a worktree id that is not a UUID', 'worktree_test'],
    ['a scope id without the worktree prefix', 'workspace_11111111-1111-4111-8111-111111111111'],
  ])('refuses to encode %s', (_label, invalidWorktreeId) => {
    const scope = {
      worktreeId: invalidWorktreeId as CloudAgentSessionScopeV2['worktreeId'],
      organizationId,
      memberRootKiloSessionIds: [memberRootId],
    };

    expect(tryEncodeCloudAgentSessionScopeV2Headers(scope)).toBeNull();
    expect(() => encodeCloudAgentSessionScopeV2Headers(scope)).toThrow(/not encodable/);
  });

  it.each([
    [
      'a non-uuid organization',
      { organizationId: 'org-a' as CloudAgentSessionScopeV2['organizationId'] },
    ],
    ['an empty member-root list', { memberRootKiloSessionIds: [] }],
    [
      'more member roots than the contract allows',
      {
        memberRootKiloSessionIds: Array.from(
          { length: 33 },
          (_, index) => `ses_${index.toString(36).padStart(26, '0')}`
        ),
      },
    ],
  ])('refuses to encode %s', (_label, override) => {
    const scope: CloudAgentSessionScopeV2 = {
      worktreeId,
      organizationId,
      memberRootKiloSessionIds: [memberRootId],
      ...override,
    };

    expect(tryEncodeCloudAgentSessionScopeV2Headers(scope)).toBeNull();
    expect(() => encodeCloudAgentSessionScopeV2Headers(scope)).toThrow(/not encodable/);
  });

  it('de-duplicates repeated member roots', () => {
    const parsed = parseCloudAgentSessionScopeV2Headers({
      worktreeId,
      expectedOrganization: organizationId,
      memberRootKiloSessionIds: `${memberRootId},${memberRootId}`,
    });
    expect(parsed).toEqual({
      kind: 'ok',
      scope: {
        worktreeId,
        organizationId,
        memberRootKiloSessionIds: [memberRootId],
      },
    });
  });

  it.each([
    [
      'a missing worktree id',
      { expectedOrganization: organizationId, memberRootKiloSessionIds: memberRootId },
    ],
    ['a missing organization', { worktreeId, memberRootKiloSessionIds: memberRootId }],
    ['missing member roots', { worktreeId, expectedOrganization: organizationId }],
    [
      'a capitalized personal sentinel',
      { worktreeId, expectedOrganization: 'Personal', memberRootKiloSessionIds: memberRootId },
    ],
    [
      'an empty organization',
      { worktreeId, expectedOrganization: '', memberRootKiloSessionIds: memberRootId },
    ],
    [
      'a non-uuid organization',
      { worktreeId, expectedOrganization: 'org-a', memberRootKiloSessionIds: memberRootId },
    ],
    [
      'an empty member-root entry',
      { worktreeId, expectedOrganization: organizationId, memberRootKiloSessionIds: 'a,,b' },
    ],
    [
      'an empty member-root list',
      { worktreeId, expectedOrganization: organizationId, memberRootKiloSessionIds: '' },
    ],
  ])('rejects %s', (_label, input) => {
    expect(parseCloudAgentSessionScopeV2Headers(input)).toEqual({ kind: 'invalid' });
  });

  it('rejects a header block over 4096 bytes even when it de-duplicates to one member root', () => {
    const repeated = Array.from({ length: 140 }, () => memberRootId).join(',');
    expect(repeated.length).toBeGreaterThan(4096);
    expect(
      parseCloudAgentSessionScopeV2Headers({
        worktreeId,
        expectedOrganization: organizationId,
        memberRootKiloSessionIds: repeated,
      })
    ).toEqual({ kind: 'invalid' });
  });

  it('rejects more distinct member roots than the contract allows through the schema cap', () => {
    const roots = Array.from({ length: 33 }, (_, index) => {
      const suffix = index.toString(36).padStart(26, '0');
      return index === 0 ? memberRootId : `ses_${suffix}`;
    });
    expect(new Set(roots).size).toBe(33);
    expect(
      parseCloudAgentSessionScopeV2Headers({
        worktreeId,
        expectedOrganization: organizationId,
        memberRootKiloSessionIds: roots.join(','),
      })
    ).toEqual({ kind: 'invalid' });
  });

  it('accepts exactly the maximum distinct member roots', () => {
    const roots = Array.from({ length: 32 }, (_, index) => {
      const suffix = index.toString(36).padStart(26, '0');
      return index === 0 ? memberRootId : `ses_${suffix}`;
    });
    expect(new Set(roots).size).toBe(32);
    const parsed = parseCloudAgentSessionScopeV2Headers({
      worktreeId,
      expectedOrganization: organizationId,
      memberRootKiloSessionIds: roots.join(','),
    });
    expect(parsed.kind).toBe('ok');
    if (parsed.kind === 'ok') {
      expect(parsed.scope.memberRootKiloSessionIds).toEqual(roots);
    }
  });
});
