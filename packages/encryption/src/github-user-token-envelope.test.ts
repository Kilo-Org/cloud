import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  buildGitHubUserTokenAad,
  decryptKeyedEnvelope,
  encryptKeyedEnvelope,
  GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
  parseKeyedEnvelope,
} from './index';

describe('github user token envelope contract', () => {
  test('pins the persisted scheme and AAD template for both app types', () => {
    expect(GITHUB_USER_TOKEN_ENVELOPE_SCHEME).toBe('github-user-token-rsa-aes-256-gcm');
    expect(
      buildGitHubUserTokenAad({
        kiloUserId: 'kilo-user-1',
        githubAppType: 'standard',
        githubUserId: '4242',
        kind: 'access',
      })
    ).toBe('github-user-authorization:v1:kilo-user-1:standard:4242:access');
    expect(
      buildGitHubUserTokenAad({
        kiloUserId: 'kilo-user-1',
        githubAppType: 'lite',
        githubUserId: '4242',
        kind: 'signing_key',
      })
    ).toBe('github-user-authorization:v1:kilo-user-1:lite:4242:signing_key');
  });

  test('round-trips a legacy RSA envelope with the shared scheme and AAD', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const aad = buildGitHubUserTokenAad({
      kiloUserId: 'kilo-user-1',
      githubAppType: 'lite',
      githubUserId: '4242',
      kind: 'refresh',
    });

    const serialized = encryptKeyedEnvelope(
      'ghr_refresh',
      GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
      { keyId: 'active', publicKeyPem: publicKey },
      aad
    );

    expect(parseKeyedEnvelope(serialized, GITHUB_USER_TOKEN_ENVELOPE_SCHEME).scheme).toBe(
      'github-user-token-rsa-aes-256-gcm'
    );
    expect(
      decryptKeyedEnvelope(
        serialized,
        GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
        { active: { keyId: 'active', privateKeyPem: privateKey } },
        aad
      )
    ).toBe('ghr_refresh');
  });
});
