import { describe, expect, it } from 'vitest';
import { KILO_WEB_CLIENT_ID } from './client-ids';
import { firstPartyClient } from './clients';
import { UTS_SIGN_IN_FLOW_LIFETIME_SECONDS } from './signin';
import {
  UTS_SIGNUP_JA4_BIND_WINDOW_SECONDS,
  UTS_SIGNUP_JA4_LIFETIME_SECONDS,
  UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE,
  kiloWebSignupJa4Callback,
  signupJa4TransactionOf,
} from './signup-ja4';

const STATE = 'A'.repeat(43);
const CHALLENGE = 'B'.repeat(43);

function params(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: KILO_WEB_CLIENT_ID,
    redirect_uri: callback('production'),
    code_challenge_method: 'S256',
    state: STATE,
    code_challenge: CHALLENGE,
    ...overrides,
  });
}

function callback(environment: 'production' | 'development'): string {
  const resolved = kiloWebSignupJa4Callback(environment);
  if (resolved === undefined) throw new Error(`no callback for ${environment}`);
  return resolved;
}

describe('signup JA4 contract', () => {
  it.each(['production', 'development'] as const)(
    'resolves the single registered kilo-web callback for %s',
    environment => {
      const client = firstPartyClient(KILO_WEB_CLIENT_ID);
      expect(client?.kind).toBe('confidential_web');
      if (client?.kind !== 'confidential_web') return;
      expect(client.redirectUris[environment]).toHaveLength(1);
      expect(kiloWebSignupJa4Callback(environment)).toBe(client.redirectUris[environment][0]);
    }
  );

  it('accepts the exact kilo-web authorize transaction tuple', () => {
    expect(signupJa4TransactionOf(params(), callback('production'))).toEqual({
      state: STATE,
      codeChallenge: CHALLENGE,
    });
  });

  it.each<[string, URLSearchParams, 'production' | 'development']>([
    ['another client', params({ client_id: 'other' }), 'production'],
    ['another callback', params({ redirect_uri: 'https://app.kilo.ai/other' }), 'production'],
    ['the development callback in production', params(), 'development'],
    ['a plain challenge method', params({ code_challenge_method: 'plain' }), 'production'],
    ['an empty client', params({ client_id: '' }), 'production'],
    ['an empty callback', params({ redirect_uri: '' }), 'production'],
    ['an empty method', params({ code_challenge_method: '' }), 'production'],
    ['an empty state', params({ state: '' }), 'production'],
    ['an empty challenge', params({ code_challenge: '' }), 'production'],
    ['a short state', params({ state: 'A'.repeat(42) }), 'production'],
    ['a padded challenge', params({ code_challenge: `${'B'.repeat(42)}=` }), 'production'],
    ['a state with an invalid character', params({ state: `${'A'.repeat(42)}!` }), 'production'],
  ])('rejects %s', (_label, tuple, environment) => {
    expect(signupJa4TransactionOf(tuple, callback(environment))).toBeNull();
  });

  it.each([
    ['client_id'],
    ['redirect_uri'],
    ['code_challenge_method'],
    ['state'],
    ['code_challenge'],
  ])('rejects a missing or repeated %s', name => {
    const missing = params();
    missing.delete(name);
    expect(signupJa4TransactionOf(missing, callback('production'))).toBeNull();

    const repeated = params();
    repeated.append(name, repeated.get(name) ?? '');
    expect(signupJa4TransactionOf(repeated, callback('production'))).toBeNull();

    const repeatedWithEmpty = params();
    repeatedWithEmpty.append(name, '');
    expect(signupJa4TransactionOf(repeatedWithEmpty, callback('production'))).toBeNull();
  });

  it('derives the signup JA4 lifetimes from the shared sign-in flow contract', () => {
    expect(UTS_SIGNUP_JA4_LIFETIME_SECONDS).toBe(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS);
    expect(UTS_SIGNUP_JA4_BIND_WINDOW_SECONDS).toBe(60);
  });

  it('accepts values only at the single 43-character base64url length', () => {
    expect(UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(STATE)).toBe(true);
    expect(UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test('')).toBe(false);
  });
});
