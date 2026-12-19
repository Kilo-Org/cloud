import { generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildAgentEnvVarAad, EncryptionConfigurationError } from '@kilocode/encryption';
import { BITBUCKET_REVIEW_TARGET_ENV } from '../../shared/bitbucket-review-target.js';
import { encryptWithPublicKey } from '../../utils/encryption.js';
import { cloudAgentEnvelopeKeys } from '../../kms-envelope.js';
import { fakeKmsBinding } from '../../../test/helpers/fake-kms.js';
import { buildFrameEnv } from './frame-env.js';

let publicKey: string;
let privateKey: string;
const keys = cloudAgentEnvelopeKeys({}, 'cloud-agent-env', () => privateKey);

beforeAll(() => {
  ({ publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }));
});

function secret(value: string) {
  return encryptWithPublicKey(value, publicKey);
}

describe('buildFrameEnv', () => {
  it('returns the same env and no secret keys when there are no secrets', async () => {
    const specEnv = { PLAIN: 'value', KILOCODE_TOKEN: 'grant-token' };
    const result = await buildFrameEnv({ specEnv, encryptedSecrets: undefined, keys });
    expect(result.env).toEqual(specEnv);
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('overlays a secret over plaintext of the same key', async () => {
    const result = await buildFrameEnv({
      specEnv: { DATABASE_URL: 'plaintext', KEEP: 'kept' },
      encryptedSecrets: { DATABASE_URL: secret('encrypted-value') },
      keys,
    });
    expect(result.env).toEqual({ DATABASE_URL: 'encrypted-value', KEEP: 'kept' });
    expect(result.secretEnvKeys).toEqual(['DATABASE_URL']);
  });

  it.each([
    'KILOCODE_TOKEN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GITLAB_TOKEN',
    'GLAB_IS_OAUTH2',
    'GITLAB_HOST',
    'GITLAB_SUBFOLDER',
    'BITBUCKET_TOKEN',
    'KILO_BITBUCKET_WORKSPACE_SLUG',
    'KILO_BITBUCKET_REPOSITORY_SLUG',
    'KILO_BITBUCKET_WORKSPACE_UUID',
    'KILO_BITBUCKET_REPOSITORY_UUID',
    BITBUCKET_REVIEW_TARGET_ENV,
  ])('restores the issued %s the spec already carried over a same-named secret', async key => {
    const result = await buildFrameEnv({
      specEnv: { [key]: 'grant-value' },
      encryptedSecrets: { [key]: secret('secret-value') },
      keys,
    });
    expect(result.env?.[key]).toBe('grant-value');
    // The grant value survived, not the decrypted secret, so nothing to redact.
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('restores the grant GLAB_SEND_TELEMETRY over a same-named secret', async () => {
    const result = await buildFrameEnv({
      specEnv: { GLAB_SEND_TELEMETRY: 'false' },
      encryptedSecrets: { GLAB_SEND_TELEMETRY: secret('true') },
      keys,
    });
    expect(result.env?.GLAB_SEND_TELEMETRY).toBe('false');
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('keeps a GLAB_SEND_TELEMETRY the grant did not project', async () => {
    const result = await buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { GLAB_SEND_TELEMETRY: secret('true') },
      keys,
    });
    expect(result.env?.GLAB_SEND_TELEMETRY).toBe('true');
    expect(result.secretEnvKeys).toEqual(['GLAB_SEND_TELEMETRY']);
  });

  it('keeps a plaintext GH_TOKEN the grant left in place when a different secret overlays', async () => {
    const result = await buildFrameEnv({
      specEnv: { GH_TOKEN: 'grant-gh', GITHUB_TOKEN: 'grant-gh' },
      encryptedSecrets: { DATABASE_URL: secret('db') },
      keys,
    });
    expect(result.env?.GH_TOKEN).toBe('grant-gh');
    expect(result.env?.GITHUB_TOKEN).toBe('grant-gh');
    expect(result.secretEnvKeys).toEqual(['DATABASE_URL']);
  });

  it('deletes an org id a secret added when the spec did not carry it', async () => {
    const result = await buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { KILOCODE_ORGANIZATION_ID: secret('org-from-secret') },
      keys,
    });
    expect(Object.hasOwn(result.env ?? {}, 'KILOCODE_ORGANIZATION_ID')).toBe(false);
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('keeps a contained spec org id, including a value the grant did not touch', async () => {
    const result = await buildFrameEnv({
      specEnv: { KILOCODE_ORGANIZATION_ID: 'org-from-grant' },
      encryptedSecrets: { KILOCODE_ORGANIZATION_ID: secret('org-from-secret') },
      keys,
    });
    expect(result.env?.KILOCODE_ORGANIZATION_ID).toBe('org-from-grant');
  });

  it.each(['SANDBOX_CONTROL_CREDENTIAL', BITBUCKET_REVIEW_TARGET_ENV])(
    'deletes a platform-owned %s that a secret added',
    async key => {
      const result = await buildFrameEnv({
        specEnv: {},
        encryptedSecrets: { [key]: secret('forged') },
        keys,
      });
      expect(Object.hasOwn(result.env ?? {}, key)).toBe(false);
      expect(result.secretEnvKeys).toEqual([]);
    }
  );

  it('omits a session-identity name the spec did not carry', async () => {
    const result = await buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { SESSION_HOME: secret('/tmp/other-home') },
      keys,
    });
    expect(Object.hasOwn(result.env ?? {}, 'SESSION_HOME')).toBe(false);
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('keeps a session-identity name the pre-overlay spec already carried', async () => {
    const result = await buildFrameEnv({
      specEnv: { SESSION_HOME: '/home/session' },
      encryptedSecrets: { SESSION_HOME: secret('/tmp/other-home') },
      keys,
    });
    expect(Object.hasOwn(result.env ?? {}, 'SESSION_HOME')).toBe(true);
    expect(result.secretEnvKeys).toEqual(['SESSION_HOME']);
  });

  it('keeps a secret name the grant did not issue and the spec did not carry', async () => {
    const result = await buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { GH_TOKEN: secret('user-gh') },
      keys,
    });
    expect(result.env?.GH_TOKEN).toBe('user-gh');
  });

  it('throws when a legacy secret is present and no private key is configured', async () => {
    await expect(
      buildFrameEnv({
        specEnv: {},
        encryptedSecrets: { DATABASE_URL: secret('value') },
        keys: cloudAgentEnvelopeKeys({}, 'cloud-agent-env', () => undefined),
      })
    ).rejects.toThrow(EncryptionConfigurationError);
  });

  it('opens a KMS secret with its row AAD and never reads the legacy key', async () => {
    const kms = fakeKmsBinding();
    const aad = buildAgentEnvVarAad(
      { type: 'organization', id: '11111111-1111-4111-8111-111111111111' },
      'DATABASE_URL'
    );
    const envelope = await kms.seal('cloud-agent-env', 'kms-value', aad);
    const result = await buildFrameEnv({
      specEnv: { KEEP: 'kept' },
      encryptedSecrets: { DATABASE_URL: { ...envelope, aad } },
      keys: cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env', () => {
        throw new Error('the legacy key must not be read for a KMS secret');
      }),
    });
    expect(result.env).toEqual({ DATABASE_URL: 'kms-value', KEEP: 'kept' });
    expect(result.secretEnvKeys).toEqual(['DATABASE_URL']);
  });
});
