import { describe, expect, it } from 'vitest';
import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_STS_BROKER_HMAC_KEY,
} from '@kilocode/secrets-client/testing';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';
import {
  BINDINGS,
  readGitTokenServiceSecret,
  stsBrokerProof,
  type GitTokenServiceSecretName,
} from './secrets';

const NAMES: GitTokenServiceSecretName[] = [
  'NEXTAUTH_SECRET',
  'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
  'BITBUCKET_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_LITE_APP_PRIVATE_KEY',
  'GITHUB_APP_CLIENT_SECRET',
  'GITLAB_CLIENT_SECRET',
];

describe('worker secret contract', () => {
  it('serves its bindings from the shared contract', () => {
    expect(BINDINGS).toBe(WORKER_SECRET_CONTRACTS['git-token-service'].bindings);
  });

  it('selects the development caller only in development', () => {
    const env = { STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY };
    expect(stsBrokerProof({ ...env, WORKER_ENV: 'development' })).toMatchObject({
      caller: 'git-token-service-dev',
      environment: 'development',
    });
    for (const workerEnv of ['production', 'staging', undefined]) {
      expect(stsBrokerProof({ ...env, WORKER_ENV: workerEnv })).toMatchObject({
        caller: 'git-token-service',
        environment: 'production',
      });
    }
  });
});

describe('readGitTokenServiceSecret', () => {
  it('enforces the shared STS secret reader contract', async () => {
    await assertStsSecretReaderContract({
      workload: 'git-token-service',
      names: NAMES,
      missingName: 'NEXTAUTH_SECRET',
      readSecret: readGitTokenServiceSecret,
      buildEnv: sts => ({ STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: sts }),
      noStsEnv: {
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        NEXTAUTH_SECRET: 'unused-dev-value',
      },
    });
  });

  it.each(NAMES)('reads %s from the existing dev binding without calling STS', async name => {
    const sts = makeBundleBinding(
      makeOkBundle('git-token-service', { NEXTAUTH_SECRET: 'bundle-nextauth' })
    );
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
      GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
      WORKER_ENV: 'development',
      [name]: { get: async () => 'dev-value' },
      STS: sts.binding,
    };
    expect(await readGitTokenServiceSecret(env, name)).toBe('dev-value');
    expect(sts.getCalls()).toBe(0);
  });

  it('ignores the dev binding flag in production', async () => {
    const sts = makeBundleBinding(
      makeOkBundle('git-token-service', { NEXTAUTH_SECRET: 'bundle-nextauth' })
    );
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
      WORKER_ENV: 'production',
      GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
      NEXTAUTH_SECRET: 'unused-dev-value',
      STS: sts.binding,
    };
    expect(await readGitTokenServiceSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
  });
});
