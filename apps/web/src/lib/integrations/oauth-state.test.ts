import { createHmac } from 'node:crypto';
import { NEXTAUTH_SECRET } from '@kilocode/web-shared/lib/config.server';
import { createOAuthState, verifyOAuthState, verifyOAuthStateDetailed } from './oauth-state';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_SECRET: 'synthetic-oauth-signing-secret',
}));

function signPayload(payload: string, secret = NEXTAUTH_SECRET): string {
  const encoded = Buffer.from(payload).toString('base64url');
  return `${encoded}.${createHmac('sha256', secret).update(encoded).digest('base64url')}`;
}

describe('oauth state', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test.each([null, ''])('classifies missing state: %s', async state => {
    expect(await verifyOAuthStateDetailed(state)).toEqual({
      status: 'invalid',
      reason: 'state_missing',
    });
    expect(await verifyOAuthState(state)).toBeNull();
  });

  test('classifies a malformed envelope', async () => {
    expect(await verifyOAuthStateDetailed('not-a-signed-state')).toEqual({
      status: 'invalid',
      reason: 'state_malformed',
    });
    expect(await verifyOAuthState('not-a-signed-state')).toBeNull();
  });

  test('rejects tampered payloads and signatures', async () => {
    const state = await createOAuthState('user_synthetic', 'oauth/synthetic', undefined, {
      provider: 'bitbucket',
    });
    const [payload, signature] = state.split('.');
    for (const tampered of [`${payload}A.${signature}`, `${payload}.invalid`]) {
      expect(await verifyOAuthStateDetailed(tampered)).toEqual({
        status: 'invalid',
        reason: 'signature_invalid',
      });
      expect(await verifyOAuthState(tampered)).toBeNull();
    }
  });

  test('rejects state signed with a different secret', async () => {
    const state = signPayload('{}', 'different-synthetic-secret');
    expect(await verifyOAuthStateDetailed(state)).toEqual({
      status: 'invalid',
      reason: 'signature_invalid',
    });
    expect(await verifyOAuthState(state)).toBeNull();
  });

  test.each([
    'not-json',
    'null',
    '[]',
    '{}',
    JSON.stringify({ provider: 'bitbucket', owner: 1, uid: 'synthetic', iat: 0, nonce: 'nonce' }),
    JSON.stringify({ provider: 'bitbucket', owner: 'synthetic', uid: 1, iat: 0, nonce: 'nonce' }),
    JSON.stringify({
      provider: 'bitbucket',
      owner: 'synthetic',
      uid: 'synthetic',
      iat: '0',
      nonce: 'nonce',
    }),
    JSON.stringify({ provider: 'bitbucket', owner: 'synthetic', uid: 'synthetic', iat: 0 }),
    JSON.stringify({
      provider: 'bitbucket',
      owner: 'synthetic',
      uid: 'synthetic',
      iat: 0,
      nonce: '',
    }),
    JSON.stringify({ provider: 'nope', owner: 'synthetic', uid: 'synthetic', iat: 0, nonce: 'n' }),
    JSON.stringify({ owner: 'synthetic', uid: 'synthetic', iat: 0, nonce: 'nonce' }),
    '{"provider":"bitbucket","owner":"synthetic","uid":"synthetic","iat":1e309,"nonce":"nonce"}',
  ])('rejects signed malformed payload: %s', async payload => {
    const state = signPayload(payload);
    expect(await verifyOAuthStateDetailed(state)).toEqual({
      status: 'invalid',
      reason: 'state_malformed',
    });
    expect(await verifyOAuthState(state)).toBeNull();
  });

  test('accepts the TTL boundary and rejects state one second later', async () => {
    const state = await createOAuthState('user_synthetic', 'oauth/synthetic', undefined, {
      provider: 'bitbucket',
    });
    jest.advanceTimersByTime(600_000);
    expect(await verifyOAuthStateDetailed(state)).toEqual({
      status: 'valid',
      state: {
        provider: 'bitbucket',
        owner: 'user_synthetic',
        userId: 'oauth/synthetic',
        issuedAt: expect.any(Number),
      },
    });
    expect(await verifyOAuthState(state)).toEqual({
      provider: 'bitbucket',
      owner: 'user_synthetic',
      userId: 'oauth/synthetic',
      issuedAt: expect.any(Number),
    });
    jest.advanceTimersByTime(1_000);
    expect(await verifyOAuthStateDetailed(state)).toEqual({
      status: 'invalid',
      reason: 'state_expired',
    });
    expect(await verifyOAuthState(state)).toBeNull();
  });

  test('rejects state issued in the future', async () => {
    const now = Date.now();
    const state = await createOAuthState('user_synthetic', 'oauth/synthetic', undefined, {
      provider: 'bitbucket',
    });
    jest.setSystemTime(now - 1_000);
    expect(await verifyOAuthStateDetailed(state)).toEqual({
      status: 'invalid',
      reason: 'state_from_future',
    });
    expect(await verifyOAuthState(state)).toBeNull();
  });

  test('keeps ignoring non-string optional return paths', async () => {
    const state = signPayload(
      JSON.stringify({
        provider: 'bitbucket',
        owner: 'user_synthetic',
        uid: 'oauth/synthetic',
        iat: Date.now() / 1000,
        nonce: 'nonce',
        returnTo: 123,
      })
    );
    expect(await verifyOAuthState(state)).toEqual({
      provider: 'bitbucket',
      owner: 'user_synthetic',
      userId: 'oauth/synthetic',
      issuedAt: expect.any(Number),
    });
  });

  test('round-trips a validated return path', async () => {
    const state = await createOAuthState('user_123', 'user_123', '/claw/new?step=linear', {
      provider: 'linear',
      purpose: 'provider_install',
    });

    expect(await verifyOAuthState(state)).toEqual(
      expect.objectContaining({
        provider: 'linear',
        purpose: 'provider_install',
        owner: 'user_123',
        userId: 'user_123',
        returnTo: '/claw/new?step=linear',
      })
    );
  });

  test('drops invalid return paths when creating state', async () => {
    const state = await createOAuthState('user_123', 'user_123', 'https://evil.example.com/path', {
      provider: 'linear',
    });

    expect(await verifyOAuthState(state)).toEqual(
      expect.objectContaining({
        provider: 'linear',
        owner: 'user_123',
        userId: 'user_123',
      })
    );
    expect(await verifyOAuthState(state)).not.toHaveProperty('returnTo');
  });
});
