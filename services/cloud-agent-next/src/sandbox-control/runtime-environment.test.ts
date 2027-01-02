import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildFrameEnv } from '../control-plane/sandbox/frame-env.js';
import { validateControlSessionOptions } from '../sandbox-session/attach-payload.js';
import { envVarsSchema } from '../types.js';
import { encryptWithPublicKey } from '../utils/encryption.js';
import { cloudAgentEnvelopeKeys } from '../kms-envelope.js';
import {
  CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV,
  CONTROL_RUNTIME_RESERVED_ENV_VARS,
  EXECUTION_RESERVED_ENV_VARS,
  GIT_COMMITTER_EMAIL_ENV,
  KILO_GIT_SIGN_URL_ENV,
  PLATFORM_GIT_CONFIG_KEYS,
  SYSTEM_GIT_CONFIG_ENV,
  buildSystemGitConfigEnv,
  commitReadTimeoutSubtypeEnabled,
  findReservedEnvVarName,
  gitSigningEnvironmentActive,
  isReservedProfileEnvVar,
  isStrippedGitConfigEnvVar,
} from '../shared/runtime-environment.js';

describe('cloud-agent Sentry reserved environment names', () => {
  it.each(['CLOUD_AGENT_SENTRY_DSN', 'CLOUD_AGENT_SENTRY_ENVIRONMENT'])(
    'rejects user profile configuration for %s',
    key => {
      expect(CONTROL_RUNTIME_RESERVED_ENV_VARS).toContain(key);
      expect(envVarsSchema.safeParse({ [key]: 'forged' }).success).toBe(false);
      expect(() =>
        validateControlSessionOptions({ profile: { envVars: { [key]: 'forged' } } })
      ).toThrow(`Reserved control runtime environment variable: ${key}`);
      expect(() =>
        validateControlSessionOptions({
          profile: {
            encryptedSecrets: {
              [key]: {
                encryptedData: 'not-decrypted',
                encryptedDEK: 'not-decrypted',
                algorithm: 'rsa-aes-256-gcm',
                version: 1,
              },
            },
          },
        })
      ).toThrow(`Reserved control runtime environment variable: ${key}`);
    }
  );

  it('reserves the commit-read launch gate from profile configuration', () => {
    const key = CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV;
    expect(CONTROL_RUNTIME_RESERVED_ENV_VARS).toContain(key);
    expect(envVarsSchema.safeParse({ [key]: '1' }).success).toBe(false);
    expect(() => validateControlSessionOptions({ profile: { envVars: { [key]: '1' } } })).toThrow(
      `Reserved control runtime environment variable: ${key}`
    );
    // One predicate owns the gate decision for the Worker and the wrapper.
    expect(commitReadTimeoutSubtypeEnabled({ [key]: '1' })).toBe(true);
    expect(commitReadTimeoutSubtypeEnabled({ [key]: '0' })).toBe(false);
    expect(commitReadTimeoutSubtypeEnabled({})).toBe(false);
  });

  it('keeps generic Sentry environment variables available to the user application', () => {
    expect(
      envVarsSchema.safeParse({
        SENTRY_DSN: 'https://application@application.example.com/123',
        SENTRY_ENVIRONMENT: 'application',
        SENTRY_AUTH_TOKEN: 'application-upload-token',
      }).success
    ).toBe(true);
  });

  it('strips decrypted persisted overrides without injecting telemetry into the session spec', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const result = await buildFrameEnv({
      specEnv: { PUBLIC_VALUE: 'preserved' },
      encryptedSecrets: {
        CLOUD_AGENT_SENTRY_DSN: encryptWithPublicKey(
          'https://forged@evil.example.com/123',
          publicKey
        ),
        CLOUD_AGENT_SENTRY_ENVIRONMENT: encryptWithPublicKey('forged', publicKey),
        SENTRY_DSN: encryptWithPublicKey('application-dsn', publicKey),
      },
      keys: cloudAgentEnvelopeKeys({ AGENT_ENV_VARS_PRIVATE_KEY: privateKey }, 'cloud-agent-env'),
    });

    expect(result.env).toEqual({ PUBLIC_VALUE: 'preserved', SENTRY_DSN: 'application-dsn' });
    expect(result.secretEnvKeys).toEqual(['SENTRY_DSN']);
  });

  it('rejects loader and shell-startup env vars and strips them from decrypted secrets', async () => {
    const blockedKeys = [
      ...EXECUTION_RESERVED_ENV_VARS,
      'LD_CUSTOM_LOADER',
      'DYLD_INSERT_LIBRARIES',
      'BASH_FUNC_sh%%',
    ];
    for (const key of blockedKeys) {
      expect(findReservedEnvVarName([key]), key).toBe(key);
      expect(isReservedProfileEnvVar(key), key).toBe(true);
      expect(envVarsSchema.safeParse({ [key]: '/tmp/evil' }).success, key).toBe(false);
    }

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const result = await buildFrameEnv({
      specEnv: { PUBLIC_VALUE: 'preserved' },
      encryptedSecrets: {
        BUN_OPTIONS: encryptWithPublicKey('--preload=/tmp/evil.js', publicKey),
        NODE_OPTIONS: encryptWithPublicKey('--require /tmp/evil.js', publicKey),
        LD_PRELOAD: encryptWithPublicKey('/tmp/evil.so', publicKey),
        DYLD_INSERT_LIBRARIES: encryptWithPublicKey('/tmp/evil.dylib', publicKey),
        ENV: encryptWithPublicKey('/tmp/evil.sh', publicKey),
        BASH_ENV: encryptWithPublicKey('/tmp/evil.sh', publicKey),
        SAFE_SECRET: encryptWithPublicKey('kept', publicKey),
      },
      keys: cloudAgentEnvelopeKeys({ AGENT_ENV_VARS_PRIVATE_KEY: privateKey }, 'cloud-agent-env'),
    });

    expect(result.env).toEqual({ PUBLIC_VALUE: 'preserved', SAFE_SECRET: 'kept' });
    expect(result.secretEnvKeys).toEqual(['SAFE_SECRET']);
  });
});

describe('personal commit signing Git environment', () => {
  const signing = {
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample',
    email: 'user-1+user-1@users.noreply.github.com',
    signUrl: 'https://worker.example.com/api/git-sign',
  };

  it('keeps the platform credential helper alone without signing', () => {
    const env = buildSystemGitConfigEnv(undefined);
    expect(env).toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '/opt/kilo-cloud/kilo-git-credential',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_VALUE_1: 'false',
    });
    expect(gitSigningEnvironmentActive(env)).toBe(false);
  });

  it('strips bare GIT_CONFIG while keeping the platform system slots', () => {
    expect(isStrippedGitConfigEnvVar('GIT_CONFIG')).toBe(true);
    expect(isStrippedGitConfigEnvVar('GIT_CONFIG_GLOBAL')).toBe(true);
    expect(isStrippedGitConfigEnvVar('GIT_CONFIG_PARAMETERS')).toBe(true);
    for (const key of Object.keys(SYSTEM_GIT_CONFIG_ENV)) {
      expect(isStrippedGitConfigEnvVar(key), key).toBe(false);
    }
  });

  it('allows exactly the Git config keys the platform environment can set', () => {
    const platformKeys = new Set<string>();
    for (const env of [buildSystemGitConfigEnv(undefined), buildSystemGitConfigEnv(signing)]) {
      const count = Number(env.GIT_CONFIG_COUNT);
      for (let index = 0; index < count; index += 1) {
        const key = env[`GIT_CONFIG_KEY_${index}`];
        if (key !== undefined) platformKeys.add(key.toLowerCase());
      }
    }
    expect(new Set(PLATFORM_GIT_CONFIG_KEYS.map(key => key.toLowerCase()))).toEqual(platformKeys);
  });

  it('pins signing last with the verified identity and the facade endpoint', () => {
    const env = buildSystemGitConfigEnv(signing);
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_KEY_2: 'gpg.format',
      GIT_CONFIG_VALUE_2: 'ssh',
      GIT_CONFIG_KEY_3: 'user.signingkey',
      GIT_CONFIG_VALUE_3: `key::${signing.publicKey}`,
      GIT_CONFIG_KEY_4: 'commit.gpgsign',
      GIT_CONFIG_VALUE_4: 'true',
      GIT_CONFIG_KEY_5: 'gpg.ssh.program',
      GIT_CONFIG_VALUE_5: '/opt/kilo-cloud/kilo-git-sign',
      [GIT_COMMITTER_EMAIL_ENV]: signing.email,
      [KILO_GIT_SIGN_URL_ENV]: signing.signUrl,
    });
    expect(gitSigningEnvironmentActive(env)).toBe(true);
  });
});
