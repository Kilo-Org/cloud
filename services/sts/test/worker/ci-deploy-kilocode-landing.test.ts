import { beforeAll, describe, expect, it } from 'vitest';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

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

function verifier(environment: 'production' | 'staging' = 'production') {
  return new IdentityVerifier({
    policies: policyIndex.all(),
    environment,
    audience: AUDIENCE,
    fetch: providerFetch([github]).fetch,
  });
}

describe('shipped landing production deploy policy', () => {
  it('holds only the project token, production only, from its own /ci folder', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    expect(policy).not.toBeNull();
    if (policy === null) throw new Error('Expected a production policy');
    expect(policy.environments).toEqual(['production']);
    expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${WORKLOAD}` });
    expect(policy.secrets).toEqual([TOKEN]);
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
    {
      environment: 'production',
      sub: 'repo:Kilo-Org@201822503/kilocode-landing@1033243276:environment:production',
    },
    { event_name: 'pull_request_target' },
    { event_name: 'schedule' },
  ])('denies a different GitHub identity or invocation: %j', async overrides => {
    const token = await signToken(github, { ...githubClaims, ...overrides });
    expect(await verifier().verify(token)).toMatchObject({ status: 'denied' });
  });
});
