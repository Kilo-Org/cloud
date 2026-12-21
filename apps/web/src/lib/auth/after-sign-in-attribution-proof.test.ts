jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  readNextAuthSecret: jest.fn(async () => 'proof-test-secret'),
}));

import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE,
  AFTER_SIGN_IN_ATTRIBUTION_PROOF_TTL_SECONDS,
  canonicalAfterSignInAttributionTarget,
  clearAfterSignInAttributionProofCookie,
  createAfterSignInAttributionProofCookie,
  signAfterSignInAttributionProof,
  verifyAfterSignInAttributionProof,
  verifyAfterSignInAttributionProofForRequest,
} from './after-sign-in-attribution-proof';

const secret = 'proof-test-secret';
const userId = 'user-1';
const target =
  'https://app.kilo.ai/users/after-sign-in?im_ref=click-1&callbackPath=%2Fprofile&_saasquatch=sq-1';

describe('after-sign-in attribution proof', () => {
  test('canonicalizes only the after-sign-in path and stable query order', () => {
    expect(canonicalAfterSignInAttributionTarget(target)).toBe(
      '/users/after-sign-in?_saasquatch=sq-1&callbackPath=%2Fprofile&im_ref=click-1'
    );
    expect(
      canonicalAfterSignInAttributionTarget(
        '/users/after-sign-in?im_ref=click-1&callbackPath=%2Fprofile&_saasquatch=sq-1'
      )
    ).toBe('/users/after-sign-in?_saasquatch=sq-1&callbackPath=%2Fprofile&im_ref=click-1');
    expect(canonicalAfterSignInAttributionTarget('/profile?im_ref=click-1')).toBeNull();
    expect(canonicalAfterSignInAttributionTarget('not a url')).toBeNull();
    expect(canonicalAfterSignInAttributionTarget('/users/after-sign-in?im_ref=a&im_ref=b')).toBe(
      '/users/after-sign-in?im_ref=a&im_ref=b'
    );
    expect(canonicalAfterSignInAttributionTarget('/users/after-sign-in?im_ref=b&im_ref=a')).toBe(
      '/users/after-sign-in?im_ref=b&im_ref=a'
    );
  });

  test('verifies a proof for the same user and exact canonical target', () => {
    const token = signAfterSignInAttributionProof({ userId, target, secret });
    expect(token).not.toBeNull();
    expect(verifyAfterSignInAttributionProof({ token, userId, requestUrl: target, secret })).toBe(
      true
    );
  });

  test('rejects missing, malformed, tampered, wrong-user, mismatched-query, and expired proofs', () => {
    const token = signAfterSignInAttributionProof({ userId, target, secret });
    expect(token).not.toBeNull();
    const [payload, sig] = (token ?? '').split('.');

    expect(
      verifyAfterSignInAttributionProof({ token: null, userId, requestUrl: target, secret })
    ).toBe(false);
    expect(
      verifyAfterSignInAttributionProof({ token: 'malformed', userId, requestUrl: target, secret })
    ).toBe(false);
    const tamperedSig = sig?.startsWith('A') ? `B${sig.slice(1)}` : `A${sig?.slice(1)}`;
    expect(
      verifyAfterSignInAttributionProof({
        token: `${payload}.${tamperedSig}`,
        userId,
        requestUrl: target,
        secret,
      })
    ).toBe(false);
    expect(
      verifyAfterSignInAttributionProof({
        token,
        userId: 'other-user',
        requestUrl: target,
        secret,
      })
    ).toBe(false);
    expect(
      verifyAfterSignInAttributionProof({
        token,
        userId,
        requestUrl: target.replace('im_ref=click-1', 'im_ref=attacker'),
        secret,
      })
    ).toBe(false);
    expect(
      verifyAfterSignInAttributionProof({
        token,
        userId,
        requestUrl: target.replace('_saasquatch=sq-1', '_saasquatch=attacker'),
        secret,
      })
    ).toBe(false);
    expect(
      verifyAfterSignInAttributionProof({
        token,
        userId,
        requestUrl: target.replace('callbackPath=%2Fprofile', 'callbackPath=%2Fevil'),
        secret,
      })
    ).toBe(false);

    const expired = signAfterSignInAttributionProof({
      userId,
      target,
      secret,
      now: Date.now() - (AFTER_SIGN_IN_ATTRIBUTION_PROOF_TTL_SECONDS + 1) * 1000,
    });
    expect(
      verifyAfterSignInAttributionProof({ token: expired, userId, requestUrl: target, secret })
    ).toBe(false);
  });

  test('creates an HttpOnly SameSite=Lax cookie and clears it with Max-Age=0', async () => {
    const cookie = await createAfterSignInAttributionProofCookie({
      userId,
      destination: target,
      secure: true,
    });
    expect(cookie).toContain(`${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=`);
    expect(cookie).toContain('Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure');
    expect(clearAfterSignInAttributionProofCookie(true)).toBe(
      `${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`
    );
    expect(clearAfterSignInAttributionProofCookie(false)).toBe(
      `${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`
    );
    expect(
      await createAfterSignInAttributionProofCookie({
        userId,
        destination: '/profile?im_ref=click-1',
        secure: false,
      })
    ).toBeNull();
  });

  test('fails closed when the signing secret cannot be read', async () => {
    jest
      .mocked(readNextAuthSecret)
      .mockRejectedValueOnce(new Error('secret unavailable'))
      .mockRejectedValueOnce(new Error('secret unavailable'));
    await expect(
      verifyAfterSignInAttributionProofForRequest({
        token: signAfterSignInAttributionProof({ userId, target, secret }),
        userId,
        requestUrl: target,
      })
    ).resolves.toBe(false);
    await expect(
      createAfterSignInAttributionProofCookie({ userId, destination: target, secure: true })
    ).resolves.toBeNull();
  });
});
