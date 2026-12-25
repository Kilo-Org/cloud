import { NextResponse } from 'next/server';

// The real summarizePendingLink runs here; only its DB-touching neighbours are
// stubbed, so these tests pin what the route actually sends each caller.
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([]),
        }),
      }),
    })),
  },
}));
jest.mock('@/lib/user', () => ({
  getUserAuthProviders: jest.fn(async () => [{ provider: 'google' }, { provider: 'github' }]),
  linkAccountToExistingUser: jest.fn(),
}));
jest.mock('@/lib/auth/uts-account-import', () => ({
  recordAcceptedUtsAccountImport: jest.fn(),
  settleExpiredUtsAuthHandoffs: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(async () => ({ google_user_email: 'owner@example.com' })),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@/lib/auth/pending-link', () => {
  const actual = jest.requireActual('@/lib/auth/pending-link') as Record<string, unknown>;
  return {
    ...actual,
    getPendingLinkBySecret: jest.fn(),
    readPendingLinkSecret: jest.fn(),
  };
});

import { GET } from './route';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getPendingLinkBySecret,
  getPendingLinkMethods,
  readPendingLinkSecret,
  summarizePendingLink,
} from '@/lib/auth/pending-link';
import { getUserAuthProviders } from '@/lib/user';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

const mockReadSecret = jest.mocked(readPendingLinkSecret);
const mockGetPending = jest.mocked(getPendingLinkBySecret);
const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockDbSelect = jest.mocked(db.select);
const mockProviders = jest.mocked(getUserAuthProviders);
const mockFindUser = jest.mocked(findUserById);

const row = {
  provider: 'github',
  email: 'claimed@example.com',
  display_name: 'Claimed Name',
  email_code_allowed: true,
  expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  kind: 'existing_account',
  callback_path: null,
  kilo_user_id: 'user-1',
  consumed_at: null,
} as never;

function sessionCheckUnavailable() {
  return {
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false, error: 'Session check unavailable' },
      { status: 503 }
    ),
    sessionCheckUnavailable: { retryAfterSeconds: 7 },
  } as never;
}

describe('GET /api/auth/pending-link', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadSecret.mockResolvedValue('secret-1');
    mockGetPending.mockResolvedValue(row);
  });

  it('without a session returns a staged summary with no accountEmail or methods', async () => {
    mockSession.mockResolvedValue({ user: null } as never);

    const response = await GET(new Request('http://localhost:3000/api/auth/pending-link'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      proven: false,
      provider: 'github',
      email: 'claimed@example.com',
      displayName: 'Claimed Name',
      kind: 'existing_account',
      emailCode: true,
    });
    expect(body).not.toHaveProperty('accountEmail');
    expect(body).not.toHaveProperty('methods');
    expect(JSON.stringify(body)).not.toContain('owner@example.com');
  });

  it('with the target user session returns a proven summary with accountEmail and methods', async () => {
    mockSession.mockResolvedValue({ user: { id: 'user-1' } } as never);

    const response = await GET(new Request('http://localhost:3000/api/auth/pending-link'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      proven: true,
      provider: 'github',
      email: 'claimed@example.com',
      accountEmail: 'owner@example.com',
      methods: ['google'],
    });
  });

  it('with a different user session returns a staged summary with no accountEmail or methods', async () => {
    mockSession.mockResolvedValue({ user: { id: 'user-2' } } as never);

    const response = await GET(new Request('http://localhost:3000/api/auth/pending-link'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.proven).toBe(false);
    expect(body).not.toHaveProperty('accountEmail');
    expect(body).not.toHaveProperty('methods');
    expect(JSON.stringify(body)).not.toContain('owner@example.com');
  });

  it('forbids caching every answer, since each depends on the caller cookies', async () => {
    const get = () => GET(new Request('http://localhost:3000/api/auth/pending-link'));

    mockSession.mockResolvedValue({ user: { id: 'user-1' } } as never);
    const proven = await get();
    expect((await proven.json()).proven).toBe(true);
    expect(proven.headers.get('Cache-Control')).toBe('no-store');

    mockSession.mockResolvedValue({ user: null } as never);
    const staged = await get();
    expect((await staged.json()).proven).toBe(false);
    expect(staged.headers.get('Cache-Control')).toBe('no-store');

    mockGetPending.mockResolvedValue(null as never);
    const expired = await get();
    expect(expired.status).toBe(404);
    expect(expired.headers.get('Cache-Control')).toBe('no-store');
  });

  it('when the session cannot be checked returns a staged summary with no accountEmail or methods', async () => {
    mockSession.mockResolvedValue(sessionCheckUnavailable());

    const response = await GET(new Request('http://localhost:3000/api/auth/pending-link'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.proven).toBe(false);
    expect(body).not.toHaveProperty('accountEmail');
    expect(body).not.toHaveProperty('methods');
  });

  it('reuses the verified session account email without reading the user again', async () => {
    mockSession.mockResolvedValue({
      user: { id: 'user-1', google_user_email: 'session@example.com' },
    } as never);

    const response = await GET(new Request('https://example.test/api/auth/pending-link'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      proven: true,
      accountEmail: 'session@example.com',
      methods: ['google'],
    });
    expect(mockFindUser).not.toHaveBeenCalled();
  });

  it('loads the fallback account and methods in parallel when the session has no account email', async () => {
    let resolveUser!: (value: unknown) => void;
    mockFindUser.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveUser = resolve;
        }) as never
    );

    const pending = summarizePendingLink(row, true);
    for (
      let attempt = 0;
      attempt < 50 &&
      (mockFindUser.mock.calls.length === 0 || mockProviders.mock.calls.length === 0);
      attempt++
    ) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    expect(mockFindUser).toHaveBeenCalledTimes(1);
    expect(mockProviders).toHaveBeenCalledTimes(1);

    resolveUser({ google_user_email: 'owner@example.com' });
    await expect(pending).resolves.toMatchObject({
      proven: true,
      accountEmail: 'owner@example.com',
      methods: ['google'],
    });
  });

  it('starts provider and passkey queries together in getPendingLinkMethods', async () => {
    let resolveProviders!: (value: unknown) => void;
    mockProviders.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveProviders = resolve;
        }) as never
    );
    mockDbSelect.mockClear();

    const pending = getPendingLinkMethods('user-1', 'github');

    expect(mockDbSelect).toHaveBeenCalledTimes(1);
    resolveProviders([{ provider: 'workos' }, { provider: 'google' }, { provider: 'github' }]);
    await expect(pending).resolves.toEqual(['google']);
  });

  it('skips the passkey query when the pending provider is passkey', async () => {
    mockDbSelect.mockClear();

    await expect(getPendingLinkMethods('user-1', 'passkey')).resolves.toEqual(['google', 'github']);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });
});
