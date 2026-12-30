import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_DEPLOY_PERMISSION_GROUPS, CLOUDFLARE_DEPLOY_PINS } from '../../src/constants';
import { deployTokenPolicies } from '../../src/dos/DeployTokenDO';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, cloudflareDeployGrant, policyFileProblems } from '../../src/policy/schema';
import { providerFetch, sharedProvider, signToken, type TestProvider } from './support';

// Kilo-Org/kilo-bench's deploy-prod.yml job: one Cloudflare deploy token per run for the dashboard
// D1 migrations and the two Workers on kiloapps.io (deploy-prod.yml on main, environment
// production).
const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const WORKLOAD = 'ci-deploy-kilo-bench';
const REPOSITORY_ID = '1160413907';
const OWNER_ID = '201822503';
const ENVIRONMENT = 'production';
const WORKFLOW = 'Kilo-Org/kilo-bench/.github/workflows/deploy-prod.yml@refs/heads/main';

function claims(
  overrides: {
    environment?: string;
    event?: string;
    ref?: string;
    refProtected?: string | null;
  } = {}
) {
  const ref = overrides.ref ?? 'refs/heads/main';
  const environment = overrides.environment ?? ENVIRONMENT;
  const refProtected = overrides.refProtected === undefined ? 'true' : overrides.refProtected;
  return {
    sub: `repo:Kilo-Org@${OWNER_ID}/kilo-bench@${REPOSITORY_ID}:environment:${environment}`,
    repository_id: REPOSITORY_ID,
    repository_owner_id: OWNER_ID,
    repository: 'Kilo-Org/kilo-bench',
    repository_owner: 'Kilo-Org',
    environment,
    ref,
    event_name: overrides.event ?? 'push',
    job_workflow_ref: WORKFLOW,
    workflow_ref: WORKFLOW,
    run_id: '4242',
    ...(refProtected === null ? {} : { ref_protected: refProtected }),
  };
}

async function fixture(environment: 'production' | 'development'): Promise<{
  verify: (claims: Record<string, string>) => Promise<VerifyOutcome>;
}> {
  const github: TestProvider = await sharedProvider(GITHUB_ISSUER, STS_ISSUER);
  const verifier = new IdentityVerifier({
    policies: policyIndex.all(),
    environment,
    audience: STS_ISSUER,
    fetch: providerFetch([github]).fetch,
  });
  return { verify: async body => verifier.verify(await signToken(github, body)) };
}

describe('shipped ci-deploy-kilo-bench policy', () => {
  it('loads production only, with the exact deploy grant and no secret bundle', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    expect(policy).toMatchObject({
      workload: WORKLOAD,
      environments: ['production'],
      audiences: [],
      scopes: [],
      secrets: [],
      identity: {
        kind: 'github-oidc',
        repository: 'Kilo-Org/kilo-bench',
        repositoryId: REPOSITORY_ID,
        repositoryOwnerId: OWNER_ID,
        environment: ENVIRONMENT,
        refs: ['refs/heads/main'],
        jobWorkflowRefs: [WORKFLOW],
        events: ['push', 'workflow_dispatch'],
        directWorkflow: true,
        requireRefProtected: true,
      },
      dynamic: [
        {
          grant: 'cloudflare-deploy',
          permissionSet: 'kilo-bench-deploy',
          permissionGroups: [
            { id: '09b2857d1c31407795e75e3fed8617a1', name: 'D1 Write', scope: 'account' },
            {
              id: 'bf7481a1826f439697cb59a20b22293e',
              name: 'Workers R2 Storage Write',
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
          intendedScripts: ['kilo-bench-dashboard', 'kilo-bench-ingest'],
          scriptTags: {
            'kilo-bench-dashboard': 'f29106504f8a4673860a1ea6483e33b6',
            'kilo-bench-ingest': '750de67b848c4fcb955d8a0f876d9ad8',
          },
          allowAllScripts: true,
          intendedRoutes: ['bench.kiloapps.io/*', 'bench-ingest.kiloapps.io/*'],
          intendedRoutesByScript: {
            'kilo-bench-dashboard': ['bench.kiloapps.io/*'],
            'kilo-bench-ingest': ['bench-ingest.kiloapps.io/*'],
          },
          ttlSeconds: 900,
          maxActive: 2,
          maxPerHour: 12,
        },
      ],
    });
    if (policy === null) throw new Error(`${WORKLOAD} is not served in production`);
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${WORKLOAD}` });
    expect(policyIndex.get('development', WORKLOAD)).toBeNull();
  });

  it('mints the deploy token policies on the pinned Workers only', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    const grant = policy === null ? undefined : cloudflareDeployGrant(policy);
    if (grant?.scriptTags === undefined) throw new Error('missing bench deploy grant');
    const account = '1'.repeat(32);
    expect(
      deployTokenPolicies(account, grant, {
        scriptTags: Object.values(grant.scriptTags),
        pins: CLOUDFLARE_DEPLOY_PINS,
      })
    ).toEqual([
      {
        effect: 'allow',
        permission_groups: [
          { id: CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.d1Write.id },
          { id: CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.workersR2StorageWrite.id },
        ],
        resources: { [`com.cloudflare.api.account.${account}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id }],
        resources: {
          [`com.cloudflare.api.account.${account}`]: {
            [`com.cloudflare.edge.worker.script.${grant.scriptTags['kilo-bench-dashboard']}`]: '*',
            [`com.cloudflare.edge.worker.script.${grant.scriptTags['kilo-bench-ingest']}`]: '*',
          },
        },
      },
      {
        effect: 'allow',
        permission_groups: [
          { id: CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.workersRoutesWrite.id },
          { id: CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.zoneRead.id },
        ],
        resources: {
          'com.cloudflare.api.account.zone.9f7103cbcadbe93a052c120f231e8507': '*',
        },
      },
    ]);
  });

  it('refuses account-wide Workers Scripts Write without scriptTags', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (policy === null) throw new Error('missing bench deploy policy');
    const grant = policy.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('missing deploy grant');
    const { scriptTags: _tags, allowAllScripts: _all, ...unscoped } = grant;
    const accountWideScriptsWrite = {
      ...unscoped,
      permissionGroups: [
        ...unscoped.permissionGroups,
        CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.workersScriptsWrite,
      ],
    };
    expect(
      policyFileProblems({ ...policy, dynamic: [accountWideScriptsWrite] }).join('\n')
    ).toContain('Workers Scripts Write requires scriptTags');
  });

  it.each(['push', 'workflow_dispatch'])('issues it to the deploy job on %s', async event => {
    const { verify } = await fixture('production');
    expect(await verify(claims({ event }))).toMatchObject({
      status: 'verified',
      workload: WORKLOAD,
      provider: 'github',
      run: { jobWorkflowRef: WORKFLOW, runId: '4242' },
    });
  });

  it('refuses tokens whose ref is not protected', async () => {
    const { verify } = await fixture('production');
    expect(await verify(claims({ refProtected: 'false' }))).toMatchObject({ status: 'denied' });
    expect(await verify(claims({ refProtected: null }))).toMatchObject({ status: 'denied' });
  });

  it('refuses every other ref, event, environment and repository', async () => {
    const { verify } = await fixture('production');
    for (const ref of ['refs/heads/feature', 'refs/tags/v1.0.0']) {
      expect(await verify(claims({ ref })), ref).toMatchObject({ status: 'denied' });
    }
    for (const event of ['schedule', 'workflow_run', 'pull_request']) {
      expect(await verify(claims({ event })), event).toMatchObject({ status: 'denied' });
    }
    expect(await verify(claims({ environment: 'bench' }))).toMatchObject({ status: 'denied' });
    expect(await verify({ ...claims(), repository_id: '999999999' })).toMatchObject({
      status: 'denied',
    });
  });

  it('is not served from development STS', async () => {
    const { verify } = await fixture('development');
    expect(await verify(claims())).toMatchObject({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });
});
