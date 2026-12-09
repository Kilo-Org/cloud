import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const DEPLOY_WORKLOAD = 'ci-deploy-factory';
const REPOSITORY_ID = '1469363086';
const OWNER_ID = '201822503';
const ENVIRONMENT = 'production';
const WORKFLOW = 'Kilo-Org/factory/.github/workflows/deploy.yml@refs/heads/main';

function claims(overrides: { environment?: string; event?: string; ref?: string } = {}) {
  const ref = overrides.ref ?? 'refs/heads/main';
  const environment = overrides.environment ?? ENVIRONMENT;
  return {
    sub: `repo:Kilo-Org@${OWNER_ID}/factory@${REPOSITORY_ID}:environment:${environment}`,
    repository_id: REPOSITORY_ID,
    repository_owner_id: OWNER_ID,
    repository: 'Kilo-Org/factory',
    repository_owner: 'Kilo-Org',
    environment,
    ref,
    event_name: overrides.event ?? 'push',
    job_workflow_ref: WORKFLOW,
    workflow_ref: WORKFLOW,
    run_id: '4242',
  };
}

async function fixture(environment: 'production' | 'staging'): Promise<{
  verify: (claims: Record<string, string>) => Promise<VerifyOutcome>;
}> {
  const github: TestProvider = await createProvider(GITHUB_ISSUER, STS_ISSUER);
  const verifier = new IdentityVerifier({
    policies: policyIndex.all(),
    environment,
    audience: STS_ISSUER,
    fetch: providerFetch([github]).fetch,
  });
  return { verify: async body => verifier.verify(await signToken(github, body)) };
}

describe('shipped ci-deploy-factory policy', () => {
  it('loads production only, with the exact deploy grant and no secret bundle', () => {
    const policy = policyIndex.get('production', DEPLOY_WORKLOAD);
    expect(policy).toMatchObject({
      workload: DEPLOY_WORKLOAD,
      environments: ['production'],
      audiences: [],
      scopes: [],
      secrets: [],
      identity: {
        kind: 'github-oidc',
        repository: 'Kilo-Org/factory',
        repositoryId: REPOSITORY_ID,
        repositoryOwnerId: OWNER_ID,
        environment: ENVIRONMENT,
        refs: ['refs/heads/main'],
        jobWorkflowRefs: [WORKFLOW],
        events: ['push', 'workflow_dispatch'],
        directWorkflow: true,
      },
      dynamic: [
        {
          grant: 'cloudflare-deploy',
          permissionSet: 'factory-workers-deploy',
          permissionGroups: [
            {
              id: 'e086da7e2179491d91ee5f35b3ca210a',
              name: 'Workers Scripts Write',
              scope: 'account',
            },
            {
              id: '28f4b596e7d643029c524985477ae49a',
              name: 'Workers Routes Write',
              scope: 'zone',
            },
            { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
          ],
          zones: ['9f7103cbcadbe93a052c120f231e8507'],
          intendedScripts: ['factory', 'factory-vault'],
          intendedRoutes: [],
          ttlSeconds: 900,
          maxActive: 2,
          maxPerHour: 12,
        },
      ],
    });
    if (policy === null) throw new Error(`${DEPLOY_WORKLOAD} is not served in production`);
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${DEPLOY_WORKLOAD}` });
    expect(policyIndex.get('staging', DEPLOY_WORKLOAD)).toBeNull();
  });

  it.each(['push', 'workflow_dispatch'])('issues it to the deploy job on %s', async event => {
    const { verify } = await fixture('production');
    expect(await verify(claims({ event }))).toMatchObject({
      status: 'verified',
      workload: DEPLOY_WORKLOAD,
      provider: 'github',
      run: { jobWorkflowRef: WORKFLOW, runId: '4242' },
    });
  });

  it('refuses every other ref, event, environment and repository', async () => {
    const { verify } = await fixture('production');
    for (const ref of ['refs/heads/feature', 'refs/tags/v1.0.0']) {
      expect(await verify(claims({ ref })), ref).toMatchObject({ status: 'denied' });
    }
    for (const event of ['schedule', 'workflow_run', 'pull_request']) {
      expect(await verify(claims({ event })), event).toMatchObject({ status: 'denied' });
    }
    expect(await verify(claims({ environment: 'staging' }))).toMatchObject({ status: 'denied' });
    expect(await verify({ ...claims(), repository_id: '999999999' })).toMatchObject({
      status: 'denied',
    });
  });

  it('refuses deploy.yml when another workflow calls it', async () => {
    const { verify } = await fixture('production');
    expect(
      await verify({
        ...claims(),
        workflow_ref: 'Kilo-Org/factory/.github/workflows/release.yml@refs/heads/main',
      })
    ).toMatchObject({ status: 'denied', reason: 'identity_rejected' });
  });

  it('is not served from staging STS', async () => {
    const { verify } = await fixture('staging');
    expect(await verify(claims())).toMatchObject({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });
});

describe('shipped factory worker-binding policies', () => {
  it.each([
    {
      workload: 'factory',
      secrets: ['FACTORY_CSRF_KEY', 'FACTORY_REVIEW_SIGNING_KEY'],
    },
    {
      workload: 'factory-vault',
      secrets: ['FACTORY_VAULT_MASTER_KEY'],
    },
  ])(
    'loads $workload in production only with isolated worker-binding secrets',
    ({ workload, secrets }) => {
      const policy = policyIndex.get('production', workload);
      expect(policy).toMatchObject({
        workload,
        environments: ['production'],
        identity: { kind: 'worker-binding' },
        secrets,
        audiences: [],
        scopes: [],
        dynamic: [],
      });
      if (policy === null) throw new Error(`${workload} is not served in production`);
      expect(policyFileProblems(policy)).toEqual([]);
      expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: `/workloads/${workload}` });
      expect(policyIndex.get('staging', workload)).toBeNull();
    }
  );
});
