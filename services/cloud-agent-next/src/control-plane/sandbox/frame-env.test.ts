import { generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { BITBUCKET_REVIEW_TARGET_ENV } from '../../shared/bitbucket-review-target.js';
import { encryptWithPublicKey } from '../../utils/encryption.js';
import { buildFrameEnv } from './frame-env.js';

let publicKey: string;
let privateKey: string;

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
  it('returns the same env and no secret keys when there are no secrets', () => {
    const specEnv = { PLAIN: 'value', KILOCODE_TOKEN: 'grant-token' };
    const result = buildFrameEnv({ specEnv, encryptedSecrets: undefined, privateKey });
    expect(result.env).toEqual(specEnv);
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('overlays a secret over plaintext of the same key', () => {
    const result = buildFrameEnv({
      specEnv: { DATABASE_URL: 'plaintext', KEEP: 'kept' },
      encryptedSecrets: { DATABASE_URL: secret('encrypted-value') },
      privateKey,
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
  ])('restores the issued %s the spec already carried over a same-named secret', key => {
    const result = buildFrameEnv({
      specEnv: { [key]: 'grant-value' },
      encryptedSecrets: { [key]: secret('secret-value') },
      privateKey,
    });
    expect(result.env?.[key]).toBe('grant-value');
    // The grant value survived, not the decrypted secret, so nothing to redact.
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('restores the grant GLAB_SEND_TELEMETRY over a same-named secret', () => {
    const result = buildFrameEnv({
      specEnv: { GLAB_SEND_TELEMETRY: 'false' },
      encryptedSecrets: { GLAB_SEND_TELEMETRY: secret('true') },
      privateKey,
    });
    expect(result.env?.GLAB_SEND_TELEMETRY).toBe('false');
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('keeps a GLAB_SEND_TELEMETRY the grant did not project', () => {
    const result = buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { GLAB_SEND_TELEMETRY: secret('true') },
      privateKey,
    });
    expect(result.env?.GLAB_SEND_TELEMETRY).toBe('true');
    expect(result.secretEnvKeys).toEqual(['GLAB_SEND_TELEMETRY']);
  });

  it('keeps a plaintext GH_TOKEN the grant left in place when a different secret overlays', () => {
    const result = buildFrameEnv({
      specEnv: { GH_TOKEN: 'grant-gh', GITHUB_TOKEN: 'grant-gh' },
      encryptedSecrets: { DATABASE_URL: secret('db') },
      privateKey,
    });
    expect(result.env?.GH_TOKEN).toBe('grant-gh');
    expect(result.env?.GITHUB_TOKEN).toBe('grant-gh');
    expect(result.secretEnvKeys).toEqual(['DATABASE_URL']);
  });

  it('deletes an org id a secret added when the spec did not carry it', () => {
    const result = buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { KILOCODE_ORGANIZATION_ID: secret('org-from-secret') },
      privateKey,
    });
    expect(Object.hasOwn(result.env ?? {}, 'KILOCODE_ORGANIZATION_ID')).toBe(false);
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('keeps a contained spec org id, including a value the grant did not touch', () => {
    const result = buildFrameEnv({
      specEnv: { KILOCODE_ORGANIZATION_ID: 'org-from-grant' },
      encryptedSecrets: { KILOCODE_ORGANIZATION_ID: secret('org-from-secret') },
      privateKey,
    });
    expect(result.env?.KILOCODE_ORGANIZATION_ID).toBe('org-from-grant');
  });

  it.each(['SANDBOX_CONTROL_CREDENTIAL', BITBUCKET_REVIEW_TARGET_ENV])(
    'deletes a platform-owned %s that a secret added',
    key => {
      const result = buildFrameEnv({
        specEnv: {},
        encryptedSecrets: { [key]: secret('forged') },
        privateKey,
      });
      expect(Object.hasOwn(result.env ?? {}, key)).toBe(false);
      expect(result.secretEnvKeys).toEqual([]);
    }
  );

  it('omits a session-identity name the spec did not carry', () => {
    const result = buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { SESSION_HOME: secret('/tmp/other-home') },
      privateKey,
    });
    expect(Object.hasOwn(result.env ?? {}, 'SESSION_HOME')).toBe(false);
    expect(result.secretEnvKeys).toEqual([]);
  });

  it('keeps a session-identity name the pre-overlay spec already carried', () => {
    const result = buildFrameEnv({
      specEnv: { SESSION_HOME: '/home/session' },
      encryptedSecrets: { SESSION_HOME: secret('/tmp/other-home') },
      privateKey,
    });
    expect(Object.hasOwn(result.env ?? {}, 'SESSION_HOME')).toBe(true);
    expect(result.secretEnvKeys).toEqual(['SESSION_HOME']);
  });

  it('keeps a secret name the grant did not issue and the spec did not carry', () => {
    const result = buildFrameEnv({
      specEnv: {},
      encryptedSecrets: { GH_TOKEN: secret('user-gh') },
      privateKey,
    });
    expect(result.env?.GH_TOKEN).toBe('user-gh');
  });

  it('throws when secrets are present and no private key is configured', () => {
    expect(() =>
      buildFrameEnv({
        specEnv: {},
        encryptedSecrets: { DATABASE_URL: secret('value') },
        privateKey: undefined,
      })
    ).toThrow(/Private key is required/);
  });
});
