import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { BundleDO } from '../../src/dos/BundleDO';
import { RefresherDO } from '../../src/dos/RefresherDO';
import { getBundleStub, getRefresherStub } from '../../src/dos/stubs';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies, type PolicyIndex } from '../../src/policy/load';
import { bundleFolder } from '../../src/policy/schema';
import { installManager, secret, stubOfflineNetwork } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env } from './test-env';

const AUDIENCE = 'https://sts.test';
const REPOSITORY = 'Kilo-Org/kilocode-landing';
const WORKFLOW = `${REPOSITORY}/.github/workflows/deploy-production.yml@refs/heads/main`;
const WORKLOAD = 'ci-deploy-kilocode-landing';
const ENVIRONMENT = 'production-vercel-landing';
const TOKEN = 'VERCEL_TOKEN_KILOCODE_LANDING';

const githubClaims = {
  sub: `repo:Kilo-Org@201822503/kilocode-landing@1033243276:environment:${ENVIRONMENT}`,
  repository: REPOSITORY,
  repository_owner: 'Kilo-Org',
  repository_id: '1033243276',
  repository_owner_id: '201822503',
  environment: ENVIRONMENT,
  ref: 'refs/heads/main',
  event_name: 'workflow_dispatch',
  job_workflow_ref: WORKFLOW,
  workflow_ref: WORKFLOW,
  run_id: '4242',
};

let github: TestProvider;

beforeAll(async () => {
  github = await createProvider('https://token.actions.githubusercontent.com', AUDIENCE);
});

afterEach(() => {
  stubOfflineNetwork();
});

function verifier(environment: 'production' | 'staging' = 'production') {
  return new IdentityVerifier({
    policies: policyIndex.all(),
    environment,
    audience: AUDIENCE,
    fetch: providerFetch([github]).fetch,
  });
}

/** The shipped policy's shape in the staging test environment, so a bundle object can serve it. */
const STAGING_POLICY = `
workload: ${WORKLOAD}
environments: [staging]
identity:
  kind: github-oidc
  repository: ${REPOSITORY}
  repositoryId: '1033243276'
  repositoryOwnerId: '201822503'
  environment: ${ENVIRONMENT}
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [workflow_dispatch]
secrets: [${TOKEN}]
localOnlySecrets: [${TOKEN}]
`;

async function bundleWith(policies: PolicyIndex) {
  class PolicyRefresherDO extends RefresherDO {
    static override readonly policies = policies;
  }
  await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
    new PolicyRefresherDO(state, env).refreshAll()
  );
  class PolicyBundleDO extends BundleDO {
    static override readonly policies = policies;
  }
  return runInDurableObject(getBundleStub(env, config, WORKLOAD), (_instance, state) =>
    new PolicyBundleDO(state, env).getBundle(WORKLOAD, 'staging', {})
  );
}

describe('shipped landing production deploy policy', () => {
  it('holds only the project token, production only, from its own /ci folder', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    expect(policy).not.toBeNull();
    if (policy === null) throw new Error('Expected a production policy');
    expect(policy.environments).toEqual(['production']);
    expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${WORKLOAD}` });
    expect(policy.secrets).toEqual([TOKEN]);
    expect(policy.localOnlySecrets).toEqual([TOKEN]);
    expect(policy.audiences).toEqual([]);
    expect(policy.scopes).toEqual([]);
    expect(policy.dynamic).toEqual([]);
    expect(policy.environmentGrants).toEqual({});
    expect(policy.identity).toEqual({
      kind: 'github-oidc',
      repository: REPOSITORY,
      repositoryId: '1033243276',
      repositoryOwnerId: '201822503',
      environment: ENVIRONMENT,
      refs: ['refs/heads/main'],
      jobWorkflowRefs: [WORKFLOW],
      events: ['push', 'workflow_dispatch'],
    });
    expect(policyIndex.get('staging', WORKLOAD)).toBeNull();
  });

  it('is the only policy pinned to the landing deploy workflow', () => {
    const matching = policyIndex
      .all()
      .filter(
        policy =>
          policy.identity.kind === 'github-oidc' &&
          policy.identity.jobWorkflowRefs.includes(WORKFLOW)
      )
      .map(policy => `${policy.environments.join(',')}:${policy.workload}`);
    expect(matching).toEqual([`production:${WORKLOAD}`]);
  });

  it('serves the project token only from its own /ci folder, never the same name in /shared', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (policy === null) throw new Error('Expected a production policy');
    const path = bundleFolder(policy).path;
    const shared: FolderCopy = {
      entries: [
        { path: '/shared', name: TOKEN, value: 'shared-fixture', id: 'shared', version: 1 },
      ],
      refused: [],
    };
    const own: FolderCopy = { entries: [], refused: [] };
    expect(
      resolveWorkloadSecrets(path, [TOKEN], own, shared, policy.aliases, policy.localOnlySecrets)
    ).toEqual({ secrets: {}, missing: [TOKEN] });
    own.entries.push({ path, name: TOKEN, value: 'own-fixture', id: 'own', version: 1 });
    expect(
      resolveWorkloadSecrets(path, [TOKEN], own, shared, policy.aliases, policy.localOnlySecrets)
    ).toMatchObject({
      secrets: { [TOKEN]: { value: 'own-fixture', source: 'own' } },
      missing: [],
    });
  });

  it('reports the same-name /shared-only token missing in the bundle for its environment', async () => {
    stubOfflineNetwork();
    installManager({ secrets: [secret('/shared', TOKEN, 'shared-only-fixture')] });
    await resetRefresherObject(getRefresherStub(env, config));
    await resetBundleObject(getBundleStub(env, config, WORKLOAD));
    const result = await bundleWith(
      loadPolicies({ 'ci-deploy-kilocode-landing.yaml': STAGING_POLICY })
    );
    expect(result).toMatchObject({
      status: 'ok',
      workload: WORKLOAD,
      environment: 'staging',
      missing: [TOKEN],
    });
    if (result.status !== 'ok') throw new Error('Expected a bundle');
    expect(result.secrets).not.toHaveProperty(TOKEN);
  });

  it('serves the own-folder token in the bundle and reports nothing missing', async () => {
    stubOfflineNetwork();
    installManager({ secrets: [secret(`/ci/${WORKLOAD}`, TOKEN, 'own-fixture')] });
    await resetRefresherObject(getRefresherStub(env, config));
    await resetBundleObject(getBundleStub(env, config, WORKLOAD));
    const result = await bundleWith(
      loadPolicies({ 'ci-deploy-kilocode-landing.yaml': STAGING_POLICY })
    );
    expect(result).toMatchObject({
      status: 'ok',
      workload: WORKLOAD,
      environment: 'staging',
      missing: [],
    });
    if (result.status !== 'ok') throw new Error('Expected a bundle');
    expect(result.secrets[TOKEN]).toMatchObject({ value: 'own-fixture' });
  });

  it.each(['workflow_dispatch', 'push'])(
    'admits an exact main %s in its environment on production STS only',
    async event_name => {
      const token = await signToken(github, { ...githubClaims, event_name });
      expect(await verifier().verify(token)).toMatchObject({
        status: 'verified',
        workload: WORKLOAD,
      });
      expect(await verifier('staging').verify(token)).toMatchObject({ status: 'denied' });
    }
  );

  it.each([
    {
      repository: 'Kilo-Org/cloud',
      repository_id: '1145038391',
      repository_owner_id: '201822503',
      sub: `repo:Kilo-Org@201822503/cloud@1145038391:environment:${ENVIRONMENT}`,
    },
    { repository_id: '1033243277' },
    { repository_owner_id: '201822504' },
    {
      ref: 'refs/heads/topic',
      job_workflow_ref: WORKFLOW.replace('/main', '/topic'),
      workflow_ref: WORKFLOW.replace('/main', '/topic'),
    },
    {
      job_workflow_ref: WORKFLOW.replace('deploy-production.yml', 'deploy-staging.yml'),
      workflow_ref: WORKFLOW.replace('deploy-production.yml', 'deploy-staging.yml'),
    },
    { job_workflow_ref: WORKFLOW.replace('deploy-production.yml', 'lint.yml') },
    // The subject still names production-vercel-landing; only the environment claim is altered.
    { environment: 'production' },
    { event_name: 'pull_request_target' },
    { event_name: 'schedule' },
  ])('denies a different GitHub identity or invocation: %j', async overrides => {
    const token = await signToken(github, { ...githubClaims, ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });
});
