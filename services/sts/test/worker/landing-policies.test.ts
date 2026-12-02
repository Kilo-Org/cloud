import { beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

const AUDIENCE = 'https://sts.test';
const REPOSITORY = 'Kilo-Org/kilocode-landing';
const WORKFLOW = `${REPOSITORY}/.github/workflows/kilo-review.yml@refs/heads/main`;
const CI_WORKLOAD = 'ci-kilocode-landing-review';
const VERCEL_WORKLOAD = 'kilocode-landing';

const githubClaims = {
  sub: 'repo:Kilo-Org@201822503/kilocode-landing@1033243276:environment:production',
  repository: REPOSITORY,
  repository_owner: 'Kilo-Org',
  repository_id: '1033243276',
  repository_owner_id: '201822503',
  environment: 'production',
  ref: 'refs/heads/main',
  event_name: 'workflow_dispatch',
  job_workflow_ref: WORKFLOW,
  workflow_ref: WORKFLOW,
  run_id: '4242',
};

function vercelClaims() {
  return {
    sub: 'owner:kilocode:project:kilocode-landing:environment:production',
    owner: 'kilocode',
    owner_id: 'team_ItxRShuUkJaEd9GmXMEEgunb',
    project: VERCEL_WORKLOAD,
    project_id: 'prj_Z7Vq949IRB5i3VG2moWvHC76yTff',
    environment: 'production',
    act: { iat: Math.floor(Date.now() / 1000) - 60, aud: 'https://vercel.com/kilocode' },
  };
}

let github: TestProvider;
let vercel: TestProvider;

beforeAll(async () => {
  [github, vercel] = await Promise.all([
    createProvider('https://token.actions.githubusercontent.com', AUDIENCE),
    createProvider('https://oidc.vercel.com/kilocode', AUDIENCE),
  ]);
});

function verifier(environment: 'production' | 'staging' = 'production') {
  return new IdentityVerifier({
    policies: policyIndex.all(),
    environment,
    audience: AUDIENCE,
    fetch: providerFetch([github, vercel]).fetch,
  });
}

describe('shipped landing policies', () => {
  it.each([
    [CI_WORKLOAD, '/ci', ['KILO_ORG_ID', 'KILO_TOKEN']],
    [
      VERCEL_WORKLOAD,
      '/workloads',
      [
        'ENTERPRISE_WEBHOOK_URL',
        'IMPACT_ACCOUNT_SID',
        'IMPACT_AUTH_TOKEN',
        'LAUNCH_PARTNER_WEBHOOK_URL',
        'PYLON_API_TOKEN',
      ],
    ],
  ])('grants %s only the named production bundle', (workload, root, secrets) => {
    const policy = policyIndex.get('production', workload);
    expect(policy).not.toBeNull();
    if (policy === null) throw new Error('Expected a production policy');
    expect(bundleFolder(policy)).toEqual({ root, path: `${root}/${workload}` });
    expect(policy.secrets).toEqual(secrets);
    expect(policy.audiences).toEqual([]);
    expect(policy.scopes).toEqual([]);
    expect(policyIndex.get('staging', workload)).toBeNull();
  });

  it('serves only literal landing-local webhook values but keeps the shared Impact fallback', () => {
    const policy = policyIndex.get('production', VERCEL_WORKLOAD);
    if (policy === null) throw new Error('Expected a production policy');
    const path = bundleFolder(policy).path;
    const names = ['ENTERPRISE_WEBHOOK_URL', 'LAUNCH_PARTNER_WEBHOOK_URL', 'IMPACT_AUTH_TOKEN'];
    const shared: FolderCopy = {
      entries: names.map(name => ({
        path: '/shared',
        name,
        value: 'shared-fixture',
        id: name,
        version: 1,
      })),
      refused: [],
    };
    const own: FolderCopy = { entries: [], refused: [] };
    const resolve = () =>
      resolveWorkloadSecrets(path, names, own, shared, policy.aliases, policy.localOnlySecrets);

    const sharedOnly = resolve();
    expect(sharedOnly).toMatchObject({
      secrets: { IMPACT_AUTH_TOKEN: { source: 'shared' } },
      missing: names.slice(0, 2),
    });
    expect(Object.keys(sharedOnly.secrets)).toEqual(['IMPACT_AUTH_TOKEN']);
    own.entries.push({
      path,
      name: 'ENTERPRISE_WEBHOOK_URL',
      value: 'local-fixture',
      id: 'local',
      version: 1,
    });
    expect(resolve()).toMatchObject({
      secrets: { ENTERPRISE_WEBHOOK_URL: { value: 'local-fixture', source: 'own' } },
      missing: ['LAUNCH_PARTNER_WEBHOOK_URL'],
    });
  });

  it('admits the immutable main review dispatch and refuses it on staging STS', async () => {
    const token = await signToken(github, githubClaims);
    expect(await verifier().verify(token)).toMatchObject({
      status: 'verified',
      workload: CI_WORKLOAD,
    });
    expect(await verifier('staging').verify(token)).toMatchObject({ status: 'denied' });
  });

  it.each([
    { sub: `repo:${REPOSITORY}:environment:production` },
    { repository_id: '1033243277' },
    { repository_owner_id: '201822504' },
    { ref: 'refs/heads/topic', job_workflow_ref: WORKFLOW.replace('/main', '/topic') },
    { job_workflow_ref: WORKFLOW.replace('kilo-review.yml', 'lint.yml') },
    { event_name: 'pull_request_target' },
    { environment: 'Preview', sub: githubClaims.sub.replace(':production', ':Preview') },
  ])('denies a different GitHub identity or invocation: %j', async overrides => {
    const token = await signToken(github, { ...githubClaims, ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });

  it('admits the exchanged production project token, not a staging STS read', async () => {
    const token = await signToken(vercel, vercelClaims());
    expect(await verifier().verify(token)).toMatchObject({
      status: 'verified',
      workload: VERCEL_WORKLOAD,
    });
    expect(await verifier('staging').verify(token)).toMatchObject({ status: 'denied' });
  });

  it.each([
    {
      environment: 'preview',
      sub: 'owner:kilocode:project:kilocode-landing:environment:preview',
    },
    { custom_environment_id: 'env_Other1' },
    { owner_id: 'team_Other1' },
    { project_id: 'prj_Other1' },
    { user_id: 'user_Other1' },
    { act: undefined },
  ])('denies a different Vercel project or token context: %j', async overrides => {
    const token = await signToken(vercel, { ...vercelClaims(), ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });
});
