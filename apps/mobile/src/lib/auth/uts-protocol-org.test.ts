import {
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  type TokenResponse,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';

import { MobileUtsError } from './uts-error';
import { readScopedTokens } from './uts-protocol';

const ISSUER = 'https://org-binding.uts.example.test';

vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('./uts-config', () => ({
  mobileUtsConfig: () => ({ environment: 'development', issuer: ISSUER }),
}));

describe('readScopedTokens organization binding', () => {
  const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const tokenResponseWithOrg = (org?: string): TokenResponse => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: ISSUER,
      sub: 'user-1',
      aud: KILO_API_AUDIENCE,
      client_id: KILO_MOBILE_CLIENT_ID,
      iat: now - 5,
      exp: now + 300,
      jti: '00000000-0000-4000-8000-000000000010',
      scope: KILO_API_PROFILE_READ_SCOPE,
      sid: '00000000-0000-4000-8000-000000000011',
      ...(org === undefined ? {} : { org }),
      env: 'development',
    };
    const accessToken = `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
    return {
      access_token: accessToken,
      expires_in: 600,
      scope: KILO_API_PROFILE_READ_SCOPE,
      token_type: 'Bearer',
      issued_tokens: [
        {
          access_token: accessToken,
          audience: KILO_API_AUDIENCE,
          expires_in: 600,
          scope: KILO_API_PROFILE_READ_SCOPE,
          token_type: 'Bearer',
        },
      ],
    };
  };

  it('accepts a token whose org claim matches expectedOrgId (including case-insensitive UUIDs)', () => {
    const result = readScopedTokens(
      tokenResponseWithOrg(orgA.toUpperCase()),
      [KILO_API_PROFILE_READ_SCOPE],
      orgA
    );
    expect(result.tokens.get(KILO_API_PROFILE_READ_SCOPE)?.value).toContain('header.');
  });

  it.each([
    ['unexpected org on personal read', orgA, null],
    ['missing org on org-bound read', undefined, orgA],
    ['wrong org on org-bound read', orgB, orgA],
  ] as const)('rejects %s as invalid_response', (_label, claimOrg, expectedOrg) => {
    let thrown: unknown = undefined;
    try {
      readScopedTokens(tokenResponseWithOrg(claimOrg), [KILO_API_PROFILE_READ_SCOPE], expectedOrg);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MobileUtsError);
    expect(thrown).toMatchObject({ code: 'invalid_response' });
  });
});
