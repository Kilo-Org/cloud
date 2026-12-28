import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import {
  classifyEnvelope,
  decryptKeyedEnvelope,
  encryptKeyedEnvelope,
  parseKeyedEnvelope,
} from '@kilocode/encryption';
import type {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
} from '@kilocode/worker-utils/gitlab-credential';
import {
  decryptGitTokenKmsEnvelope,
  gitTokenKmsDekCacheScope,
  gitTokenKmsDekCacheStoreFor,
  prepareGitTokenKmsSeals,
} from './kms-envelope.js';
import { readDevRsaPrivateKey, type DevRsaPrivateKeyEnv } from './secrets';

export type GitLabCredentialCryptoEnv = DevRsaPrivateKeyEnv & {
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID?: string;
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY?: string;
};

export type GitLabCredentialEnvelopeScheme =
  | typeof GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME
  | typeof GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME
  | typeof GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME;

export type GitLabCredentialDecryptionResult =
  | { status: 'available'; token: string }
  | { status: 'temporarily_unavailable' }
  | { status: 'unreadable' };

/**
 * One seal per credential kind for a single write, prepared before the provider
 * exchange. `seal` runs with no network call; `aads` is the row identity each kind is
 * bound to; `wipe` zeroes every unused DEK and belongs in a `finally`.
 */
export type GitLabCredentialSeals = {
  readonly aads: Readonly<Record<string, string>>;
  seal(kind: string, plaintext: string): Promise<string>;
  wipe(): void;
};

export type GitLabCredentialAuditDecryptionResult =
  | { status: 'available'; token: string }
  | { status: 'configuration_error' }
  | { status: 'invalid_envelope' }
  | { status: 'unknown_key' }
  | { status: 'decrypt_failed' };

export class GitLabCredentialCrypto {
  constructor(private env: GitLabCredentialCryptoEnv) {}

  async auditKeyIdentity(): Promise<
    | { status: 'available'; keyId: string; publicKeySha256: string }
    | { status: 'configuration_error' }
  > {
    const key = await this.loadActiveKey();
    if (key.status !== 'available') return { status: 'configuration_error' };
    return {
      status: 'available',
      keyId: key.keyId,
      publicKeySha256: key.publicKeySha256,
    };
  }

  /**
   * Prepares the seals for one write before the caller spends a rotating provider
   * refresh token. With the production binding every DEK is wrapped under `scm-oauth`
   * now, without loading the RSA key; each AAD embeds the scheme, so a KMS row stays
   * bound to its credential type. A KMS failure never falls back to RSA. Without the
   * binding the RSA writer runs.
   */
  async prepareSeals(input: {
    scheme: GitLabCredentialEnvelopeScheme;
    aads: Readonly<Record<string, string>>;
  }): Promise<
    { status: 'available'; seals: GitLabCredentialSeals } | { status: 'temporarily_unavailable' }
  > {
    const { aads, scheme } = input;
    if (this.env.KMS_GCP) {
      const prepared = await prepareGitTokenKmsSeals(this.env, aads);
      if (prepared.status !== 'prepared') return { status: 'temporarily_unavailable' };
      return {
        status: 'available',
        seals: { aads, seal: prepared.seals.seal, wipe: prepared.seals.wipe },
      };
    }
    const key = await this.loadActiveKey();
    if (key.status !== 'available') return key;
    const publicKey = { keyId: key.keyId, publicKeyPem: key.publicKeyPem };
    return {
      status: 'available',
      seals: {
        aads,
        async seal(kind, plaintext) {
          const aad = aads[kind];
          if (aad === undefined) throw new Error('No prepared seal for this credential kind');
          return encryptKeyedEnvelope(plaintext, scheme, publicKey, aad);
        },
        wipe() {},
      },
    };
  }

  async decrypt(input: {
    ciphertext: string;
    scheme: GitLabCredentialEnvelopeScheme;
    aad: string;
    /** Row identity that owns the cached DEK, used to invalidate on refresh or revocation. */
    credentialId?: string;
  }): Promise<GitLabCredentialDecryptionResult> {
    // A `gcp-kms` envelope carries no per-credential scheme: `input.scheme` binds a
    // KMS row only through `input.aad`, whose GitLab builders embed the scheme. A row
    // sealed under one credential type's AAD fails under another's at Cloud KMS.
    if (classifyEnvelope(input.ciphertext) === 'gcp-kms') {
      const result = await decryptGitTokenKmsEnvelope(this.env, input.ciphertext, input.aad, {
        dekCacheStore: gitTokenKmsDekCacheStoreFor(
          input.credentialId === undefined
            ? 'gitlab:unscoped'
            : gitTokenKmsDekCacheScope('gitlab', input.credentialId)
        ),
      });
      if (result.status === 'available') return { status: 'available', token: result.plaintext };
      if (result.status === 'unreadable') return { status: 'unreadable' };
      return { status: 'temporarily_unavailable' };
    }
    if (this.env.KMS_GCP) return { status: 'unreadable' };

    const key = await this.loadActiveKey();
    if (key.status !== 'available') return key;

    try {
      const envelope = parseKeyedEnvelope(input.ciphertext, input.scheme);
      if (envelope.keyId !== key.keyId) return { status: 'unreadable' };
      return {
        status: 'available',
        token: decryptKeyedEnvelope(
          input.ciphertext,
          input.scheme,
          { active: { keyId: key.keyId, privateKeyPem: key.privateKeyPem } },
          input.aad
        ),
      };
    } catch {
      return { status: 'unreadable' };
    }
  }

  async auditDecrypt(input: {
    ciphertext: string;
    scheme: GitLabCredentialEnvelopeScheme;
    aad: string;
  }): Promise<GitLabCredentialAuditDecryptionResult> {
    if (classifyEnvelope(input.ciphertext) === 'gcp-kms') {
      // Audit reads stay intentionally uncached: verify live decryptability against
      // Cloud KMS so a disabled key version or revoked permission is observed now.
      const result = await decryptGitTokenKmsEnvelope(this.env, input.ciphertext, input.aad);
      if (result.status === 'available') return { status: 'available', token: result.plaintext };
      if (result.status === 'unreadable') return { status: 'decrypt_failed' };
      return { status: 'configuration_error' };
    }
    if (this.env.KMS_GCP) return { status: 'invalid_envelope' };

    const key = await this.loadActiveKey();
    if (key.status !== 'available') return { status: 'configuration_error' };

    let envelope: ReturnType<typeof parseKeyedEnvelope>;
    try {
      envelope = parseKeyedEnvelope(input.ciphertext, input.scheme);
    } catch {
      return { status: 'invalid_envelope' };
    }
    if (envelope.keyId !== key.keyId) return { status: 'unknown_key' };

    try {
      return {
        status: 'available',
        token: decryptKeyedEnvelope(
          input.ciphertext,
          input.scheme,
          { active: { keyId: key.keyId, privateKeyPem: key.privateKeyPem } },
          input.aad
        ),
      };
    } catch {
      return { status: 'decrypt_failed' };
    }
  }

  private async loadActiveKey(): Promise<
    | {
        status: 'available';
        keyId: string;
        publicKeyPem: string;
        privateKeyPem: string;
        publicKeySha256: string;
      }
    | { status: 'temporarily_unavailable' }
  > {
    const keyId = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
    const encodedPublicKey = this.env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY;
    let encodedPrivateKey: string;
    try {
      encodedPrivateKey = await readDevRsaPrivateKey(
        this.env,
        'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
      );
    } catch {
      return { status: 'temporarily_unavailable' };
    }
    if (!keyId || !encodedPublicKey || !encodedPrivateKey) {
      return { status: 'temporarily_unavailable' };
    }

    let publicKeyPem: string;
    let privateKeyPem: string;
    let configuredPublicKey: Buffer;
    try {
      publicKeyPem = Buffer.from(encodedPublicKey, 'base64').toString('utf8');
      privateKeyPem = Buffer.from(encodedPrivateKey, 'base64').toString('utf8');
      if (publicKeyPem.includes('PRIVATE KEY')) return { status: 'temporarily_unavailable' };

      const publicKey = createPublicKey(publicKeyPem);
      const privateKey = createPrivateKey(privateKeyPem);
      if (publicKey.asymmetricKeyType !== 'rsa' || privateKey.asymmetricKeyType !== 'rsa') {
        return { status: 'temporarily_unavailable' };
      }
      configuredPublicKey = publicKey.export({ type: 'spki', format: 'der' });
      const derivedPublicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
      if (!configuredPublicKey.equals(derivedPublicKey)) {
        return { status: 'temporarily_unavailable' };
      }
    } catch {
      return { status: 'temporarily_unavailable' };
    }

    return {
      status: 'available',
      keyId,
      publicKeyPem,
      privateKeyPem,
      publicKeySha256: createHash('sha256').update(configuredPublicKey).digest('hex'),
    };
  }
}
