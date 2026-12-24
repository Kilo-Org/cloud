jest.mock('@/lib/auth/pending-link', () => ({
  readPendingLinkSecret: jest.fn(),
  getPendingLinkBySecret: jest.fn(),
  summarizePendingLink: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

import {
  getPendingLinkBySecret,
  readPendingLinkSecret,
  summarizePendingLink,
} from '@/lib/auth/pending-link';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { loadPendingLinkClientSummary } from './pending-link-summary';

const mockReadSecret = jest.mocked(readPendingLinkSecret);
const mockGetPending = jest.mocked(getPendingLinkBySecret);
const mockSummarize = jest.mocked(summarizePendingLink);
const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);

const row = {
  provider: 'github',
  email: 'claimed@example.com',
  display_name: 'Claimed Name',
  email_code_allowed: true,
  expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  kind: 'existing_account',
  callback_path: '/somewhere/internal',
  kilo_user_id: 'user-1',
  consumed_at: null,
} as never;

const summaryBase = {
  provider: 'github',
  email: 'claimed@example.com',
  displayName: 'Claimed Name',
  kind: 'existing_account',
  emailCode: true,
  expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  callbackPath: '/somewhere/internal',
  kiloUserId: 'user-1',
} as const;

const stagedSummary = {
  proven: false as const,
  provider: 'github',
  email: 'claimed@example.com',
  displayName: 'Claimed Name',
  kind: 'existing_account',
  emailCode: true,
  expiresAt: summaryBase.expiresAt,
};

const provenSummary = {
  ...stagedSummary,
  proven: true as const,
  accountEmail: 'owner@example.com',
  methods: ['google'],
};

describe('loadPendingLinkClientSummary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadSecret.mockResolvedValue('secret-1');
    mockGetPending.mockResolvedValue(row);
    mockSession.mockResolvedValue({ user: null } as never);
    mockSummarize.mockImplementation(async (_row, proven) =>
      proven
        ? {
            ...summaryBase,
            proven: true,
            accountEmail: 'owner@example.com',
            methods: ['google'],
          }
        : { ...summaryBase, proven: false }
    );
  });

  it('returns null without checking the session when no pending-link cookie secret exists', async () => {
    mockReadSecret.mockResolvedValue(null);

    await expect(loadPendingLinkClientSummary()).resolves.toBeNull();
    expect(mockGetPending).not.toHaveBeenCalled();
    expect(mockSession).not.toHaveBeenCalled();
  });

  it('returns null without checking the session when no live pending-link row exists', async () => {
    mockGetPending.mockResolvedValue(null);

    await expect(loadPendingLinkClientSummary()).resolves.toBeNull();
    expect(mockSession).not.toHaveBeenCalled();
  });

  it('returns the exact staged shape without account identifiers or redirect path when there is no session', async () => {
    const result = await loadPendingLinkClientSummary();

    expect(result).toEqual(stagedSummary);
    expect(Object.keys(result ?? {}).sort()).toEqual(Object.keys(stagedSummary).sort());
    expect(result).not.toHaveProperty('kiloUserId');
    expect(result).not.toHaveProperty('callbackPath');
    expect(result).not.toHaveProperty('accountEmail');
    expect(result).not.toHaveProperty('methods');
  });

  it('returns the exact staged shape for a different user session', async () => {
    mockSession.mockResolvedValue({ user: { id: 'user-2' } } as never);

    const result = await loadPendingLinkClientSummary();

    expect(result).toEqual(stagedSummary);
    expect(result).not.toHaveProperty('kiloUserId');
    expect(result).not.toHaveProperty('callbackPath');
    expect(result).not.toHaveProperty('accountEmail');
    expect(result).not.toHaveProperty('methods');
  });

  it('returns the exact staged shape when the session check is unavailable even with a matching user id', async () => {
    mockSession.mockResolvedValue({
      user: { id: 'user-1' },
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const result = await loadPendingLinkClientSummary();

    expect(result).toEqual(stagedSummary);
    expect(result).not.toHaveProperty('kiloUserId');
    expect(result).not.toHaveProperty('callbackPath');
    expect(result).not.toHaveProperty('accountEmail');
    expect(result).not.toHaveProperty('methods');
  });

  it('returns the exact proven shape without internal account identifiers or redirect path', async () => {
    mockSession.mockResolvedValue({
      user: { id: 'user-1' },
      sessionCheckUnavailable: undefined,
    } as never);

    const result = await loadPendingLinkClientSummary();

    expect(result).toEqual(provenSummary);
    expect(Object.keys(result ?? {}).sort()).toEqual(Object.keys(provenSummary).sort());
    expect(result).not.toHaveProperty('kiloUserId');
    expect(result).not.toHaveProperty('callbackPath');
  });
});
