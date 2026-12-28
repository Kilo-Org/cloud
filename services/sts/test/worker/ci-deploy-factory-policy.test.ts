import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { CLOUDFLARE_DEPLOY_PINS } from '../../src/constants';
import { deployTokenPolicies } from '../../src/dos/DeployTokenDO';
import { handleRequest } from '../../src/http';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, cloudflareDeployGrant, policyFileProblems } from '../../src/policy/schema';
import { checkProductionWriteTarget } from '../../src/secret-crud/gates';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { env } from './test-env';

const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const DEPLOY_WORKLOAD = 'ci-deploy-factory';
const REPOSITORY_ID = '1469363086';
const OWNER_ID = '201822503';
const ENVIRONMENT = 'production';
const WORKFLOW = 'Kilo-Org/factory/.github/workflows/deploy.yml@refs/heads/main';
const SCRIPT_TAGS = {
  factory: '3355b2a445fd485bb956fdc1308dceba',
  'factory-vault': '85174f28b36d45779399cbd1d11c32ad',
};

// What the deploy job needs beyond the Worker itself: its queue, database and bucket.
const RESOURCE_GROUPS = [
  { id: '366f57075ffc42689627bcf8242a1b6d', name: 'Queues Write', scope: 'account' },
  { id: '09b2857d1c31407795e75e3fed8617a1', name: 'D1 Write', scope: 'account' },
  { id: 'bf7481a1826f439697cb59a20b22293e', name: 'Workers R2 Storage Write', scope: 'account' },
];

afterEach(() => vi.unstubAllGlobals());

function claims(
  overrides: { environment?: string; event?: string; ref?: string; refProtected?: string } = {}
) {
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
    event_name: overrides.event ?? 'schedule',
    ref_protected: overrides.refProtected ?? 'true',
    job_workflow_ref: WORKFLOW,
    workflow_ref: WORKFLOW,
    run_id: '4242',
  };
}

async function fixture(environment: 'production' | 'development'): Promise<{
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
  it('loads a production-only grant for the two pinned Workers', () => {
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
        events: ['schedule', 'workflow_dispatch'],
        directWorkflow: true,
        requireRefProtected: true,
      },
    });
    if (policy === null) throw new Error(`${DEPLOY_WORKLOAD} is not served in production`);
    expect(policy.dynamic).toEqual([
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'factory-workers-deploy',
        permissionGroups: [
          {
            id: CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId,
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          ...RESOURCE_GROUPS,
        ],
        zones: [],
        intendedScripts: ['factory', 'factory-vault'],
        scriptTags: SCRIPT_TAGS,
        permissionGroupsByScript: { 'factory-vault': [CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId] },
        intendedRoutes: [],
        ttlSeconds: 900,
        maxActive: 2,
        maxPerHour: 12,
      },
    ]);
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${DEPLOY_WORKLOAD}` });
    expect(policyIndex.get('development', DEPLOY_WORKLOAD)).toBeNull();
  });

  it.each(Object.entries(SCRIPT_TAGS))('builds a token policy only for %s', (script, tag) => {
    const policy = policyIndex.get('production', DEPLOY_WORKLOAD);
    const grant = policy === null ? undefined : cloudflareDeployGrant(policy);
    const selectedTag = grant?.scriptTags?.[script];
    if (grant === undefined || selectedTag === undefined) throw new Error(`No grant for ${script}`);
    const account = '1'.repeat(32);
    expect(
      deployTokenPolicies(account, grant, {
        scriptTags: [selectedTag],
        pins: CLOUDFLARE_DEPLOY_PINS,
        script,
      })
    ).toEqual([
      ...(script === 'factory'
        ? [
            {
              effect: 'allow',
              permission_groups: RESOURCE_GROUPS.map(({ id }) => ({ id })),
              resources: { [`com.cloudflare.api.account.${account}`]: '*' },
            },
          ]
        : []),
      {
        effect: 'allow',
        permission_groups: [{ id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id }],
        resources: {
          [`com.cloudflare.api.account.${account}`]: {
            [`com.cloudflare.edge.worker.script.${tag}`]: '*',
          },
        },
      },
    ]);
  });

  it.each(['schedule', 'workflow_dispatch'])(
    'verifies the deploy job identity on %s',
    async event => {
      const { verify } = await fixture('production');
      expect(await verify(claims({ event }))).toMatchObject({
        status: 'verified',
        workload: DEPLOY_WORKLOAD,
        provider: 'github',
        run: { jobWorkflowRef: WORKFLOW, runId: '4242' },
      });
    }
  );

  it('refuses every other ref, event, environment and repository', async () => {
    const { verify } = await fixture('production');
    for (const ref of ['refs/heads/feature', 'refs/tags/v1.0.0']) {
      expect(await verify(claims({ ref })), ref).toMatchObject({ status: 'denied' });
    }
    for (const event of ['push', 'workflow_run', 'pull_request']) {
      expect(await verify(claims({ event })), event).toMatchObject({ status: 'denied' });
    }
    expect(await verify(claims({ environment: 'staging' }))).toMatchObject({ status: 'denied' });
    expect(await verify({ ...claims(), repository_id: '999999999' })).toMatchObject({
      status: 'denied',
    });
  });

  it('requires the deploy ref to be protected', async () => {
    const { verify } = await fixture('production');
    expect(await verify(claims({ refProtected: 'false' }))).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
    });
    const missing = { ...claims() };
    delete (missing as Record<string, unknown>).ref_protected;
    expect(await verify(missing)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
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

  it('is not served from development STS', async () => {
    const { verify } = await fixture('development');
    expect(await verify(claims())).toMatchObject({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });

  it('rejects legacy requests and mints that do not name an allowed Worker', async () => {
    const github = await createProvider(GITHUB_ISSUER, STS_ISSUER);
    vi.stubGlobal('fetch', providerFetch([github]).fetch);
    const token = await signToken(github, claims());
    const ctx = createExecutionContext();
    const bindings: typeof env = {
      ...env,
      STS_ENVIRONMENT: ENVIRONMENT,
      STS_ISSUER,
      STS_DO_CAPABILITY_KEY: 'test-factory-deploy-capability-key-0123456789',
    };
    for (const [body, status, result] of [
      [{ permissionSet: 'factory-workers-deploy' }, 400, { status: 'invalid_request' }],
      [{}, 403, { status: 'denied', reason: 'script_not_allowed' }],
      [{ script: 'sts' }, 403, { status: 'denied', reason: 'script_not_allowed' }],
    ] as const) {
      const response = await handleRequest(
        new Request(`${STS_ISSUER}${STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }),
        bindings,
        ctx
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(result);
    }
    await waitOnExecutionContext(ctx);
  });
});

describe('shipped factory worker-binding policies', () => {
  it.each([
    {
      workload: 'factory',
      secrets: ['FACTORY_CSRF_KEY', 'FACTORY_GITHUB_APP_PRIVATE_KEY'],
      audiences: ['github-egress-rest'],
      scopes: ['github-egress-rest:factory'],
    },
    {
      workload: 'factory-vault',
      secrets: ['FACTORY_VAULT_MASTER_KEY'],
      audiences: [],
      scopes: [],
    },
  ])(
    'loads $workload in production only with its exact secrets and scopes',
    ({ workload, secrets, audiences, scopes }) => {
      const policy = policyIndex.get('production', workload);
      expect(policy).toMatchObject({
        workload,
        environments: ['production'],
        identity: { kind: 'worker-binding' },
        secrets,
        audiences,
        scopes,
        dynamic: [],
      });
      if (policy === null) throw new Error(`${workload} is not served in production`);
      expect(policyFileProblems(policy)).toEqual([]);
      expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: `/workloads/${workload}` });
      expect(policyIndex.get('development', workload)).toBeNull();
    }
  );

  it('grants the GitHub App private key to factory alone', () => {
    const holders = policyIndex
      .forEnvironment('production')
      .filter(policy => policy.secrets.includes('FACTORY_GITHUB_APP_PRIVATE_KEY'))
      .map(policy => policy.workload);
    expect(holders).toEqual(['factory']);
  });

  it('serves the GitHub App private key only from the factory folder', () => {
    const name = 'FACTORY_GITHUB_APP_PRIVATE_KEY';
    const policy = policyIndex.get('production', 'factory');
    if (policy === null) throw new Error('factory is not served in production');
    const { path } = bundleFolder(policy);
    const row = (folder: string) => ({
      path: folder,
      name,
      value: `synthetic:${folder}`,
      id: `${folder}/${name}`,
      version: 1,
    });
    const resolve = (entries: FolderCopy['entries']) =>
      resolveWorkloadSecrets(
        path,
        [name],
        { entries, refused: [] },
        { entries: [row('/shared')], refused: [] },
        policy.aliases,
        policy.localOnlySecrets
      );

    expect(resolve([row(path)])).toMatchObject({
      missing: [],
      secrets: { [name]: { value: `synthetic:${path}`, source: 'own' } },
    });
    expect(resolve([])).toMatchObject({ missing: [name], secrets: {} });
    expect(
      checkProductionWriteTarget(policyIndex.forEnvironment('production'), path, name)
    ).toEqual({ ok: true });
    expect(
      checkProductionWriteTarget(policyIndex.forEnvironment('production'), '/shared', name)
    ).toEqual({ ok: false, reason: 'undeclared_in_production_policy' });
  });
});
