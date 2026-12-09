import { describe, expect, it } from 'vitest';
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  sharedReferenceTargets,
  type FolderCopy,
} from '../../src/bundle/resolve';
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
const CLIENT_GEO_HASH_KEY = 'CLIENT_GEO_HASH_KEY';
/**
 * The production aliases this Worker reads instead of a second copy: each local name references
 * the one canonical row /shared holds, which the web app reads too.
 */
const UTS_ALIASES = {
  SIGNIN_OPENAI_CLIENT_SECRET: 'OPENAI_CLIENT_SECRET',
  SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'CLAUDE_FEDERATION_PRIVATE_KEY',
  UTS_MAILGUN_SENDING_KEY: 'MAILGUN_API_KEY',
  SIGNIN_WORKOS_API_KEY: 'WORKOS_API_KEY',
  SIGNIN_LINKEDIN_CLIENT_SECRET: 'LINKEDIN_CLIENT_SECRET',
} as const;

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
        secrets: production
          ? [...UTS_SECRETS, CLIENT_GEO_HASH_KEY, RUNTIME_PEPPER]
          : [...UTS_SECRETS, CLIENT_GEO_HASH_KEY],
        audiences: ['web'],
        scopes: production
          ? [
              'web:security-analysis.principal.resolve',
              'web:work-grant-link.validate',
              'web:bot-link.validate',
              'web:uts-sign-in.resolve',
              'web:uts-sign-in.create',
              'web:uts-sso.resolve',
              'web:uts-orgs.list',
            ]
          : [
              'web:uts-sign-in.resolve',
              'web:uts-sign-in.create',
              'web:uts-sso.resolve',
              'web:uts-orgs.list',
            ],
        dynamic: [],
        environmentGrants: {},
        ...(production ? { aliases: UTS_ALIASES } : {}),
      });
      if (policy === null) throw new Error('expected the uts policy');
      expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: '/workloads/uts' });
    }
  );

  it('approves the five canonical /shared aliases in production and none in staging', () => {
    expect(policyIndex.get('production', 'uts')?.aliases).toEqual(UTS_ALIASES);
    expect(policyIndex.get('staging', 'uts')?.aliases).toBeUndefined();
  });

  it('serves a plain own row first, then only an approved /shared reference', () => {
    const policy = policyIndex.get('production', 'uts');
    if (policy === null) throw new Error('expected the uts policy');
    const path = bundleFolder(policy).path;
    const aliases = Object.entries(UTS_ALIASES);
    const names = aliases.map(([name]) => name);
    const shared: FolderCopy = {
      entries: aliases.map(([, target]) => ({
        path: '/shared',
        name: target,
        value: `shared-value:${target}`,
        id: `/shared/${target}`,
        version: 1,
      })),
      refused: [],
    };
    const row = (name: string, value: string) => ({
      path,
      name,
      value,
      id: `${path}/${name}`,
      version: 1,
    });
    const reference = (name: string, target: string) =>
      row(name, `\${production.shared.${target}}`);
    const accept = (entries: FolderCopy['entries']) =>
      acceptFolderRead(
        entries,
        null,
        'production',
        sharedReferenceTargets(shared),
        new Map([[path, policy.aliases ?? {}]])
      );
    const resolve = (own: FolderCopy) =>
      resolveWorkloadSecrets(path, names, own, shared, policy.aliases, policy.localOnlySecrets);

    // Wave 2 rollout: /workloads/uts still holds plain values, so every own value wins.
    const plain = resolve({
      entries: aliases.map(([name]) => row(name, `own-value:${name}`)),
      refused: [],
    });
    expect(plain.missing).toEqual([]);
    for (const [name] of aliases) {
      expect(plain.secrets[name]).toMatchObject({ value: `own-value:${name}`, source: 'own' });
    }

    // Wave 3 cutover: each raw reference resolves to the canonical /shared row it names.
    const referenced = resolve(
      accept(aliases.map(([name, target]) => reference(name, target))).copy
    );
    expect(referenced.missing).toEqual([]);
    for (const [name, target] of aliases) {
      expect(referenced.secrets[name]).toMatchObject({
        value: `shared-value:${target}`,
        source: 'own',
        sharedTarget: target,
      });
    }

    // A reference to another row /shared holds is refused and left out of the bundle.
    const refused = resolve(
      accept([
        ...aliases
          .filter(([name]) => name !== 'SIGNIN_OPENAI_CLIENT_SECRET')
          .map(([name, target]) => reference(name, target)),
        reference('SIGNIN_OPENAI_CLIENT_SECRET', 'MAILGUN_API_KEY'),
      ]).copy
    );
    expect(refused.secrets).not.toHaveProperty('SIGNIN_OPENAI_CLIENT_SECRET');
    expect(refused.missing).toEqual(['SIGNIN_OPENAI_CLIENT_SECRET']);
  });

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
