import { describe, expect, it } from 'vitest';
import { SecretsBroker } from '../../src/broker';
import { policyIndex } from '../../src/policy';
import { bundleFolder } from '../../src/policy/schema';
import { config, env } from './test-env';

// The shipped `uts` policy (services/sts/policy/uts.yaml): the UTS mint Worker's runtime secrets,
// exactly the names services/uts/src/secrets.ts reads, in staging and production only.
const UTS_SECRETS = [
  'DEVICE_USER_CODE_KEY',
  'SIGNIN_EMAIL_HASH_KEY',
  'SIGNIN_GITHUB_CLIENT_SECRET',
  'SIGNIN_GOOGLE_CLIENT_SECRET',
  'SIGNIN_GITLAB_CLIENT_SECRET',
  'SIGNIN_DISCORD_CLIENT_SECRET',
  'SIGNIN_LINKEDIN_CLIENT_SECRET',
  'SIGNIN_APPLE_PRIVATE_KEY',
  'SIGNIN_OPENAI_CLIENT_SECRET',
  'SIGNIN_ANACONDA_CLIENT_SECRET',
  'SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY',
  'SIGNIN_WORKOS_API_KEY',
  'UTS_MAILGUN_SENDING_KEY',
  'UTS_TURNSTILE_SECRET_KEY',
  'ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY',
];
const RUNTIME_PEPPER = 'UTS_RUNTIME_DELEGATION_PEPPER';

/** The ExecutionContext a SecretsBroker binding with `props: { caller }` gives the entrypoint. */
function bindingContext(caller: string, pending: Promise<unknown>[]): ExecutionContext {
  const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
    props: { caller },
    waitUntil: promise => {
      pending.push(promise);
    },
    passThroughOnException: () => undefined,
  };
  return ctx as ExecutionContext;
}

const ROTATION_SECRETS = [
  'UTS_HYPERDRIVE_SWITCH_TOKEN',
  'UTS_DB_LOGIN_SEED_APP_A',
  'UTS_DB_LOGIN_SEED_APP_B',
  'UTS_DB_LOGIN_SEED_PAT_A',
  'UTS_DB_LOGIN_SEED_PAT_B',
  'UTS_DB_LOGIN_SEED_READER_A',
  'UTS_DB_LOGIN_SEED_READER_B',
];

it('allows only the login rotation caller to read its scoped production bundle', () => {
  const rotation = policyIndex.get('production', 'uts-login-rotation');
  if (rotation === null) throw new Error('expected a login rotation policy');
  expect(rotation.identity).toEqual({ kind: 'worker-binding' });
  expect(rotation.audiences).toEqual([]);
  expect(rotation.scopes).toEqual([]);
  expect(rotation.secrets).toEqual(ROTATION_SECRETS);
  expect(bundleFolder(rotation)).toEqual({
    root: '/workloads',
    path: '/workloads/uts-login-rotation',
  });
  for (const policy of policyIndex.forEnvironment('production')) {
    if (policy.workload === rotation.workload) continue;
    const granted = [
      ...policy.secrets,
      ...Object.values(policy.environmentGrants).flatMap(grant => grant?.secrets ?? []),
    ];
    expect(
      granted.filter(name => ROTATION_SECRETS.includes(name)),
      policy.workload
    ).toEqual([]);
  }
});

describe('the uts policy', () => {
  it.each(['staging', 'production'] as const)(
    'grants exactly the UTS runtime secrets over a worker binding in %s, from /workloads/uts',
    environment => {
      const policy = policyIndex.get(environment, 'uts');
      const production = environment === 'production';
      expect(policy).toEqual({
        workload: 'uts',
        environments: ['staging', 'production'],
        identity: { kind: 'worker-binding' },
        secrets: production ? [...UTS_SECRETS, RUNTIME_PEPPER] : UTS_SECRETS,
        audiences: ['web'],
        scopes: production
          ? [
              'web:security-analysis.principal.resolve',
              'web:work-grant-link.validate',
              'web:bot-link.validate',
              'web:uts-sign-in.resolve',
              'web:uts-sign-in.create',
            ]
          : ['web:uts-sign-in.resolve', 'web:uts-sign-in.create'],
        dynamic: [],
        environmentGrants: {},
      });
      if (policy === null) throw new Error('expected the uts policy');
      expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: '/workloads/uts' });
    }
  );

  it('is a policy, not a registration', () => {
    expect(policyIndex.has('uts')).toBe(true);
    expect(policyIndex.registered()).not.toContain('uts');
  });

  it.each(['staging', 'production'] as const)(
    'grants no UTS secret to any other workload in %s',
    environment => {
      for (const policy of policyIndex.forEnvironment(environment)) {
        if (policy.workload === 'uts') continue;
        const granted = [
          ...policy.secrets,
          ...Object.values(policy.environmentGrants).flatMap(grant => grant?.secrets ?? []),
        ];
        expect(
          granted.filter(name => name === RUNTIME_PEPPER || UTS_SECRETS.includes(name)),
          policy.workload
        ).toEqual([]);
      }
    }
  );

  it.each(['uts-staging', 'uts-local', 'uts-test'])(
    'has no policy for the other UTS deployment name %s',
    name => {
      expect(policyIndex.has(name)).toBe(false);
    }
  );

  it('refuses the other UTS deployment names', async () => {
    expect(config.environment).toBe('staging');
    const pending: Promise<unknown>[] = [];
    const bundle = (caller: string) =>
      new SecretsBroker(bindingContext(caller, pending), env).getBundle({});
    for (const caller of ['uts-staging', 'uts-local', 'uts-test']) {
      expect(await bundle(caller), caller).toEqual({
        status: 'denied',
        reason: 'unknown_workload',
      });
    }
    await Promise.all(pending);
  });
});
