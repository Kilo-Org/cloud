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
const ORG_ID = 'org-1';
const OTHER_ORG_ID = 'org-2';

const activeUser = {
  id: 'user-1',
  google_user_email: 'user@example.com',
  blocked_at: null,
  blocked_reason: null,
};

describe('openAiChatGptConnectorGone', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetOpenAiChatGptConnectorCacheForTest();
    findUserMock.mockResolvedValue(activeUser);
    membershipsMock.mockImplementation(async (_userId: string, organizationId: string) =>
      organizationId === ORG_ID ? [{ role: 'owner', organizationId }] : []
    );
  });

  it('caches an active owner connector per organization across repeated replica checks', async () => {
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);

    expect(findUserMock).toHaveBeenCalledTimes(1);
    expect(findUserMock).toHaveBeenCalledWith('user-1', readDb);
    expect(membershipsMock).toHaveBeenCalledTimes(1);
    expect(membershipsMock).toHaveBeenCalledWith('user-1', ORG_ID, readDb);
  });

  it('scopes cached results to the organization while invalidating every organization for a connector', async () => {
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(true);

    expect(findUserMock).toHaveBeenCalledTimes(2);
    expect(membershipsMock).toHaveBeenCalledTimes(2);

    membershipsMock.mockResolvedValue([{ role: 'owner', organizationId: OTHER_ORG_ID }]);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(true);
    expect(membershipsMock).toHaveBeenCalledTimes(2);

    invalidateOpenAiChatGptConnectorCache('user-1');
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(false);
    expect(membershipsMock).toHaveBeenCalledTimes(4);
  });

  it('treats a connector with no organization management role as gone', async () => {
    membershipsMock.mockResolvedValue([{ role: 'member', organizationId: ORG_ID }]);

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(true);
  });

  it('treats a connector removed from the organization as gone', async () => {
    membershipsMock.mockResolvedValue([]);

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(true);
  });

  it('treats a blocked connector as gone even while it still manages the organization', async () => {
    findUserMock.mockResolvedValue({
      ...activeUser,
      blocked_at: '2026-09-16T00:00:00.000Z',
    });

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(true);

    findUserMock.mockResolvedValue({ ...activeUser, blocked_reason: 'abuse' });
    resetOpenAiChatGptConnectorCacheForTest();
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(true);
  });

  it('bypasses the cache when the caller reads the primary database', async () => {
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID, db)).resolves.toBe(false);

    membershipsMock.mockResolvedValue([]);
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID, db)).resolves.toBe(true);
    expect(findUserMock).toHaveBeenCalledTimes(2);
  });

  it('never queries account or membership rows for a blank connector id', async () => {
    await expect(openAiChatGptConnectorGone({ createdBy: '   ' }, ORG_ID)).resolves.toBe(false);
    expect(findUserMock).not.toHaveBeenCalled();
    expect(membershipsMock).not.toHaveBeenCalled();
  });
});
