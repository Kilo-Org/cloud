import { beforeEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { decryptKeyedEnvelope } from '@kilocode/encryption';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
} from '@kilocode/worker-utils/gitlab-credential';
import {
  encryptGitLabOAuthCredentials,
  encryptGitLabPersonalAccessToken,
  encryptGitLabProjectAccessToken,
} from './credential-encryption';
import { createWebKmsEncrypter } from '@/lib/gcp/kms-envelope';
import { fakeGcpKms, fakeScmOauthReader } from '@/lib/gcp/kms-test-fake';

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const nonRsaPublicKey = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
}).publicKey;
const TEST_KEY_ID = 'platform-credential-key-v1';
const mockCredentialEncryptionConfig: {
  keyId: string | undefined;
  publicKey: string | undefined;
} = {
  keyId: TEST_KEY_ID,
  publicKey: Buffer.from(testKeyPair.publicKey).toString('base64'),
};

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => false,
  get BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID() {
    return mockCredentialEncryptionConfig.keyId;
  },
  get BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY() {
    return mockCredentialEncryptionConfig.publicKey;
  },
}));

const oauthContext = {
  credentialId: 'credential-1',
  integrationId: 'integration-1',
  providerBaseUrl: 'https://gitlab.example.com/root',
  owner: { type: 'org', id: 'organization-1' } as const,
  authorizedByUserId: 'user-1',
  credentialVersion: 1,
};

describe('GitLab credential encryption', () => {
  beforeEach(() => {
    mockCredentialEncryptionConfig.keyId = TEST_KEY_ID;
    mockCredentialEncryptionConfig.publicKey = Buffer.from(testKeyPair.publicKey).toString(
      'base64'
    );
  });

  it('encrypts every OAuth secret kind with its bound AAD', async () => {
    const plaintext = {
      accessToken: 'gitlab-access-token',
      refreshToken: 'gitlab-refresh-token',
      oauthClientSecret: 'self-hosted-client-secret',
    };

    const encrypted = await encryptGitLabOAuthCredentials({ ...oauthContext, ...plaintext });
    const privateKeys = {
      active: {
        keyId: TEST_KEY_ID,
        privateKeyPem: testKeyPair.privateKey,
      },
    };
    const decrypt = (ciphertext: string, kind: 'access' | 'refresh' | 'oauth-client-secret') =>
      decryptKeyedEnvelope(
        ciphertext,
        GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
        privateKeys,
        buildGitLabOAuthCredentialAad({ ...oauthContext, kind })
      );

    expect(decrypt(encrypted.accessTokenEncrypted, 'access')).toBe(plaintext.accessToken);
    expect(decrypt(encrypted.refreshTokenEncrypted, 'refresh')).toBe(plaintext.refreshToken);
    if (!encrypted.oauthClientSecretEncrypted) {
      throw new Error('Expected encrypted custom client secret');
    }
    expect(decrypt(encrypted.oauthClientSecretEncrypted, 'oauth-client-secret')).toBe(
      plaintext.oauthClientSecret
    );
    expect(JSON.stringify(encrypted)).not.toContain(plaintext.accessToken);
    expect(JSON.stringify(encrypted)).not.toContain(plaintext.refreshToken);
    expect(JSON.stringify(encrypted)).not.toContain(plaintext.oauthClientSecret);
  });

  it('leaves the optional custom client-secret ciphertext null when none is supplied', async () => {
    const encrypted = await encryptGitLabOAuthCredentials({
      ...oauthContext,
      accessToken: 'gitlab-access-token',
      refreshToken: 'gitlab-refresh-token',
      oauthClientSecret: null,
    });

    expect(encrypted.oauthClientSecretEncrypted).toBeNull();
    expect(encrypted.accessTokenEncrypted).toEqual(expect.any(String));
    expect(encrypted.refreshTokenEncrypted).toEqual(expect.any(String));
  });

  it('encrypts a personal access token with supplier-bound AAD', async () => {
    const input = {
      credentialId: 'credential-2',
      integrationId: 'integration-2',
      providerBaseUrl: 'https://gitlab.example.com',
      owner: { type: 'user', id: 'user-2' } as const,
      authorizedByUserId: 'user-2',
      credentialVersion: 3,
      token: 'glpat-secret-value-123',
    };

    const encrypted = await encryptGitLabPersonalAccessToken(input);

    expect(
      decryptKeyedEnvelope(
        encrypted,
        GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        {
          active: {
            keyId: TEST_KEY_ID,
            privateKeyPem: testKeyPair.privateKey,
          },
        },
        buildGitLabPersonalAccessTokenAad(input)
      )
    ).toBe(input.token);
    expect(encrypted).not.toContain(input.token);
  });

  it('encrypts a project access token with resource-bound AAD', async () => {
    const input = {
      credentialId: 'credential-3',
      integrationId: 'integration-3',
      providerBaseUrl: 'https://gitlab.example.com/root',
      owner: { type: 'org', id: 'organization-3' } as const,
      providerResourceId: '42',
      credentialVersion: 2,
      token: 'glpat-project-secret-456',
    };

    const encrypted = await encryptGitLabProjectAccessToken(input);

    expect(
      decryptKeyedEnvelope(
        encrypted,
        GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
        {
          active: {
            keyId: TEST_KEY_ID,
            privateKeyPem: testKeyPair.privateKey,
          },
        },
        buildGitLabProjectAccessTokenAad(input)
      )
    ).toBe(input.token);
    expect(encrypted).not.toContain(input.token);
  });

  it.each([
    ['missing key ID', undefined, Buffer.from(testKeyPair.publicKey).toString('base64')],
    ['whitespace key ID', ' key-v1 ', Buffer.from(testKeyPair.publicKey).toString('base64')],
    ['missing public key', 'key-v1', undefined],
    ['malformed public key', 'key-v1', Buffer.from('not a public key').toString('base64')],
    ['private key material', 'key-v1', Buffer.from(testKeyPair.privateKey).toString('base64')],
    ['non-RSA public key', 'key-v1', Buffer.from(nonRsaPublicKey).toString('base64')],
  ])('rejects %s before producing ciphertext', async (_label, keyId, publicKey) => {
    mockCredentialEncryptionConfig.keyId = keyId;
    mockCredentialEncryptionConfig.publicKey = publicKey;

    await expect(
      encryptGitLabPersonalAccessToken({
        credentialId: 'credential-invalid',
        integrationId: 'integration-invalid',
        providerBaseUrl: 'https://gitlab.example.com',
        owner: { type: 'user', id: 'user-invalid' },
        authorizedByUserId: 'user-invalid',
        credentialVersion: 1,
        token: 'must-not-be-encrypted',
      })
    ).rejects.toThrow('GitLab credential encryption is not configured');
  });
});

describe('GitLab credential KMS writer', () => {
  const patInput = {
    credentialId: 'credential-kms-2',
    integrationId: 'integration-kms-2',
    providerBaseUrl: 'https://gitlab.example.com',
    owner: { type: 'user', id: 'user-kms' } as const,
    authorizedByUserId: 'user-kms',
    credentialVersion: 4,
    token: 'glpat-kms-secret',
  };
  const projectInput = {
    credentialId: 'credential-kms-3',
    integrationId: 'integration-kms-3',
    providerBaseUrl: 'https://gitlab.example.com/root',
    owner: { type: 'org', id: 'organization-kms' } as const,
    providerResourceId: '77',
    credentialVersion: 2,
    token: 'glpat-project-kms-secret',
  };

  beforeEach(() => {
    // No RSA key: any write that reaches the RSA path throws "not configured".
    mockCredentialEncryptionConfig.keyId = undefined;
    mockCredentialEncryptionConfig.publicKey = undefined;
  });

  it('seals every GitLab credential kind under scm-oauth so the reader opens it with no RSA key', async () => {
    const kms = fakeGcpKms();
    const kmsEncrypter = createWebKmsEncrypter('scm-oauth', kms.options);
    const reader = fakeScmOauthReader(kms);

    const oauth = await encryptGitLabOAuthCredentials(
      {
        ...oauthContext,
        accessToken: 'gitlab-access-kms',
        refreshToken: 'gitlab-refresh-kms',
        oauthClientSecret: 'gitlab-client-secret-kms',
      },
      kmsEncrypter
    );
    const pat = await encryptGitLabPersonalAccessToken(patInput, kmsEncrypter);
    const project = await encryptGitLabProjectAccessToken(projectInput, kmsEncrypter);
    if (!oauth.oauthClientSecretEncrypted) throw new Error('Expected a client-secret envelope');

    expect(JSON.parse(pat)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    const oauthAad = (kind: 'access' | 'refresh' | 'oauth-client-secret') =>
      buildGitLabOAuthCredentialAad({ ...oauthContext, kind });
    await expect(reader.decrypt(oauth.accessTokenEncrypted, oauthAad('access'))).resolves.toBe(
      'gitlab-access-kms'
    );
    await expect(reader.decrypt(oauth.refreshTokenEncrypted, oauthAad('refresh'))).resolves.toBe(
      'gitlab-refresh-kms'
    );
    await expect(
      reader.decrypt(oauth.oauthClientSecretEncrypted, oauthAad('oauth-client-secret'))
    ).resolves.toBe('gitlab-client-secret-kms');
    await expect(reader.decrypt(pat, buildGitLabPersonalAccessTokenAad(patInput))).resolves.toBe(
      patInput.token
    );
    await expect(
      reader.decrypt(project, buildGitLabProjectAccessTokenAad(projectInput))
    ).resolves.toBe(projectInput.token);
    await expect(
      reader.decrypt(pat, buildGitLabPersonalAccessTokenAad({ ...patInput, credentialVersion: 5 }))
    ).rejects.toThrow();
  });

  it('fails closed on a KMS failure and never falls back to RSA', async () => {
    mockCredentialEncryptionConfig.keyId = TEST_KEY_ID;
    mockCredentialEncryptionConfig.publicKey = Buffer.from(testKeyPair.publicKey).toString(
      'base64'
    );
    const kms = fakeGcpKms();
    kms.failWith(503);
    const kmsEncrypter = createWebKmsEncrypter('scm-oauth', kms.options);

    await expect(encryptGitLabPersonalAccessToken(patInput, kmsEncrypter)).rejects.toThrow();
    await expect(encryptGitLabProjectAccessToken(projectInput, kmsEncrypter)).rejects.toThrow();
    await expect(
      encryptGitLabOAuthCredentials(
        { ...oauthContext, accessToken: 'a', refreshToken: 'r', oauthClientSecret: null },
        kmsEncrypter
      )
    ).rejects.toThrow();
  });
});
