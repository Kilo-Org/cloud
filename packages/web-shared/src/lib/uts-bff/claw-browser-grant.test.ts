import { beforeAll, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, SignJWT } from 'jose';
import { CLAW_STATUS_READ_SCOPE, CLAW_WORKSPACE_EXPORT_SCOPE } from '@kilocode/uts-contracts';
import { verifyClawBrowserGrant } from './claw-browser-grant';

const expected = {
  issuer: 'http://127.0.0.1:8800',
  environment: 'development',
  actor: 'test-actor',
  sessionId: randomUUID(),
  claw_instance: randomUUID(),
  org: randomUUID(),
  scope: CLAW_STATUS_READ_SCOPE,
} as const;

let privateKey: CryptoKey;
let publicKey: CryptoKey;

beforeAll(async () => {
  ({ privateKey, publicKey } = await generateKeyPair('EdDSA'));
});

function signedGrant(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: expected.issuer,
    aud: 'kilo-api',
    env: expected.environment,
    sub: expected.actor,
    sid: expected.sessionId,
    client_id: 'kilo-web',
    scope: expected.scope,
    claw_instance: expected.claw_instance,
    org: expected.org,
    jti: randomUUID(),
    iat: now,
    exp: now + 10,
    ...overrides,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
    .sign(privateKey);
}

describe('Claw browser grant admission', () => {
  test('admits the exact signed target and operation', async () => {
    expect(await verifyClawBrowserGrant(await signedGrant(), () => publicKey, expected)).toEqual({
      expiresAt: expect.any(Number),
    });
  });

  test.each([
    ['other instance', { claw_instance: randomUUID() }],
    ['other organization', { org: randomUUID() }],
    ['personal fallback', { org: undefined }],
    ['other operation', { scope: CLAW_WORKSPACE_EXPORT_SCOPE }],
    ['other session', { sid: randomUUID() }],
    ['other actor', { sub: 'other-actor' }],
    ['without instance', { claw_instance: undefined }],
    ['wrong audience', { aud: 'uts' }],
    ['delegated', { act: { sub: 'other-actor' } }],
  ])('denies a signed grant for %s', async (_case, overrides) => {
    expect(
      await verifyClawBrowserGrant(await signedGrant(overrides), () => publicKey, expected)
    ).toBe('denied');
  });
});
