import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import {
  verifyOrgOwnsPreviewWorktree,
  verifyUserOwnsPreviewWorktree,
} from './preview-worktree-access';

const USER_ID = 'oauth/github|preview-worktree-owner';
const ORGANIZATION_ID = '3c384401-b75d-4375-a1ba-e319a02e18b7';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';

function compileCondition(condition: SQL | undefined) {
  if (!condition) throw new Error('Expected a SQL condition');
  return new PgDialect().sqlToQuery(condition);
}

/**
 * A db whose every `select().from().where().limit()` read answers the next configured page. The
 * access check reads the workspace first and the legacy root row only when the workspace row or a
 * manifest member is absent.
 */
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
    sessionId: 'ses_12345678901234567890123456',
    cloudAgentSessionId: `workspace_${'11111111-1111-4111-8111-111111111111'}`,
    createdAt: '2026-08-26T00:00:00.000Z',
  },
];

describe('personal preview worktree access', () => {
  it('allows a workspace whose manifest still names a chat', async () => {
    const fake = fakeDb([
      [{ sessionManifest: manifest, deletionStartedAt: null, deletionCompletedAt: null }],
    ]);

    await expect(verifyUserOwnsPreviewWorktree(fake.db, USER_ID, WORKTREE_ID)).resolves.toBe(true);
    expect(fake.limit).toHaveBeenCalledWith(1);

    const { sql, params } = compileCondition(fake.wheres[0]);
    expect(sql).toContain('"cloud_agent_worktrees"."worktree_id" =');
    expect(sql).toContain('"cloud_agent_worktrees"."kilo_user_id" =');
    expect(sql).toContain('"cloud_agent_worktrees"."organization_id" is null');
    expect(params).toContain(USER_ID);
  });

  it('denies a workspace that is being deleted instead of falling back to its legacy rows', async () => {
    const fake = fakeDb([
      [
        {
          sessionManifest: manifest,
          deletionStartedAt: '2026-08-26T00:00:00.000Z',
          deletionCompletedAt: null,
        },
      ],
    ]);

    await expect(verifyUserOwnsPreviewWorktree(fake.db, USER_ID, WORKTREE_ID)).resolves.toBe(false);
    // The registry row decides: no legacy proof runs for a workspace the registry denies.
    expect(fake.limit).toHaveBeenCalledTimes(1);
  });

  it('denies a workspace whose manifest has no chat left', async () => {
    const fake = fakeDb([
      [{ sessionManifest: [], deletionStartedAt: null, deletionCompletedAt: null }],
      [],
    ]);

    await expect(verifyUserOwnsPreviewWorktree(fake.db, USER_ID, WORKTREE_ID)).resolves.toBe(false);
    expect(fake.limit).toHaveBeenCalledTimes(2);
  });

  it('keeps a legacy root visible when the manifest has one malformed entry', async () => {
    const fake = fakeDb([
      [
        {
          sessionManifest: [{ sessionId: 'ses_12345678901234567890123456' }],
          deletionStartedAt: null,
          deletionCompletedAt: null,
        },
      ],
      [{ worktreeId: WORKTREE_ID }],
    ]);

    await expect(verifyUserOwnsPreviewWorktree(fake.db, USER_ID, WORKTREE_ID)).resolves.toBe(true);
    expect(fake.limit).toHaveBeenCalledTimes(2);
  });

  it('falls back to the legacy root row when the workspace row predates the registry', async () => {
    const fake = fakeDb([[], [{ worktreeId: WORKTREE_ID }]]);

    await expect(verifyUserOwnsPreviewWorktree(fake.db, USER_ID, WORKTREE_ID)).resolves.toBe(true);

    const { sql } = compileCondition(fake.wheres[1]);
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" =');
    expect(sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" is not null');
  });

  it('denies a workspace with no row and no legacy root', async () => {
    const fake = fakeDb([[], []]);

    await expect(verifyUserOwnsPreviewWorktree(fake.db, USER_ID, WORKTREE_ID)).resolves.toBe(false);
  });
});

describe('organization preview worktree access', () => {
  it('requires the exact organization and a live membership condition', async () => {
    const fake = fakeDb([
      [{ sessionManifest: manifest, deletionStartedAt: null, deletionCompletedAt: null }],
    ]);

    await expect(
      verifyOrgOwnsPreviewWorktree(fake.db, ORGANIZATION_ID, USER_ID, WORKTREE_ID)
    ).resolves.toBe(true);

    const { sql, params } = compileCondition(fake.wheres[0]);
    expect(params).toContain(ORGANIZATION_ID);
    expect(params).toContain(USER_ID);
    expect(sql).toContain('"cloud_agent_worktrees"."organization_id" =');
    expect(sql).toContain('"active_member_membership"."organization_id"');
  });

  it('requires the organization on the legacy root row too', async () => {
    const fake = fakeDb([[], [{ worktreeId: WORKTREE_ID }]]);

    await expect(
      verifyOrgOwnsPreviewWorktree(fake.db, ORGANIZATION_ID, USER_ID, WORKTREE_ID)
    ).resolves.toBe(true);

    const { sql } = compileCondition(fake.wheres[1]);
    expect(sql).toContain('"cli_sessions_v2"."organization_id" =');
    expect(sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(sql).toContain('"active_member_membership"."organization_id"');
    expect(sql).toContain('"deletion_started_at" is not null');
    expect(sql).toContain('"deletion_completed_at" is not null');
    expect(sql).not.toContain('jsonb_array_length');
  });
});
