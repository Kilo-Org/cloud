import { NextResponse } from 'next/server';

// The real summarizePendingLink runs here; only its DB-touching neighbours are
// stubbed, so these tests pin what the route actually sends each caller.
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([]),
        }),
      }),
    }),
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
import { getPendingLinkBySecret, readPendingLinkSecret } from '@/lib/auth/pending-link';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

const mockReadSecret = jest.mocked(readPendingLinkSecret);
const mockGetPending = jest.mocked(getPendingLinkBySecret);
const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);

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
});
