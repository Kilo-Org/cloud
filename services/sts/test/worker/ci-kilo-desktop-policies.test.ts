import { beforeAll, describe, expect, it } from 'vitest';
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  sharedReferenceTargets,
} from '../../src/bundle/resolve';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

const ISSUER = 'https://token.actions.githubusercontent.com';
const AUDIENCE = 'https://sts.test';
const REPOSITORY = 'Kilo-Org/kilo-desktop';
const MAIN = 'refs/heads/main';
const SUBJECT = 'repo:Kilo-Org@201822503/kilo-desktop@1428884203';
const workflow = (file: string, ref = MAIN) => `${REPOSITORY}/.github/workflows/${file}@${ref}`;
const SIGNING_NAMES = [
  'OSX_BUILD_CERTIFICATE_BASE64',
  'OSX_P12_PASSWORD',
  'OSX_NOTARIZATION_KEY',
  'OSX_NOTARIZATION_KEY_ID',
  'OSX_NOTARIZATION_KEY_ISSUER',
];
const SENTRY_NAMES = ['DESKTOP_SENTRY_AUTH_TOKEN'];
const RELEASE_NAMES = [...SIGNING_NAMES, ...SENTRY_NAMES];
const CASES = [
  {
    workload: 'ci-kilo-desktop-build',
    environment: 'preview',
    caller: 'build.yml',
    job: 'build_macos_sts.yml',
    events: ['workflow_dispatch'],
    names: SIGNING_NAMES,
  },
  {
    workload: 'ci-kilo-desktop-release-preview',
    environment: 'preview',
    caller: 'release.yml',
    job: 'publish_macos_sts.yml',
    events: ['schedule', 'workflow_dispatch'],
    names: RELEASE_NAMES,
  },
  {
    workload: 'ci-kilo-desktop-release-production',
    environment: 'production',
    caller: 'release.yml',
    job: 'publish_macos_sts.yml',
    events: ['workflow_dispatch'],
    names: RELEASE_NAMES,
  },
  {
    workload: 'ci-kilo-desktop-sentry-preview',
    environment: 'preview',
    caller: 'release.yml',
    job: 'publish_sentry_sts.yml',
    events: ['schedule', 'workflow_dispatch'],
    names: SENTRY_NAMES,
  },
  {
    workload: 'ci-kilo-desktop-sentry-production',
    environment: 'production',
    caller: 'release.yml',
    job: 'publish_sentry_sts.yml',
    events: ['workflow_dispatch'],
    names: SENTRY_NAMES,
  },
];

let github: TestProvider;
let production: IdentityVerifier;
let staging: IdentityVerifier;

beforeAll(async () => {
  github = await createProvider(ISSUER, AUDIENCE);
  const options = {
    policies: policyIndex.all(),
    audience: AUDIENCE,
    fetch: providerFetch([github]).fetch,
  };
  production = new IdentityVerifier({ ...options, environment: 'production' });
  staging = new IdentityVerifier({ ...options, environment: 'staging' });
});

function claims(entry: (typeof CASES)[number], event = 'workflow_dispatch') {
  return {
    repository: REPOSITORY,
    repository_id: '1428884203',
    repository_owner_id: '201822503',
    environment: entry.environment,
    sub: `${SUBJECT}:environment:${entry.environment}:ref:${MAIN}`,
    ref: MAIN,
    event_name: event,
    workflow_ref: workflow(entry.caller),
    job_workflow_ref: workflow(entry.job),
  };
}

function desktopPolicy(workload: string) {
  const policy = policyIndex.get('production', workload);
  if (policy === null || policy.identity.kind !== 'github-oidc') {
    throw new Error(`Expected GitHub policy for ${workload}`);
  }
  return { policy, identity: policy.identity };
}

describe.each(CASES)('$workload', entry => {
  it.each(entry.events)(
    'admits the exact %s caller and returns only its own bundle names',
    async event => {
      const token = await signToken(github, claims(entry, event));
      const result = await production.verify(token);
      expect(result).toMatchObject({ status: 'verified', workload: entry.workload });
      expect(await staging.verify(token)).toMatchObject({
        status: 'denied',
        reason: 'environment_mismatch',
      });
      if (result.status !== 'verified') throw new Error('Expected a verified Desktop caller');

      const { policy, identity } = desktopPolicy(result.workload);
      expect(policy.environments).toEqual(['production']);
      expect(policy.audiences).toEqual([]);
      expect(policy.scopes).toEqual([]);
      expect(policy.dynamic).toEqual([]);
      expect(policy.environmentGrants).toEqual({});
      expect(identity.refs).toEqual([MAIN]);
      expect(identity.events).toEqual(entry.events);
      expect(identity.jobWorkflowEvents).toBeUndefined();
      expect(identity.jobWorkflowRefs).toEqual([workflow(entry.job)]);
      expect(identity.repoContextRef).toEqual({ callerWorkflowRef: workflow(entry.caller) });
      expect(policy.secrets).toEqual(entry.names);
      // Wave 2 of the Infisical dedup moves every name to /shared; the /ci folder may hold a
      // plain value while the local rows are converted to references, so none is local-only.
      expect(policy.localOnlySecrets).toBeUndefined();
      const { path } = bundleFolder(policy);
      expect(path).toBe(`/ci/${entry.workload}`);
      const aliasNames =
        entry.environment === 'preview' && entry.job !== 'publish_sentry_sts.yml'
          ? SIGNING_NAMES
          : [];
      const aliases: Record<string, string> = Object.fromEntries(
        aliasNames.map(name => [name, `DESKTOP_${entry.environment.toUpperCase()}_${name}`])
      );
      expect(policy.aliases).toEqual(aliasNames.length === 0 ? undefined : aliases);
      const shared = {
        entries: [...entry.names, ...Object.values(aliases), 'SENTRY_AUTH_TOKEN'].map(name => ({
          path: '/shared',
          name,
          value: `shared-fixture-for-${name}`,
          id: name,
          version: 1,
        })),
        refused: [],
      };
      // Raw /ci rows before Wave 3: an aliased name is an Infisical reference, every other name
      // is a plain row whose own value differs from any /shared row.
      const plain = [...RELEASE_NAMES, 'UNRELATED_TOKEN'].map(name => ({
        path,
        name,
        value: `own-fixture-for-${name}`,
        id: name,
        version: 1,
      }));
      const { copy: own } = acceptFolderRead(
        plain.map(row => {
          const target = aliases[row.name];
          return target === undefined ? row : { ...row, value: `\${prod.shared.${target}}` };
        }),
        null,
        'prod',
        sharedReferenceTargets(shared),
        new Map([[path, aliases]])
      );
      const bundle = resolveWorkloadSecrets(
        path,
        policy.secrets,
        own,
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );
      expect(bundle).toMatchObject({
        missing: [],
        secrets: Object.fromEntries(
          entry.names.map(name => {
            const target = aliases[name];
            return [
              name,
              target === undefined
                ? { value: `own-fixture-for-${name}`, source: 'own' }
                : { value: `shared-fixture-for-${target}`, source: 'own', sharedTarget: target },
            ];
          })
        ),
      });
      expect(Object.keys(bundle.secrets)).toEqual(entry.names);
      // Without a /ci copy a name without an alias falls through to its canonical /shared row,
      // while an aliased name resolves only from its own folder: build and release-preview keep
      // the five aliases until Wave 4, so those names stay missing here.
      const aliased = entry.names.filter(name => aliases[name] !== undefined);
      const unaliased = entry.names.filter(name => aliases[name] === undefined);
      const fallback = resolveWorkloadSecrets(
        path,
        policy.secrets,
        { entries: [], refused: [] },
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );
      for (const name of aliased) {
        expect(fallback.secrets).not.toHaveProperty(name);
      }
      expect(fallback).toMatchObject({
        missing: aliased,
        secrets: Object.fromEntries(
          unaliased.map(name => [name, { value: `shared-fixture-for-${name}`, source: 'shared' }])
        ),
      });
      // A plain /ci row is what the Wave 2 rollout still holds before Wave 3 converts it to a
      // reference; it serves as written with its own value, alias or not.
      const rollout = resolveWorkloadSecrets(
        path,
        policy.secrets,
        { entries: plain, refused: [] },
        shared,
        policy.aliases,
        policy.localOnlySecrets
      );
      expect(rollout.missing).toEqual([]);
      for (const name of entry.names) {
        expect(rollout.secrets[name]).toMatchObject({
          value: `own-fixture-for-${name}`,
          source: 'own',
        });
      }
      if (aliasNames.length > 0) {
        // The kept alias is still load-bearing: a reference row to a row /shared holds but the
        // policy does not approve for this name is refused, and the name stays missing.
        const unapproved = acceptFolderRead(
          plain.map(row =>
            aliases[row.name] === undefined
              ? row
              : { ...row, value: '${prod.shared.SENTRY_AUTH_TOKEN}' }
          ),
          null,
          'prod',
          sharedReferenceTargets(shared),
          new Map([[path, aliases]])
        );
        const refused = resolveWorkloadSecrets(
          path,
          policy.secrets,
          unapproved.copy,
          shared,
          policy.aliases,
          policy.localOnlySecrets
        );
        for (const name of aliasNames) {
          expect(refused.secrets).not.toHaveProperty(name);
        }
        expect(refused.missing).toEqual(aliasNames);
      }
    }
  );

  it.each(['pull_request', 'pull_request_target', 'merge_group', 'push', 'workflow_run'])(
    'refuses %s even with all other claims correct',
    async event => {
      const token = await signToken(github, claims(entry, event));
      expect(await production.verify(token)).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  );

  it.each([
    ['release finalizer', { job_workflow_ref: workflow('publish_release.yml') }],
    ['pre-cutover publish helper', { job_workflow_ref: workflow('publish_helper.yml') }],
    ['legacy package matrix', { job_workflow_ref: workflow('publish_signed.yml') }],
    ['manual build install matrix', { job_workflow_ref: workflow('build.yml') }],
    ['other environment', { environment: 'untrusted' }],
    ['other repository id', { repository_id: '1428884204' }],
    ['other owner id', { repository_owner_id: '201822504' }],
    ['other repository name', { repository: 'Kilo-Org/desktop-copy' }],
    [
      'legacy name-only custom subject',
      { sub: `repo:${REPOSITORY}:environment:${entry.environment}:ref:${MAIN}` },
    ],
    ['immutable default subject', { sub: `${SUBJECT}:environment:${entry.environment}` }],
    [
      'wrong ref inside the custom subject',
      { sub: `${SUBJECT}:environment:${entry.environment}:ref:refs/heads/topic` },
    ],
    [
      'wrong context inside the custom subject',
      { sub: `${SUBJECT}:environment:untrusted:ref:${MAIN}` },
    ],
    ...['refs/heads/topic', 'refs/tags/v1.0.0'].map(
      ref =>
        [
          `different ref ${ref}`,
          {
            ref,
            workflow_ref: workflow(entry.caller, ref),
            job_workflow_ref: workflow(entry.job, ref),
            sub: `${SUBJECT}:environment:${entry.environment}:ref:${ref}`,
          },
        ] as const
    ),
  ] as const)('refuses %s', async (_label, overrides) => {
    expect(
      await production.verify(await signToken(github, { ...claims(entry), ...overrides }))
    ).toMatchObject({ status: 'denied' });
  });

  it.each([
    ['missing', undefined],
    ['mismatch', workflow('other.yml')],
  ] as const)(
    'audits a %s caller pin without recording its value',
    async (classification, workflow_ref) => {
      const token = await signToken(github, { ...claims(entry), workflow_ref });
      const outcome = await production.verify(token);
      expect(outcome).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: entry.workload, claims: { caller_workflow: classification } },
      });
      expect(outcome).not.toHaveProperty('subject.claims.workflow_ref');
    }
  );

  it('refuses a topic run even if both workflow pins match the selected policy', async () => {
    const ref = 'refs/heads/topic';
    const token = await signToken(github, {
      ...claims(entry),
      ref,
      sub: `${SUBJECT}:environment:${entry.environment}:ref:${ref}`,
    });
    expect(await production.verify(token)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
      subject: { actor: entry.workload },
    });
  });
});

describe('Desktop custom GitHub subjects', () => {
  const release = CASES[2];

  it('refuses schedule on the production release environment', async () => {
    expect(
      await production.verify(await signToken(github, claims(release, 'schedule')))
    ).toMatchObject({ status: 'denied', reason: 'identity_rejected' });
  });

  it.each([
    'repo:fork-owner@42/kilo-desktop@123:environment:production:ref:refs/heads/main',
    'repo:fork-owner@42/kilo-desktop@123:environment:production',
    'repo:fork-owner/kilo-desktop:environment:production',
  ])('refuses a fork with subject %s', async sub => {
    const token = await signToken(github, {
      ...claims(release),
      repository: 'fork-owner/kilo-desktop',
      repository_id: '123',
      repository_owner_id: '42',
      workflow_ref: 'fork-owner/kilo-desktop/.github/workflows/release.yml@refs/heads/main',
      job_workflow_ref:
        'fork-owner/kilo-desktop/.github/workflows/publish_helper.yml@refs/heads/main',
      sub,
    });
    expect(await production.verify(token)).toMatchObject({
      status: 'denied',
      reason: 'unknown_workload',
    });
  });

  it('rejects attempts to configure the custom subject for a different repository or caller ref', () => {
    const { policy, identity } = desktopPolicy(release.workload);
    expect(
      policyFileProblems({ ...policy, identity: { ...identity, repositoryId: '123' } })
    ).toContain('identity.repoContextRef is allowed only for Kilo-Org/kilo-desktop and its ids');
    expect(
      policyFileProblems({
        ...policy,
        identity: {
          ...identity,
          repoContextRef: { callerWorkflowRef: workflow(release.caller, 'refs/heads/topic') },
        },
      })
    ).toContain('identity.repoContextRef must pin the caller workflow to the only listed ref');
  });
});
