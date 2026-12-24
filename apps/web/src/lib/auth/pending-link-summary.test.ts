jest.mock('@/lib/auth/pending-link', () => ({
  getPendingLinkBySecret: jest.fn(),
  readPendingLinkSecret: jest.fn(),
  summarizePendingLink: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

import { loadPendingLinkClientSummary } from './pending-link-summary';
import {
  getPendingLinkBySecret,
  readPendingLinkSecret,
  summarizePendingLink,
} from '@/lib/auth/pending-link';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

const mockReadSecret = jest.mocked(readPendingLinkSecret);
const mockGetPending = jest.mocked(getPendingLinkBySecret);
const mockSummarize = jest.mocked(summarizePendingLink);
const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);

const expiresAt = '2026-12-24T12:15:00.000Z';

const row = {
  provider: 'github',
  email: 'claimed@example.com',
  display_name: 'Claimed Name',
  email_code_allowed: true,
  expires_at: expiresAt,
  kind: 'existing_account',
  callback_path: '/protected/redirect',
  kilo_user_id: 'user-1',
  consumed_at: null,
} as never;

const internalSummary = {
  provider: 'github',
  email: 'claimed@example.com',
  displayName: 'Claimed Name',
  emailCode: true,
  expiresAt,
  kind: 'existing_account',
  callbackPath: '/protected/redirect',
  kiloUserId: 'user-1',
} as const;

function mockSummaryFor() {
  mockSummarize.mockImplementation(async (_row, isProven) =>
    isProven
      ? ({
          ...internalSummary,
          proven: true,
          accountEmail: 'owner@example.com',
          methods: ['google', 'github'],
        } as never)
      : ({ ...internalSummary, proven: false } as never)
  );
}

function expectStagedShape(result: unknown) {
  expect(result).toEqual({
    proven: false,
    provider: 'github',
    email: 'claimed@example.com',
    displayName: 'Claimed Name',
    kind: 'existing_account',
    emailCode: true,
    expiresAt,
  });
  expect(Object.keys(result as object).sort()).toEqual(
    ['displayName', 'email', 'emailCode', 'expiresAt', 'kind', 'proven', 'provider'].sort()
  );
  expect(result).not.toHaveProperty('kiloUserId');
  expect(result).not.toHaveProperty('callbackPath');
  expect(result).not.toHaveProperty('accountEmail');
  expect(result).not.toHaveProperty('methods');
}

describe('loadPendingLinkClientSummary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadSecret.mockResolvedValue('secret-1');
    mockGetPending.mockResolvedValue(row);
    mockSummaryFor();
  });

  it('returns the exact staged shape when no session owns the pending link', async () => {
    mockSession.mockResolvedValue({ user: null } as never);

    const result = await loadPendingLinkClientSummary();

    expectStagedShape(result);
    expect(mockSummarize).toHaveBeenCalledWith(row, false);
  });

  it('returns the exact staged shape for a different user session', async () => {
    mockSession.mockResolvedValue({ user: { id: 'user-2' } } as never);

    const result = await loadPendingLinkClientSummary();

    expectStagedShape(result);
    expect(mockSummarize).toHaveBeenCalledWith(row, false);
  });

  it('returns the exact staged shape when the session check is unavailable even for the target user', async () => {
    mockSession.mockResolvedValue({
      user: { id: 'user-1' },
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const result = await loadPendingLinkClientSummary();

    expectStagedShape(result);
    expect(mockSummarize).toHaveBeenCalledWith(row, false);
  });

  it('returns the exact proven shape and strips internal fields for the target user session', async () => {
    mockSession.mockResolvedValue({ user: { id: 'user-1' } } as never);

    const result = await loadPendingLinkClientSummary();

    expect(result).toEqual({
      proven: true,
      provider: 'github',
      email: 'claimed@example.com',
      displayName: 'Claimed Name',
      kind: 'existing_account',
      emailCode: true,
      expiresAt,
      accountEmail: 'owner@example.com',
      methods: ['google', 'github'],
    });
    expect(Object.keys(result as object).sort()).toEqual(
      [
        'accountEmail',
        'displayName',
        'email',
        'emailCode',
        'expiresAt',
        'kind',
        'methods',
        'proven',
        'provider',
      ].sort()
    );
    expect(result).not.toHaveProperty('kiloUserId');
    expect(result).not.toHaveProperty('callbackPath');
    expect(mockSummarize).toHaveBeenCalledWith(row, true);
  });

  it('returns null without checking the session when no pending-link cookie exists', async () => {
    mockReadSecret.mockResolvedValue(null);

    await expect(loadPendingLinkClientSummary()).resolves.toBeNull();
    expect(mockGetPending).not.toHaveBeenCalled();
    expect(mockSession).not.toHaveBeenCalled();
    expect(mockSummarize).not.toHaveBeenCalled();
  });

  it('returns null without checking the session when no live pending-link row exists', async () => {
    mockGetPending.mockResolvedValue(null);

    await expect(loadPendingLinkClientSummary()).resolves.toBeNull();
    expect(mockGetPending).toHaveBeenCalledWith('secret-1');
    expect(mockSession).not.toHaveBeenCalled();
    expect(mockSummarize).not.toHaveBeenCalled();
  });
});
