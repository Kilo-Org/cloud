import { describe, expect, it, vi } from 'vitest';

import { exchangeMobileCode } from './uts-code-exchange';
import { MobileUtsError } from './uts-error';
import type * as UtsProtocol from './uts-protocol';

const mocks = vi.hoisted(() => ({
  addUtsAttestation: vi.fn().mockResolvedValue('other'),
  requestTokens: vi.fn(),
  readScopedTokens: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('./uts-config', () => ({ MOBILE_UTS_REDIRECT: 'kilo://callback' }));
vi.mock('./uts-attestation', () => ({
  addUtsAttestation: mocks.addUtsAttestation,
}));
vi.mock('./uts-protocol', async importOriginal => {
  const actual = await importOriginal<typeof UtsProtocol>();
  return {
    ...actual,
    requestUtsTokens: mocks.requestTokens,
    readScopedTokens: mocks.readScopedTokens,
    revokeMobileGrant: mocks.revoke,
    tokenSelection: (scopes: readonly string[]) => new URLSearchParams({ scope: scopes.join(' ') }),
  };
});

const VALID_REFRESH_TOKEN = `kilo_rt_${'A'.repeat(65)}`;

const input = {
  key: 'software-key',
  verifier: 'verifier',
  code: 'auth-code',
  initialScopes: ['kilo-api:profile.read'],
  mode: { kind: 'attested' } as const,
  isSignInActive: () => true,
};

function tokenResponse(refreshToken: unknown) {
  return {
    refresh_token: refreshToken,
    access_token: 'header.payload.signature',
    expires_in: 3600,
    issued_tokens: [],
  };
}

describe('exchangeMobileCode refresh token validation', () => {
  it.each([
    ['missing', undefined],
    ['wrong prefix', `other_rt_${'A'.repeat(65)}`],
    ['too short', `kilo_rt_${'A'.repeat(64)}`],
    ['too long', `kilo_rt_${'A'.repeat(66)}`],
    ['invalid characters', `kilo_rt_${'!'.repeat(65)}`],
    ['non-canonical base64url padding', `kilo_rt_${'B'.repeat(65)}`],
  ])('rejects a %s refresh token as an invalid response', async (_label, refreshToken) => {
    mocks.requestTokens.mockReset().mockResolvedValue(tokenResponse(refreshToken));
    mocks.readScopedTokens.mockReset();
    mocks.revoke.mockReset().mockResolvedValue(undefined);

    const rejection = await exchangeMobileCode(input).catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(MobileUtsError);
    expect((rejection as MobileUtsError).code).toBe('invalid_response');
    expect(mocks.readScopedTokens).not.toHaveBeenCalled();
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it('accepts a valid refresh token and returns the scoped session', async () => {
    const tokens = new Map([['kilo-api:profile.read', { value: 'access', expiresAt: 123 }]]);
    const subject = { userId: 'user_1', grantId: 'grant_1' };
    mocks.requestTokens.mockReset().mockResolvedValue(tokenResponse(VALID_REFRESH_TOKEN));
    mocks.readScopedTokens.mockReset().mockReturnValue({ subject, tokens });
    mocks.revoke.mockReset().mockResolvedValue(undefined);

    const session = await exchangeMobileCode(input);

    expect(session).toEqual({
      key: 'software-key',
      refreshToken: VALID_REFRESH_TOKEN,
      subject,
      tokens,
    });
    expect(mocks.readScopedTokens).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ refresh_token: VALID_REFRESH_TOKEN }),
      input.initialScopes
    );
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it('skips device attestation and never retries attestation_required in browser_verified mode', async () => {
    const tokens = new Map([['kilo-api:profile.read', { value: 'access', expiresAt: 123 }]]);
    const subject = { userId: 'user_1', grantId: 'grant_1' };
    mocks.addUtsAttestation.mockReset();
    mocks.requestTokens.mockReset().mockResolvedValueOnce(tokenResponse(VALID_REFRESH_TOKEN));
    mocks.readScopedTokens.mockReset().mockReturnValue({ subject, tokens });
    mocks.revoke.mockReset().mockResolvedValue(undefined);

    const session = await exchangeMobileCode({
      ...input,
      mode: { kind: 'browser_verified' },
    });

    expect(session?.refreshToken).toBe(VALID_REFRESH_TOKEN);
    expect(mocks.addUtsAttestation).not.toHaveBeenCalled();

    mocks.requestTokens
      .mockReset()
      .mockRejectedValueOnce(new MobileUtsError('attestation_required'));
    await expect(
      exchangeMobileCode({ ...input, mode: { kind: 'browser_verified' } })
    ).rejects.toMatchObject({ code: 'attestation_required' });
    expect(mocks.addUtsAttestation).not.toHaveBeenCalled();
    expect(mocks.requestTokens).toHaveBeenCalledTimes(1);
  });
});
