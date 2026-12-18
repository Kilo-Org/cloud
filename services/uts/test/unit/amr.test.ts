import { describe, expect, it } from 'vitest';
import { authMethod } from '../../src/db/tables';
import { rfc8176AmrOf } from '../../src/keys/amr';
import { SignableIdTokenClaimsSchema } from '../../src/keys/claims';

type AuthMethod = (typeof authMethod.enumValues)[number];

describe('rfc8176AmrOf', () => {
  it('maps every UTS sign-in method to registered RFC 8176 values only', () => {
    const expected: Record<AuthMethod, string[]> = {
      oauth: [],
      sso: [],
      email_link: ['otp'],
      email_code: ['otp'],
      passkey: ['mfa', 'pop', 'user'],
      device_grant: [],
      native: [],
      access_code: [],
      legacy_session: [],
    };
    for (const method of authMethod.enumValues) {
      expect(rfc8176AmrOf([method]), method).toEqual(expected[method]);
    }
  });

  it('answers each value once, in registry order, whatever order and repeats the sign-in has', () => {
    const signIn = ['email_link', 'passkey', 'email_code', 'passkey', 'device_grant'];
    expect(rfc8176AmrOf(signIn)).toEqual(['mfa', 'otp', 'pop', 'user']);
    expect(rfc8176AmrOf([...signIn].reverse())).toEqual(['mfa', 'otp', 'pop', 'user']);
  });

  it('claims no multiple factors from a federated sign-in beside an emailed code', () => {
    expect(rfc8176AmrOf(['oauth', 'email_code'])).toEqual(['otp']);
    expect(rfc8176AmrOf(['legacy_session', 'sso'])).toEqual([]);
  });

  it('never passes through a word that is not a UTS method, even a registered one', () => {
    expect(rfc8176AmrOf(['oidc', 'pwd', 'hwk', 'passkey ', 'PASSKEY', ''])).toEqual([]);
  });
});

describe('SignableIdTokenClaimsSchema amr', () => {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'https://uts.example.com',
    sub: 'user-test',
    aud: 'https://client.example.com/oauth/client.json',
    iat: now,
    exp: now + 300,
    auth_time: now - 30,
    at_hash: 'p2LHG4H-8pYDc0hyVOo3iIHvZJUqe9tbj3jESOuXbkY',
  };

  it('takes registered values, omitted amr, or legacy non-empty strings for DO rollback skew', () => {
    expect(SignableIdTokenClaimsSchema.safeParse({ ...claims, amr: ['otp'] }).success).toBe(true);
    expect(SignableIdTokenClaimsSchema.safeParse(claims).success).toBe(true);
    expect(SignableIdTokenClaimsSchema.safeParse({ ...claims, amr: ['passkey'] }).success).toBe(
      true
    );
  });

  it('refuses an empty amr list or blank entry', () => {
    for (const amr of [[], [''], ['otp', '']]) {
      const parsed = SignableIdTokenClaimsSchema.safeParse({ ...claims, amr });
      expect(parsed.success, String(amr)).toBe(false);
    }
  });
});
