jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const readDb = { marker: 'read' };
  const db = { marker: 'primary' };
  return { db, readDb };
});

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipRows: jest.fn(),
}));

import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { openAiChatGptConnectorGone } from './connector';
import {
  invalidateOpenAiChatGptConnectorCache,
  resetOpenAiChatGptConnectorCacheForTest,
} from './connector-cache';

const findUserMock = findUserById as jest.Mock;
const membershipsMock = loadEffectiveMembershipRows as jest.Mock;
const STORED = { createdBy: 'user-1' };
const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';

function account(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    google_user_email: 'user@example.com',
    blocked_reason: null,
    blocked_at: null,
    ...overrides,
  };
}

describe('openAiChatGptConnectorGone', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetOpenAiChatGptConnectorCacheForTest();
    findUserMock.mockResolvedValue(account());
    membershipsMock.mockResolvedValue([{ role: 'owner', organizationId: ORG_A }]);
  });

  it('caches a present connector across repeated replica checks', async () => {
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);

    expect(findUserMock).toHaveBeenCalledTimes(1);
    expect(findUserMock).toHaveBeenCalledWith('user-1', readDb);
    expect(membershipsMock).not.toHaveBeenCalled();
  });

  it('caches a gone connector until it is explicitly invalidated', async () => {
    findUserMock.mockResolvedValue(undefined);
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);

    findUserMock.mockResolvedValue(account());
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);
    expect(findUserMock).toHaveBeenCalledTimes(1);

    invalidateOpenAiChatGptConnectorCache('user-1');
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);
    expect(findUserMock).toHaveBeenCalledTimes(2);
  });

  it('bypasses the cache when the caller reads the primary database', async () => {
    await expect(openAiChatGptConnectorGone(STORED, db)).resolves.toBe(false);

    findUserMock.mockResolvedValue(undefined);
    await expect(openAiChatGptConnectorGone(STORED, db)).resolves.toBe(true);
    expect(findUserMock).toHaveBeenCalledTimes(2);
    expect(findUserMock).toHaveBeenLastCalledWith('user-1', db);
  });

  it('never queries the account row for a blank connector id', async () => {
    await expect(openAiChatGptConnectorGone({ createdBy: '   ' })).resolves.toBe(false);
    expect(findUserMock).not.toHaveBeenCalled();
    expect(membershipsMock).not.toHaveBeenCalled();
  });

  it('treats a missing account as gone', async () => {
    findUserMock.mockResolvedValue(undefined);

    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);
  });

  it('treats a blocked account as gone for every block reason and blocked_at', async () => {
    findUserMock.mockResolvedValue(account({ blocked_reason: 'abuse' }));
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);

    invalidateOpenAiChatGptConnectorCache('user-1');
    findUserMock.mockResolvedValue(
      account({ blocked_reason: null, blocked_at: '2026-09-16T12:00:00.000Z' })
    );
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);
  });

  it('treats an account without a trimmed email as gone', async () => {
    findUserMock.mockResolvedValue(account({ google_user_email: '   ' }));

    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);
  });

  it.each(['owner', 'admin'] as const)(
    'keeps serving for an effective organization %s',
    async role => {
      membershipsMock.mockResolvedValue([{ role, organizationId: ORG_A }]);

      await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_A)).resolves.toBe(false);
      expect(membershipsMock).toHaveBeenCalledWith('user-1', ORG_A, readDb);
    }
  );

  it('treats an inherited parent owner role as an effective management role', async () => {
    membershipsMock.mockResolvedValue([
      { role: 'member', organizationId: ORG_A },
      { role: 'owner', organizationId: ORG_A },
    ]);

    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_A)).resolves.toBe(false);
  });

  it.each([[['member']], [['billing_manager']], [[]]] as const)(
    'treats an owner who lost management authority (%s) as gone',
    async roles => {
      membershipsMock.mockResolvedValue(roles.map(role => ({ role, organizationId: ORG_A })));

      await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_A)).resolves.toBe(true);
    }
  );

  it('isolates cache entries per organization and invalidates all entries for the connector', async () => {
    membershipsMock.mockImplementation(async (_userId: string, organizationId: string) =>
      organizationId === ORG_A ? [{ role: 'owner', organizationId: ORG_A }] : []
    );

    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_A)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_B)).resolves.toBe(true);
    expect(membershipsMock).toHaveBeenCalledTimes(2);

    membershipsMock.mockResolvedValue([{ role: 'admin', organizationId: ORG_A }]);
    invalidateOpenAiChatGptConnectorCache('user-1');
    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_A)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_B)).resolves.toBe(false);
    expect(membershipsMock).toHaveBeenCalledTimes(4);
  });

  it('does not let an active role in one organization mask removal in another', async () => {
    membershipsMock.mockImplementation(async (_userId: string, organizationId: string) =>
      organizationId === ORG_A ? [{ role: 'owner', organizationId: ORG_A }] : []
    );

    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_A)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, readDb, ORG_B)).resolves.toBe(true);
  });
});
