/**
 * @jest-environment node
 */
import type { User } from '@kilocode/db/schema';
import {
  capturedUpdates,
  returningQueue,
  selectQueue,
  setMockExistingUser,
  txSelectQueue,
} from './link-account-db-mock';

let scheduledWork: (() => Promise<void>)[] = [];

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: jest.fn(async (work: () => Promise<void>) => {
    scheduledWork.push(work);
  }),
}));

const mockCheckDiscordGuildMembership = jest.fn(async (..._args: unknown[]) => true);
jest.mock('@/lib/integrations/discord-guild-membership', () => ({
  checkDiscordGuildMembership: (...args: unknown[]) => mockCheckDiscordGuildMembership(...args),
}));

import { runAfterResponse } from '@/lib/after-response';
import { linkAccountToExistingUser } from './index';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    google_user_email: 'ada@acme.test',
    google_user_name: 'Ada Lovelace',
    google_user_image_url: '',
    hosted_domain: null,
    display_name_edited_at: null,
    avatar_edited_at: null,
    ...overrides,
  } as User;
}

describe('linkAccountToExistingUser Discord guild verification', () => {
  beforeEach(() => {
    capturedUpdates.length = 0;
    selectQueue.length = 0;
    txSelectQueue.length = 0;
    returningQueue.length = 0;
    scheduledWork = [];
    mockCheckDiscordGuildMembership.mockClear();
    jest.clearAllMocks();
  });

  afterEach(() => {
    expect(selectQueue).toEqual([]);
    expect(txSelectQueue).toEqual([]);
  });

  it('defers Discord guild membership verification until after the response', async () => {
    const mockExistingUser = setMockExistingUser(makeUser());
    // 1. getUserAuthProviders before link
    // 2. getUserAuthProviders inside linkAuthProviderToUser
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'discord',
      provider_account_id: 'discord-user-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada',
      google_user_image_url: '',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(mockCheckDiscordGuildMembership).not.toHaveBeenCalled();

    await scheduledWork[0]?.();

    expect(mockCheckDiscordGuildMembership).toHaveBeenCalledWith('discord-user-1');
    expect(capturedUpdates).toHaveLength(1);
    expect(capturedUpdates[0].values).toEqual({
      discord_server_membership_verified_at: expect.any(String),
    });
  });
});
