import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabPersonalAccessTokenAad,
} from '@kilocode/worker-utils/gitlab-credential';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  GitLabCredentialCrypto,
  type GitLabCredentialEnvelopeScheme,
} from './gitlab-credential-crypto.js';
import {
  clearGitTokenKmsDekCache,
  gitTokenKmsDekCacheScope,
  invalidateGitTokenKmsDekCacheScope,
} from './kms-envelope.js';
import { fakeKmsBinding, forbiddenSts, tamperKmsEnvelope } from './kms-test-fixture';

beforeEach(() => {
  clearGitTokenKmsDekCache();
});

function keyConfiguration() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    keyId: 'active',
    publicKey,
    privateKey,
    env: {
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKey).toString('base64'),
    },
  };
}

const kmsAad = (credentialVersion: number) =>
  buildGitLabPersonalAccessTokenAad({
    credentialId: 'credential-1',
    integrationId: 'integration-1',
    providerBaseUrl: 'https://gitlab.example.com',
    owner: { type: 'user', id: 'user-1' },
    authorizedByUserId: 'user-1',
    credentialVersion,
  });
const scheme: GitLabCredentialEnvelopeScheme = GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME;
function stsEnv(sts: CloudflareEnv['STS']) {
  return { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts };
}

/** Seals one value through a prepared seal, as the refresher does for each secret. */
async function sealOne(
  crypto: GitLabCredentialCrypto,
  plaintext: string,
  aad: string,
  sealScheme: GitLabCredentialEnvelopeScheme = scheme
) {
  const prepared = await crypto.prepareSeals({ scheme: sealScheme, aads: { value: aad } });
  if (prepared.status !== 'available') return prepared;
  try {
    const ciphertext = await prepared.seals.seal('value', plaintext);
    return { status: 'available' as const, ciphertext };
  } finally {
    prepared.seals.wipe();
  }
}

describe('GitLabCredentialCrypto envelope reads', () => {
  it('opens a KMS row in decrypt and audit without loading an RSA key', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const ciphertext = await kms.seal('glpat-kms', kmsAad(1));
    const crypto = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });

    await expect(crypto.decrypt({ ciphertext, scheme, aad: kmsAad(1) })).resolves.toEqual({
      status: 'available',
      token: 'glpat-kms',
    });
    await expect(crypto.auditDecrypt({ ciphertext, scheme, aad: kmsAad(1) })).resolves.toEqual({
      status: 'available',
      token: 'glpat-kms',
    });
    expect(reads).toEqual([]);
  });

  it('refuses a KMS row under another AAD or with a tampered payload, never trying RSA', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const ciphertext = await kms.seal('glpat-kms', kmsAad(1));
    const crypto = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });

    for (const input of [
      { ciphertext, scheme, aad: kmsAad(2) },
      { ciphertext: tamperKmsEnvelope(ciphertext), scheme, aad: kmsAad(1) },
    ]) {
      await expect(crypto.decrypt(input)).resolves.toEqual({ status: 'unreadable' });
      await expect(crypto.auditDecrypt(input)).resolves.toEqual({ status: 'decrypt_failed' });
    }
    expect(reads).toEqual([]);
  });

  it('binds a KMS row to its credential scheme through the AAD', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const sealedAad = kmsAad(1);
    const parsedAad = JSON.parse(sealedAad) as Record<string, unknown>;
    expect(parsedAad.scheme).toBe(scheme);
    const ciphertext = await kms.seal('glpat-kms', sealedAad);
    const crypto = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });
    const projectScheme: GitLabCredentialEnvelopeScheme =
      GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME;
    const onlySchemeChanged = {
      ciphertext,
      scheme: projectScheme,
      aad: JSON.stringify({ ...parsedAad, scheme: projectScheme }),
    };

    await expect(crypto.decrypt(onlySchemeChanged)).resolves.toEqual({ status: 'unreadable' });
    await expect(crypto.auditDecrypt(onlySchemeChanged)).resolves.toEqual({
      status: 'decrypt_failed',
    });
    expect(reads).toEqual([]);
  });

  it('maps a missing binding, refused identity, and outage to a non-verdict status', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const input = { ciphertext: await kms.seal('glpat-kms', kmsAad(1)), scheme, aad: kmsAad(1) };

    const unbound = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: undefined });
    await expect(unbound.decrypt(input)).resolves.toEqual({ status: 'temporarily_unavailable' });
    await expect(unbound.auditDecrypt(input)).resolves.toEqual({ status: 'configuration_error' });

    const crypto = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });
    for (const status of [403, 503]) {
      kms.failWith(status);
      await expect(crypto.decrypt(input)).resolves.toEqual({ status: 'temporarily_unavailable' });
      await expect(crypto.auditDecrypt(input)).resolves.toEqual({ status: 'configuration_error' });
    }
    expect(reads).toEqual([]);
  });

  it('rejects GitLab OAuth, personal, and project RSA envelopes without reading STS', async () => {
    const keys = keyConfiguration();
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const crypto = new GitLabCredentialCrypto({
      ...keys.env,
      ...stsEnv(sts),
      KMS_GCP: kms.binding,
    });

    for (const legacyScheme of [
      GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
      GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
    ] as const) {
      const aad = JSON.stringify({ scheme: legacyScheme });
      const ciphertext = encryptKeyedEnvelope(
        'glpat-legacy',
        legacyScheme,
        { keyId: keys.keyId, publicKeyPem: keys.publicKey },
        aad
      );
      const input = { ciphertext, scheme: legacyScheme, aad };
      await expect(crypto.decrypt(input)).resolves.toEqual({ status: 'unreadable' });
      await expect(crypto.auditDecrypt(input)).resolves.toEqual({ status: 'invalid_envelope' });
    }
    await expect(crypto.auditKeyIdentity()).resolves.toEqual({ status: 'configuration_error' });
    expect(reads).toEqual([]);
    expect(kms.calls).toEqual([]);
  });
});

describe('GitLabCredentialCrypto KMS writer', () => {
  it('seals a refreshed token that the KMS reader opens with no RSA key', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const crypto = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });

    const encrypted = await sealOne(crypto, 'glpat-next', kmsAad(2));
    if (encrypted.status !== 'available') throw new Error('expected a sealed credential');

    expect(JSON.parse(encrypted.ciphertext)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    await expect(
      crypto.decrypt({ ciphertext: encrypted.ciphertext, scheme, aad: kmsAad(2) })
    ).resolves.toEqual({ status: 'available', token: 'glpat-next' });
    await expect(
      crypto.decrypt({ ciphertext: encrypted.ciphertext, scheme, aad: kmsAad(1) })
    ).resolves.toEqual({ status: 'unreadable' });
    expect(reads).toEqual([]);
  });

  it.each([403, 503])(
    'fails a KMS write closed on %s and never falls back to the RSA key',
    async status => {
      const keys = keyConfiguration();
      const kms = fakeKmsBinding();
      kms.failWith(status);
      const crypto = new GitLabCredentialCrypto({ ...keys.env, KMS_GCP: kms.binding });

      await expect(sealOne(crypto, 'glpat-next', kmsAad(2))).resolves.toEqual({
        status: 'temporarily_unavailable',
      });
    }
  );

  it('wraps every DEK at prepare time so sealing makes no Cloud KMS call', async () => {
    const kms = fakeKmsBinding();
    const crypto = new GitLabCredentialCrypto({ KMS_GCP: kms.binding });

    const prepared = await crypto.prepareSeals({
      scheme,
      aads: { access: kmsAad(2), refresh: `${kmsAad(2)}:refresh` },
    });
    if (prepared.status !== 'available') throw new Error('expected prepared seals');
    expect(kms.calls).toHaveLength(2);
    await prepared.seals.seal('access', 'glpat-next');
    prepared.seals.wipe();

    expect(kms.calls).toHaveLength(2);
    await expect(prepared.seals.seal('refresh', 'too-late')).rejects.toThrow();
  });

  it('keeps the RSA writer where the KMS binding is absent', async () => {
    const keys = keyConfiguration();
    const crypto = new GitLabCredentialCrypto(keys.env);

    const encrypted = await sealOne(crypto, 'glpat-rsa', kmsAad(2));
    if (encrypted.status !== 'available') throw new Error('expected an RSA envelope');

    expect(JSON.parse(encrypted.ciphertext)).toMatchObject({ scheme, keyId: 'active' });
  });
});

describe('GitLabCredentialCrypto', () => {
  it('returns only the active key ID and derived public-key fingerprint for audit preflight', async () => {
    const keys = keyConfiguration();
    const expectedFingerprint = createHash('sha256')
      .update(createPublicKey(keys.publicKey).export({ type: 'spki', format: 'der' }))
      .digest('hex');

    const result = await new GitLabCredentialCrypto(keys.env).auditKeyIdentity();

    expect(result).toEqual({
      status: 'available',
      keyId: 'active',
      publicKeySha256: expectedFingerprint,
    });
    expect(JSON.stringify(result)).not.toContain('BEGIN');
    expect(JSON.stringify(result)).not.toContain(Buffer.from(keys.privateKey).toString('base64'));
  });

  it('does not expose an identity when public and private audit keys do not match', async () => {
    const keys = keyConfiguration();
    const differentKeys = keyConfiguration();

    await expect(
      new GitLabCredentialCrypto({
        ...keys.env,
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY:
          differentKeys.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY,
      }).auditKeyIdentity()
    ).resolves.toEqual({ status: 'configuration_error' });
  });

  it('decrypts a GitLab PAT with the deployed platform credential keypair', async () => {
    const keys = keyConfiguration();
    const aad = buildGitLabPersonalAccessTokenAad({
      credentialId: 'credential-1',
      integrationId: 'integration-1',
      providerBaseUrl: 'https://gitlab.example.com',
      owner: { type: 'user', id: 'user-1' },
      authorizedByUserId: 'user-1',
      credentialVersion: 1,
    });
    const ciphertext = encryptKeyedEnvelope(
      'glpat-secret',
      GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
      { keyId: keys.keyId, publicKeyPem: keys.publicKey },
      aad
    );

    await expect(
      new GitLabCredentialCrypto(keys.env).decrypt({
        ciphertext,
        scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        aad,
      })
    ).resolves.toEqual({ status: 'available', token: 'glpat-secret' });
  });

  it('seals a refreshed GitLab token for the active platform credential key', async () => {
    const keys = keyConfiguration();
    const aad = buildGitLabPersonalAccessTokenAad({
      credentialId: 'credential-1',
      integrationId: 'integration-1',
      providerBaseUrl: 'https://gitlab.example.com',
      owner: { type: 'user', id: 'user-1' },
      authorizedByUserId: 'user-1',
      credentialVersion: 2,
    });
    const crypto = new GitLabCredentialCrypto(keys.env);

    const encrypted = await sealOne(
      crypto,
      'refreshed-secret',
      aad,
      GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME
    );
    expect(encrypted.status).toBe('available');
    if (encrypted.status !== 'available') throw new Error('expected encrypted credential');
    await expect(
      crypto.decrypt({
        ciphertext: encrypted.ciphertext,
        scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        aad,
      })
    ).resolves.toEqual({ status: 'available', token: 'refreshed-secret' });
  });

  it('classifies audit failures without returning persisted ciphertext', async () => {
    const keys = keyConfiguration();
    const crypto = new GitLabCredentialCrypto(keys.env);

    await expect(
      crypto.auditDecrypt({
        ciphertext: '{',
        scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        aad: 'expected-aad',
      })
    ).resolves.toEqual({ status: 'invalid_envelope' });

    const encrypted = await sealOne(
      crypto,
      'secret-value',
      'original-aad',
      GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME
    );
    expect(encrypted.status).toBe('available');
    if (encrypted.status !== 'available') throw new Error('expected encrypted credential');
    await expect(
      crypto.auditDecrypt({
        ciphertext: encrypted.ciphertext,
        scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        aad: 'different-aad',
      })
    ).resolves.toEqual({ status: 'decrypt_failed' });
  });
});

describe('GitLabCredentialCrypto KMS DEK cache', () => {
  it('reuses an unwrapped DEK across decrypt reads while auditDecrypt verifies live', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const ciphertext = await kms.seal('glpat-kms', kmsAad(1));
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;
    const crypto = () => new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });
    const decrypt = () =>
      crypto().decrypt({ ciphertext, credentialId: 'credential-1', scheme, aad: kmsAad(1) });

    await expect(decrypt()).resolves.toEqual({ status: 'available', token: 'glpat-kms' });
    await expect(decrypt()).resolves.toEqual({ status: 'available', token: 'glpat-kms' });
    expect(decrypts()).toBe(1);

    await expect(crypto().auditDecrypt({ ciphertext, scheme, aad: kmsAad(1) })).resolves.toEqual({
      status: 'available',
      token: 'glpat-kms',
    });
    expect(decrypts()).toBe(2);

    invalidateGitTokenKmsDekCacheScope(gitTokenKmsDekCacheScope('gitlab', 'credential-1'));
    await expect(decrypt()).resolves.toEqual({ status: 'available', token: 'glpat-kms' });
    expect(decrypts()).toBe(3);
    expect(reads).toEqual([]);
  });

  it('still refuses a tampered envelope on a warm DEK cache without another Cloud KMS call', async () => {
    const kms = fakeKmsBinding();
    const { sts } = forbiddenSts();
    const aad = kmsAad(1);
    const ciphertext = await kms.seal('glpat-kms', aad);
    const crypto = new GitLabCredentialCrypto({ ...stsEnv(sts), KMS_GCP: kms.binding });
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

    await expect(
      crypto.decrypt({ ciphertext, credentialId: 'credential-1', scheme, aad })
    ).resolves.toEqual({ status: 'available', token: 'glpat-kms' });
    expect(decrypts()).toBe(1);

    await expect(
      crypto.decrypt({
        ciphertext: tamperKmsEnvelope(ciphertext),
        credentialId: 'credential-1',
        scheme,
        aad,
      })
    ).resolves.toEqual({ status: 'unreadable' });
    expect(decrypts()).toBe(1);
  });
});
