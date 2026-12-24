import { describe, expect, it, vi } from 'vitest';
import { findCreatorExecutionAuthorization, type WorkerDb } from './queries.js';

type AuthorizationRow = {
  userId: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  api_token_pepper: string | null;
  membershipId: string | null;
};

function fakeDb(rows: AuthorizationRow[]) {
  const chain = {
    select: vi.fn(() => chain),
    from: vi.fn(() => chain),
    leftJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    limit: vi.fn(async () => rows),
  };
  return { db: chain as unknown as WorkerDb, chain };
}

describe('findCreatorExecutionAuthorization', () => {
  it('resolves organization, user, and direct membership in a single query', async () => {
    const { db, chain } = fakeDb([
      {
        userId: 'user-1',
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: 'pepper-1',
        membershipId: 'membership-1',
      },
    ]);

    const result = await findCreatorExecutionAuthorization(db, 'org-1', 'user-1');

    expect(result).toEqual({
      user: {
        id: 'user-1',
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: 'pepper-1',
      },
      isDirectMember: true,
    });
    expect(chain.select).toHaveBeenCalledTimes(1);
    expect(chain.leftJoin).toHaveBeenCalledTimes(2);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.limit).toHaveBeenCalledTimes(1);
  });

  it('returns null when the active organization is absent', async () => {
    const { db } = fakeDb([]);

    await expect(findCreatorExecutionAuthorization(db, 'org-1', 'user-1')).resolves.toBeNull();
  });

  it('reports a missing user and non-membership from the organization row', async () => {
    const { db } = fakeDb([
      {
        userId: null,
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: null,
        membershipId: null,
      },
    ]);

    await expect(findCreatorExecutionAuthorization(db, 'org-1', 'user-1')).resolves.toEqual({
      user: null,
      isDirectMember: false,
    });
  });
});
