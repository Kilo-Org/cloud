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

const findUser = jest.mocked(findUserById);
const loadMemberships = jest.mocked(loadEffectiveMembershipRows);
const STORED = { createdBy: 'user-1' };
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000002';
const LIVE_USER = {
  id: 'user-1',
  google_user_email: 'connector@example.test',
  blocked_at: null,
  blocked_reason: null,
};

describe('openAiChatGptConnectorGone', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetOpenAiChatGptConnectorCacheForTest();
    findUser.mockResolvedValue(LIVE_USER as never);
    loadMemberships.mockImplementation(async (_userId, organizationId) => [
      { role: 'owner', organizationId },
    ]);
  });

  it('caches a present connector across repeated replica checks', async () => {
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);

    expect(findUser).toHaveBeenCalledTimes(1);
    expect(findUser).toHaveBeenCalledWith('user-1', readDb);
    expect(loadMemberships).not.toHaveBeenCalled();
  });

  it('caches a gone connector until it is explicitly invalidated', async () => {
    findUser.mockResolvedValue(undefined);
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);

    findUser.mockResolvedValue(LIVE_USER as never);
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(true);
    expect(findUser).toHaveBeenCalledTimes(1);

    invalidateOpenAiChatGptConnectorCache('user-1');
    await expect(openAiChatGptConnectorGone(STORED)).resolves.toBe(false);
    expect(findUser).toHaveBeenCalledTimes(2);
  });

  it('bypasses the cache when the caller reads the primary database', async () => {
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID, db)).resolves.toBe(false);

    findUser.mockResolvedValue({ ...LIVE_USER, blocked_reason: 'abuse' } as never);
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID, db)).resolves.toBe(true);
    expect(findUser).toHaveBeenCalledTimes(2);
  });

  it('never queries the account row for a blank connector id', async () => {
    await expect(openAiChatGptConnectorGone({ createdBy: '   ' })).resolves.toBe(false);
    expect(findUser).not.toHaveBeenCalled();
    expect(loadMemberships).not.toHaveBeenCalled();
  });

  it.each([
    ['a blocked_at timestamp', { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null }],
    ['a blocked_reason', { blocked_at: null, blocked_reason: 'policy' }],
  ])('treats an account with %s as gone', async (_label, block) => {
    findUser.mockResolvedValue({ ...LIVE_USER, ...block } as never);

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(true);
    expect(loadMemberships).not.toHaveBeenCalled();
  });

  it('keeps an organization connector while an effective owner or admin role remains', async () => {
    loadMemberships.mockResolvedValue([{ role: 'admin', organizationId: ORG_ID }] as never);

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    expect(loadMemberships).toHaveBeenCalledWith('user-1', ORG_ID, readDb);
  });

  it.each([
    ['removed from the organization', []],
    ['demoted to member', [{ role: 'member', organizationId: ORG_ID }]],
    ['demoted to billing manager', [{ role: 'billing_manager', organizationId: ORG_ID }]],
  ])('treats the connector as gone when %s', async (_label, rows) => {
    loadMemberships.mockResolvedValue(rows as never);

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(true);
    expect(loadMemberships).toHaveBeenCalledWith('user-1', ORG_ID, readDb);
  });

  it('keys cached checks by organization so one organization cannot answer for another', async () => {
    loadMemberships.mockImplementation(async (_userId, organizationId) =>
      organizationId === ORG_ID
        ? [{ role: 'owner', organizationId }]
        : [{ role: 'member', organizationId }]
    );

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(true);
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(true);

    expect(findUser).toHaveBeenCalledTimes(2);
  });

  it('evicts every organization entry when the connector cache is invalidated', async () => {
    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(false);
    expect(findUser).toHaveBeenCalledTimes(2);

    findUser.mockClear();
    invalidateOpenAiChatGptConnectorCache('user-1');

    await expect(openAiChatGptConnectorGone(STORED, ORG_ID)).resolves.toBe(false);
    await expect(openAiChatGptConnectorGone(STORED, OTHER_ORG_ID)).resolves.toBe(false);
    expect(findUser).toHaveBeenCalledTimes(2);
  });
});
