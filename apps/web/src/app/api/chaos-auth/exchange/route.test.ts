import { NextRequest } from 'next/server';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { getUserAuthProviders, readAccountMailboxProofQuarantine } from '@/lib/user';
import { chaosAuthCaller } from '@/lib/chaos-auth/chaos-auth-caller';
import { consumeChaosAuthCode } from '@/lib/chaos-auth/chaos-auth-code';
import { POST } from './route';

jest.mock('@/lib/chaos-auth/chaos-auth-caller', () => ({
  chaosAuthCaller: jest.fn(),
}));

jest.mock('@kilocode/worker-utils/internal-auth-observation', () => ({
  observeInternalAuth: jest.fn(),
}));

jest.mock('@/lib/chaos-auth/chaos-auth-code', () => {
  const actual = jest.requireActual('@/lib/chaos-auth/chaos-auth-code');
  return {
    ...actual,
    consumeChaosAuthCode: jest.fn(),
  };
});

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/domain-gates'),
  isUserBlacklistedByDomain: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  getUserAuthProviders: jest.fn(),
  readAccountMailboxProofQuarantine: jest.fn(),
}));

const mockedChaosAuthCaller = jest.mocked(chaosAuthCaller);
const mockedObserveInternalAuth = jest.mocked(observeInternalAuth);
const mockedConsumeChaosAuthCode = jest.mocked(consumeChaosAuthCode);
const mockedFindUserById = jest.mocked(findUserById);
const mockedIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);
const mockedGetUserAuthProviders = jest.mocked(getUserAuthProviders);
const mockedReadAccountMailboxProofQuarantine = jest.mocked(readAccountMailboxProofQuarantine);

const AUDIENCE = 'kilo-chaos';
const CODE = 'k'.repeat(43);
const VERIFIER = 'v'.repeat(43);
const providerRows = (...rows: [provider: string, email: string, hostedDomain?: string | null][]) =>
  rows.map(([provider, email, hosted_domain = null]) => ({
    provider,
    email,
    hosted_domain,
    provider_account_id: `${provider}-${email}`,
    uts_import_proof: null,
  })) as never;

function exchange(body: unknown, raw = false) {
  return POST(
    new NextRequest('http://localhost:3000/api/chaos-auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic' },
      body: raw ? (body as string) : JSON.stringify(body),
    })
  );
}

describe('POST /api/chaos-auth/exchange', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedChaosAuthCaller.mockResolvedValue({ auth: 'sts', caller: 'kilo-chaos' });
    mockedConsumeChaosAuthCode.mockResolvedValue({ userId: 'user-1' });
    mockedFindUserById.mockResolvedValue({
      id: 'user-1',
      google_user_email: 'ada@kilo.test',
      blocked_reason: null,
      blocked_at: null,
    } as never);
    mockedIsUserBlacklistedByDomain.mockResolvedValue(false);
    mockedGetUserAuthProviders.mockResolvedValue(
      providerRows(['google', 'ada@kilo.test', 'kilo.test'])
    );
    mockedReadAccountMailboxProofQuarantine.mockResolvedValue({
      quarantined: false,
      handoffReceipts: [],
    });
  });

  test('refuses an oversized body before authenticating the caller', async () => {
    const response = await exchange({ code_verifier: 'x'.repeat(64 * 1024) });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedChaosAuthCaller).not.toHaveBeenCalled();
    expect(mockedConsumeChaosAuthCode).not.toHaveBeenCalled();
  });

  test.each([
    ['malformed JSON', '{not json', true],
    ['a JSON array', [], false],
    ['a missing audience', { code: CODE, code_verifier: VERIFIER }, false],
    ['a missing code', { audience: AUDIENCE, code_verifier: VERIFIER }, false],
    ['a missing verifier', { audience: AUDIENCE, code: CODE }, false],
    ['a non-string audience', { audience: 1, code: CODE, code_verifier: VERIFIER }, false],
    ['a malformed code', { audience: AUDIENCE, code: 'short', code_verifier: VERIFIER }, false],
    [
      'a malformed verifier',
      { audience: AUDIENCE, code: CODE, code_verifier: `${'v'.repeat(42)}/` },
      false,
    ],
  ])('refuses %s as invalid_request before checking the caller', async (_name, body, raw) => {
    const response = await exchange(body, raw);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(mockedChaosAuthCaller).not.toHaveBeenCalled();
    expect(mockedConsumeChaosAuthCode).not.toHaveBeenCalled();
  });

  test('returns the caller refusal before consuming the code', async () => {
    mockedChaosAuthCaller.mockResolvedValue({
      refusal: Response.json({ error: 'invalid_client' }, { status: 401 }),
    });

    const response = await exchange({ audience: 'pages', code: CODE, code_verifier: VERIFIER });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
    expect(mockedChaosAuthCaller).toHaveBeenCalledWith(expect.any(Request), 'pages');
    expect(mockedConsumeChaosAuthCode).not.toHaveBeenCalled();
    expect(mockedObserveInternalAuth).not.toHaveBeenCalled();
  });

  test('answers identity only, ignores additive fields, and returns no bearer', async () => {
    const response = await exchange({
      audience: AUDIENCE,
      code: CODE,
      code_verifier: VERIFIER,
      version: 2,
      additive: 'ignored',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('authorization')).toBeNull();
    expect(mockedConsumeChaosAuthCode).toHaveBeenCalledWith({
      audience: AUDIENCE,
      code: CODE,
      codeVerifier: VERIFIER,
    });
    expect(mockedObserveInternalAuth).toHaveBeenCalledWith(
      'web',
      'chaos_auth_exchange',
      'sts',
      'kilo-chaos'
    );
    const body = await response.json();
    expect(body).toEqual({
      user: { id: 'user-1', verified_email: 'ada@kilo.test' },
    });
    expect(Object.keys(body)).toEqual(['user']);
    expect(Object.keys(body.user)).toEqual(['id', 'verified_email']);
    expect(JSON.stringify(body)).not.toContain('Bearer');
  });

  test('refuses an invalid, expired, replayed or wrong-audience/verifier code', async () => {
    mockedConsumeChaosAuthCode.mockResolvedValueOnce(null);

    const response = await exchange({
      audience: AUDIENCE,
      code: CODE,
      code_verifier: VERIFIER,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_code' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedFindUserById).not.toHaveBeenCalled();
    expect(mockedGetUserAuthProviders).not.toHaveBeenCalled();
    expect(mockedObserveInternalAuth).not.toHaveBeenCalled();
  });

  test.each([
    ['no longer exists', null],
    ['is blocked by reason', { id: 'user-1', blocked_reason: 'abuse', blocked_at: null }],
    [
      'is blocked by time',
      { id: 'user-1', blocked_reason: null, blocked_at: '2026-01-01T00:00:00Z' },
    ],
  ])('refuses an account that %s with account_unavailable', async (_name, user) => {
    mockedFindUserById.mockResolvedValueOnce(user as never);

    const response = await exchange({ audience: AUDIENCE, code: CODE, code_verifier: VERIFIER });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_unavailable' });
    expect(mockedGetUserAuthProviders).not.toHaveBeenCalled();
  });

  test('refuses an account on a blacklisted email domain with account_unavailable', async () => {
    mockedIsUserBlacklistedByDomain.mockResolvedValueOnce(true);

    const response = await exchange({ audience: AUDIENCE, code: CODE, code_verifier: VERIFIER });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_unavailable' });
    expect(mockedGetUserAuthProviders).not.toHaveBeenCalled();
  });

  test.each([
    ['no provider rows', () => mockedGetUserAuthProviders.mockResolvedValueOnce(providerRows())],
    [
      'a provider row for a different address',
      () =>
        mockedGetUserAuthProviders.mockResolvedValueOnce(
          providerRows(['google', 'grace@kilo.test', 'kilo.test'])
        ),
    ],
    [
      'an unverified provider row',
      () =>
        mockedGetUserAuthProviders.mockResolvedValueOnce(providerRows(['github', 'ada@kilo.test'])),
    ],
  ])('omits verified_email for %s', async (_name, arrange) => {
    arrange();

    const response = await exchange({ audience: AUDIENCE, code: CODE, code_verifier: VERIFIER });

    expect(response.status).toBe(200);
    const { user } = await response.json();
    expect(user).toEqual({ id: 'user-1' });
    expect('verified_email' in user).toBe(false);
  });

  test('omits verified_email while the account is quarantined', async () => {
    mockedReadAccountMailboxProofQuarantine.mockResolvedValueOnce({
      quarantined: true,
      handoffReceipts: [],
    });

    const response = await exchange({ audience: AUDIENCE, code: CODE, code_verifier: VERIFIER });

    expect(response.status).toBe(200);
    const { user } = await response.json();
    expect(user).toEqual({ id: 'user-1' });
    expect('verified_email' in user).toBe(false);
  });

  test('omits verified_email while a handoff receipt withdraws the proof', async () => {
    mockedReadAccountMailboxProofQuarantine.mockResolvedValueOnce({
      quarantined: false,
      handoffReceipts: [
        {
          provider: 'google',
          providerAccountId: 'google-ada@kilo.test',
          receiptAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    const response = await exchange({ audience: AUDIENCE, code: CODE, code_verifier: VERIFIER });

    expect(response.status).toBe(200);
    const { user } = await response.json();
    expect(user).toEqual({ id: 'user-1' });
    expect('verified_email' in user).toBe(false);
  });
});
