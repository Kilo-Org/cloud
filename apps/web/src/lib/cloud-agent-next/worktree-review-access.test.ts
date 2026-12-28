import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { assertSessionWorktree } from './worktree-review-access';

const SESSION_ID = 'ses_12345678901234567890123456';
const CLOUD_SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000001';
const WORKTREE_ID = 'worktree_00000000-0000-4000-8000-000000000002';

function compileCondition(condition: SQL | undefined) {
  if (!condition) throw new Error('Expected a SQL condition');
  return new PgDialect().sqlToQuery(condition);
}

function fakeDb(pages: unknown[][]) {
  const wheres: SQL[] = [];
  let page = 0;
  const limit = jest.fn(async (_limit?: number) => pages[page++] ?? []);
  const builder = {
    from: () => builder,
    where: (condition: SQL) => {
      wheres.push(condition);
      return builder;
    },
    limit,
  };
  const fake = { select: () => builder } as unknown as typeof db;
  return { db: fake, limit, wheres };
}

const manifest = [
  {
    sessionId: SESSION_ID,
    cloudAgentSessionId: CLOUD_SESSION_ID,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const input = {
  kiloSessionId: SESSION_ID,
  cloudAgentSessionId: CLOUD_SESSION_ID,
  expectedWorktreeId: WORKTREE_ID,
};

describe('assertSessionWorktree', () => {
  it('accepts a manifest member without consulting legacy rows', async () => {
    const fake = fakeDb([
      [
        {
          sessionManifest: manifest,
          deletionStartedAt: null,
          deletionCompletedAt: null,
        },
      ],
    ]);

    await expect(assertSessionWorktree(fake.db, input)).resolves.toBeUndefined();
    expect(fake.limit).toHaveBeenCalledTimes(1);
  });

  it('denies a deleting workspace without falling back to legacy rows', async () => {
    const fake = fakeDb([
      [
        {
          sessionManifest: manifest,
          deletionStartedAt: '2026-01-02T00:00:00.000Z',
          deletionCompletedAt: null,
        },
      ],
      [{ sessionId: SESSION_ID }],
    ]);

    await expect(assertSessionWorktree(fake.db, input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(fake.limit).toHaveBeenCalledTimes(1);
  });

  it('falls back to a live legacy member for a pre-registry workspace', async () => {
    const fake = fakeDb([[], [{ sessionId: SESSION_ID }]]);

    await expect(assertSessionWorktree(fake.db, input)).resolves.toBeUndefined();
    expect(fake.limit).toHaveBeenCalledTimes(2);

    const { sql } = compileCondition(fake.wheres[1]);
    expect(sql).toContain('"cli_sessions_v2"."session_id" =');
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" =');
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" =');
    expect(sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is not null');
  });

  it('denies a workspace with neither a manifest member nor a live legacy member', async () => {
    const fake = fakeDb([
      [
        {
          sessionManifest: [],
          deletionStartedAt: null,
          deletionCompletedAt: null,
        },
      ],
      [],
    ]);

    await expect(assertSessionWorktree(fake.db, input)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });
});
