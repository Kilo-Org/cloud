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

  it('returns null for a missing row without leaking account identifiers', async () => {
    mockGetPending.mockResolvedValue(null);

    await expect(loadPendingLinkClientSummary()).resolves.toBeNull();
    expect(mockSession).toHaveBeenCalledTimes(1);
    expect(mockSummarize).not.toHaveBeenCalled();
  });

  it('returns null for a missing row even when the overlapped session read rejects', async () => {
    mockGetPending.mockResolvedValue(null);
    mockSession.mockRejectedValue(new Error('session backend unavailable'));

    await expect(loadPendingLinkClientSummary()).resolves.toBeNull();
    expect(mockGetPending).toHaveBeenCalledWith('secret-1');
    expect(mockSession).toHaveBeenCalledTimes(1);
    expect(mockSummarize).not.toHaveBeenCalled();
  });

  it('propagates a session-read rejection when the pending-link row exists', async () => {
    const sessionError = new Error('session backend unavailable');
    mockGetPending.mockResolvedValue(row);
    mockSession.mockRejectedValue(sessionError);

    await expect(loadPendingLinkClientSummary()).rejects.toBe(sessionError);
    expect(mockSummarize).not.toHaveBeenCalled();
  });

  it('propagates a pending-link lookup rejection without an unhandled session rejection', async () => {
    const lookupError = new Error('pending-link lookup unavailable');
    mockGetPending.mockRejectedValue(lookupError);
    mockSession.mockRejectedValue(new Error('session backend unavailable'));

    await expect(loadPendingLinkClientSummary()).rejects.toBe(lookupError);
    expect(mockSummarize).not.toHaveBeenCalled();
  });

  it('overlaps the pending-link and session reads before either resolves', async () => {
    let resolveRow!: (value: unknown) => void;
    let resolveSession!: (value: unknown) => void;
    mockGetPending.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRow = resolve;
        }) as never
    );
    mockSession.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSession = resolve;
        }) as never
    );

    const pending = loadPendingLinkClientSummary();
    for (
      let attempt = 0;
      attempt < 50 &&
      (mockGetPending.mock.calls.length === 0 || mockSession.mock.calls.length === 0);
      attempt++
    ) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    expect(mockGetPending).toHaveBeenCalledWith('secret-1');
    expect(mockSession).toHaveBeenCalledTimes(1);

    resolveRow(row);
    resolveSession({ user: { id: 'user-1', google_user_email: 'owner@example.com' } });
    await expect(pending).resolves.toEqual(provenSummary);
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
    expect(mockSummarize).toHaveBeenCalledWith(row, true, { id: 'user-1' });
  });

  it('passes the verified session account email to summarizePendingLink', async () => {
    const sessionUser = { id: 'user-1', google_user_email: 'owner@example.com' };
    mockSession.mockResolvedValue({
      user: sessionUser,
      sessionCheckUnavailable: undefined,
    } as never);

    await loadPendingLinkClientSummary();

    expect(mockSummarize).toHaveBeenCalledWith(row, true, sessionUser);
  });
});
