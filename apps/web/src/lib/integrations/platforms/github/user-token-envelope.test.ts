import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { buildGitHubUserTokenAad, decryptKeyedEnvelope } from '@kilocode/encryption';
import { createWebKmsEncrypter } from '@/lib/gcp/kms-envelope';
import { fakeGcpKms, fakeScmOauthReader } from '@/lib/gcp/kms-test-fake';
import { encryptUserGithubTokenEnvelope } from './user-token-envelope';

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_KEY_ID = 'github-user-token-key-v1';
const mockConfig: { production: boolean; keyId: string; publicKey: string } = {
  production: false,
  keyId: '',
  publicKey: '',
};

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => mockConfig.production,
  get USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID() {
    return mockConfig.keyId;
  },
  get USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY() {
    return mockConfig.publicKey;
  },
}));

const args = {
  kiloUserId: 'kilo-user-1',
  githubUserId: '4242',
  githubAppType: 'standard' as const,
  tokenType: 'access' as const,
};
const TOKEN = 'ghu_user_access_token';

function configureRsaKey() {
  mockConfig.keyId = TEST_KEY_ID;
  mockConfig.publicKey = Buffer.from(testKeyPair.publicKey).toString('base64');
}

describe('GitHub user token envelope writer', () => {
  beforeEach(() => {
    // No RSA key: any write that reaches the RSA path throws "not configured".
    mockConfig.production = false;
    mockConfig.keyId = '';
    mockConfig.publicKey = '';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('seals under scm-oauth so the reader opens it with no RSA key', async () => {
    const kms = fakeGcpKms();
    const reader = fakeScmOauthReader(kms);

    const envelope = await encryptUserGithubTokenEnvelope(
      TOKEN,
      args,
      createWebKmsEncrypter('scm-oauth', kms.options)
    );

    expect(envelope).not.toContain(TOKEN);
    expect(JSON.parse(envelope)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    await expect(
      reader.decrypt(
        envelope,
        buildGitHubUserTokenAad({
          kiloUserId: args.kiloUserId,
          githubAppType: args.githubAppType,
          githubUserId: args.githubUserId,
          kind: 'access',
        })
      )
    ).resolves.toBe(TOKEN);
    await expect(
      reader.decrypt(
        envelope,
        buildGitHubUserTokenAad({
          kiloUserId: args.kiloUserId,
          githubAppType: args.githubAppType,
          githubUserId: args.githubUserId,
          kind: 'refresh',
        })
      )
    ).rejects.toThrow();
  });

  it('fails closed on a KMS failure and never falls back to RSA', async () => {
    configureRsaKey();
    const kms = fakeGcpKms();
    kms.failWith(503);

    await expect(
      encryptUserGithubTokenEnvelope(TOKEN, args, createWebKmsEncrypter('scm-oauth', kms.options))
    ).rejects.toThrow();

    mockConfig.production = true;
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    const failure = await encryptUserGithubTokenEnvelope(TOKEN, args).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toMatchObject({
      message: 'GitHub user token envelope encryption is not configured',
    });
  });

  it('keeps the RSA writer outside Vercel production', async () => {
    configureRsaKey();

    const envelope = await encryptUserGithubTokenEnvelope(TOKEN, args);

    expect(
      decryptKeyedEnvelope(
        envelope,
        'github-user-token-rsa-aes-256-gcm',
        { active: { keyId: TEST_KEY_ID, privateKeyPem: testKeyPair.privateKey } },
        buildGitHubUserTokenAad({
          kiloUserId: args.kiloUserId,
          githubAppType: args.githubAppType,
          githubUserId: args.githubUserId,
          kind: 'access',
        })
      )
    ).toBe(TOKEN);
  });
});
