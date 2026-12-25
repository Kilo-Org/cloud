import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { assertSessionWorktree } from './worktree-review-access';

const KILO_SESSION_ID = 'ses_12345678901234567890123456';
const CLOUD_AGENT_SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';

function compileCondition(condition: SQL | undefined) {
  if (!condition) throw new Error('Expected a SQL condition');
  return new PgDialect().sqlToQuery(condition);
}

function fakeDb(pages: unknown[][]) {
  const wheres: { table: unknown; condition: SQL }[] = [];
  let page = 0;
  const limit = jest.fn(async () => pages[page++] ?? []);
  const builder = {
    from: (table: unknown) => {
      const next = {
        where: (condition: SQL) => {
          wheres.push({ table, condition });
          return { limit };
        },
      };
      return next;
    },
  };
  return { db: { select: () => builder } as unknown as typeof db, limit, wheres };
}

const manifest = [
  {
    sessionId: KILO_SESSION_ID,
    cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
    createdAt: '2026-08-26T00:00:00.000Z',
  },
];

const input = {
  kiloSessionId: KILO_SESSION_ID,
  cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
  expectedWorktreeId: WORKTREE_ID,
};

describe('assertSessionWorktree', () => {
  it('accepts a manifest member from a live workspace in an active organization', async () => {
    const fake = fakeDb([[{ sessionManifest: manifest }]]);

    await expect(assertSessionWorktree(fake.db, input)).resolves.toBeUndefined();
    expect(fake.limit).toHaveBeenCalledTimes(1);
    const { sql } = compileCondition(fake.wheres[0]?.condition);
    expect(sql).toContain('"cloud_agent_worktrees"."worktree_id" =');
    expect(sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is null');
    expect(sql).toContain('"cloud_agent_worktrees"."deletion_completed_at" is null');
    expect(sql).toContain('"active_member_membership"."organization_id"');
  });

  it('rejects a non-member when neither the manifest nor legacy rows carry the chat', async () => {
    const fake = fakeDb([[{ sessionManifest: manifest }], []]);

    await expect(
      assertSessionWorktree(fake.db, {
        ...input,
        cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fake.limit).toHaveBeenCalledTimes(2);
  });

  it('accepts a pre-manifest legacy member of a partially backfilled workspace', async () => {
    const legacyInput = {
      kiloSessionId: 'ses_22222222222222222222222222',
      cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
      expectedWorktreeId: WORKTREE_ID,
    };
    const fake = fakeDb([
      [{ sessionManifest: manifest }],
      [{ sessionId: legacyInput.kiloSessionId }],
    ]);

    await expect(assertSessionWorktree(fake.db, legacyInput)).resolves.toBeUndefined();
    expect(fake.limit).toHaveBeenCalledTimes(2);
    const { sql } = compileCondition(fake.wheres[1]?.condition);
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" =');
    expect(sql).toContain('"deletion_started_at" is not null');
    expect(sql).toContain('"deletion_completed_at" is not null');
    expect(sql).not.toContain('jsonb_array_length');
    expect(sql).toContain('"active_member_membership"."organization_id"');
  });

  it('keeps an invalid manifest entry from hiding a valid legacy member', async () => {
    const legacyInput = {
      kiloSessionId: 'ses_22222222222222222222222222',
      cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
      expectedWorktreeId: WORKTREE_ID,
    };
    const fake = fakeDb([
      [{ sessionManifest: [{ sessionId: KILO_SESSION_ID }, ...manifest] }],
      [{ sessionId: legacyInput.kiloSessionId }],
    ]);

    await expect(assertSessionWorktree(fake.db, legacyInput)).resolves.toBeUndefined();
    expect(fake.limit).toHaveBeenCalledTimes(2);
  });

  it('rejects when the workspace is missing and no legacy row matches', async () => {
    const fake = fakeDb([[], []]);

    await expect(assertSessionWorktree(fake.db, input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(fake.limit).toHaveBeenCalledTimes(2);
  });
});
