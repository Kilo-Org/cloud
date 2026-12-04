import { describe, expect, it } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import { bundleFolder, Q71_CLOUDFLARE_DEPLOY_CARVE_OUT } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken } from './support';

const DEPLOY_WORKERS = 'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main';
const RUNTIME_PUBLISH =
  'Kilo-Org/cloud/.github/workflows/cloud-agent-runtime-publish.yml@refs/heads/main';
const SCRIPTS = 'e086da7e2179491d91ee5f35b3ca210a';
const PAGES_SYNC_TOKEN = 'PAGES_WORKER_SECRET_SYNC_CLOUDFLARE_TOKEN';

/** A Kilo-Org/cloud deploy policy; each part can be replaced to break one rule. */
function deployPolicy(
  parts: {
    environments?: string;
    repositoryId?: string;
    environment?: string;
    workflow?: string;
    events?: string;
    rest?: string;
  } = {}
): string {
  return `workload: ci-deploy-x
environments: ${parts.environments ?? '[production]'}
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '${parts.repositoryId ?? '1145038391'}'
  repositoryOwnerId: '201822503'
${parts.environment ?? '  environment: production\n'}  refs: [refs/heads/main]
  jobWorkflowRefs: [${parts.workflow ?? DEPLOY_WORKERS}]
  events: ${parts.events ?? '[workflow_run, schedule, workflow_dispatch]'}
${
  parts.rest ??
  `secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: ${SCRIPTS}, name: Workers Scripts Write, scope: account }
    intendedScripts: [x]
    maxActive: 2
    maxPerHour: 12
    maxPerRun: 40
`
}`;
}

function load(source: string) {
  return loadPolicies({ 'ci-deploy-x.yaml': source });
}

describe('Kilo-Org/cloud deploy policies', () => {
  it('ship for deploy-workers.yml in production and staging, the runtime publisher and the catalog index', () => {
    for (const [environment, workload, githubEnvironment, workflow, events] of [
      [
        'production',
        'ci-deploy-cloud',
        'production',
        DEPLOY_WORKERS,
        ['workflow_run', 'schedule', 'workflow_dispatch'],
      ],
      [
        'staging',
        'ci-deploy-cloud-staging',
        'staging',
        DEPLOY_WORKERS,
        ['workflow_run', 'schedule', 'workflow_dispatch'],
      ],
      [
        'production',
        'ci-deploy-cloud-runtime',
        'cloud-agent-runtime-publication',
        RUNTIME_PUBLISH,
        ['workflow_run', 'workflow_dispatch'],
      ],
      [
        'production',
        'ci-deploy-cloud-mcp-catalog',
        'production',
        'Kilo-Org/cloud/.github/workflows/kilo-mcp-catalog.yml@refs/heads/main',
        ['push'],
      ],
    ] as const) {
      const policy = policyIndex.get(environment, workload);
      expect(policy, workload).toMatchObject({
        environments: [environment],
        secrets: [],
        audiences: [],
        scopes: [],
        identity: {
          kind: 'github-oidc',
          repository: 'Kilo-Org/cloud',
          repositoryId: '1145038391',
          repositoryOwnerId: '201822503',
          environment: githubEnvironment,
          refs: ['refs/heads/main'],
          jobWorkflowRefs: [workflow],
          events,
        },
      });
      expect(policy?.dynamic.map(entry => entry.grant)).toEqual(['cloudflare-deploy']);
      // Default deny: no other STS environment serves it.
      for (const other of ['staging', 'production'] as const) {
        if (other !== environment) expect(policyIndex.get(other, workload)).toBeNull();
      }
    }
  });

  it('admits only the protected Pages dispatch for the exact bundle and no deploy-token grant', () => {
    const policy = policyIndex.get('production', 'ci-deploy-pages-dev');
    expect(policy?.identity).toEqual({
      kind: 'github-oidc',
      repository: 'Kilo-Org/cloud',
      repositoryId: '1145038391',
      repositoryOwnerId: '201822503',
      environment: 'deploy-pages-dev',
      refs: ['refs/heads/main'],
      jobWorkflowRefs: ['Kilo-Org/cloud/.github/workflows/sync-pages-secrets.yml@refs/heads/main'],
      events: ['workflow_dispatch'],
    });
    expect(policy?.secrets.toSorted()).toEqual([
      'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
      'PAGES_KILO_EXCHANGE_SECRET',
      'PAGES_SLACK_BOT_TOKEN',
      'PAGES_SLACK_SIGNING_SECRET',
      PAGES_SYNC_TOKEN,
    ]);
    expect(policy?.dynamic).toEqual([]);
    expect(policyIndex.get('staging', 'ci-deploy-pages-dev')).toBeNull();
    for (const environment of ['production', 'staging'] as const) {
      const holders = policyIndex
        .forEnvironment(environment)
        .filter(entry => entry.secrets.includes(PAGES_SYNC_TOKEN))
        .map(entry => entry.workload);
      expect(holders).toEqual(environment === 'production' ? ['ci-deploy-pages-dev'] : []);
    }
  });

  it('refuses a shared-only Pages sync credential while still resolving the shared keyring', () => {
    const policy = policyIndex.get('production', 'ci-deploy-pages-dev');
    if (policy === null) throw new Error('Expected a production Pages sync policy');
    const path = bundleFolder(policy).path;
    const keyring = 'NOTEBOOK_CLOUD_APP_SESSION_KEYS';
    const shared: FolderCopy = {
      entries: [
        {
          path: '/shared',
          name: PAGES_SYNC_TOKEN,
          value: 'shared-fixture',
          id: 'shared',
          version: 1,
        },
        { path: '/shared', name: keyring, value: 'keyring-fixture', id: 'keyring', version: 1 },
      ],
      refused: [],
    };
    const own: FolderCopy = { entries: [], refused: [] };
    const names = [PAGES_SYNC_TOKEN, keyring];
    const sharedOnly = resolveWorkloadSecrets(
      path,
      names,
      own,
      shared,
      policy.aliases,
      policy.localOnlySecrets
    );
    expect(sharedOnly.missing).toEqual([PAGES_SYNC_TOKEN]);
    expect(sharedOnly.secrets).not.toHaveProperty(PAGES_SYNC_TOKEN);
    expect(sharedOnly.secrets[keyring]?.source).toBe('shared');

    own.entries.push({ path, name: PAGES_SYNC_TOKEN, value: 'own-fixture', id: 'own', version: 1 });
    expect(
      resolveWorkloadSecrets(path, names, own, shared, policy.aliases, policy.localOnlySecrets)
    ).toMatchObject({
      secrets: { [PAGES_SYNC_TOKEN]: { value: 'own-fixture', source: 'own' } },
      missing: [],
    });
  });

  it('keeps the exact production deploy and catalog grants', () => {
    for (const [workload, groups] of [
      [
        'ci-deploy-cloud',
        [
          ['Workers Scripts Write', 'account'],
          ['Workers Containers Write', 'account'],
          ['Workers Routes Write', 'zone'],
          ['Zone Read', 'zone'],
          ['Queues Write', 'account'],
          ['D1 Write', 'account'],
          ['Workers R2 Storage Write', 'account'],
        ],
      ],
      [
        'ci-deploy-cloud-runtime',
        [
          ['Workers Containers Write', 'account'],
          ['Workers R2 Storage Write', 'account'],
        ],
      ],
      [
        'ci-deploy-cloud-mcp-catalog',
        [
          ['Vectorize Write', 'account'],
          ['Vectorize Read', 'account'],
          ['Workers AI Read', 'account'],
          ['Workers AI Write', 'account'],
        ],
      ],
    ] as const) {
      const grant = policyIndex.get('production', workload)?.dynamic[0];
      expect(
        grant?.grant === 'cloudflare-deploy' &&
          grant.permissionGroups.map(group => [group.name, group.scope]),
        workload
      ).toEqual(groups);
      if (workload !== 'ci-deploy-cloud') expect(grant).toMatchObject({ zones: [] });
    }
  });

  it('keep every grant within the design limits, and count the Worker deploys per run', () => {
    const production = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    expect(production).toMatchObject({
      maxActive: 2,
      maxPerHour: 12,
      maxPerRun: 40,
      ttlSeconds: 3600,
    });
    const staging = policyIndex.get('staging', 'ci-deploy-cloud-staging')?.dynamic[0];
    expect(staging).toMatchObject({
      maxActive: 2,
      maxPerHour: 12,
      maxPerRun: 16,
      ttlSeconds: 3600,
    });
    expect(staging).toMatchObject({
      zones: ['9f7103cbcadbe93a052c120f231e8507'],
      intendedRoutes: [],
    });
    expect(
      staging?.grant === 'cloudflare-deploy' &&
        staging.permissionGroups.map(group => [group.id, group.name, group.scope])
    ).toEqual([
      ['e086da7e2179491d91ee5f35b3ca210a', 'Workers Scripts Write', 'account'],
      ['366f57075ffc42689627bcf8242a1b6d', 'Queues Write', 'account'],
      ['2072033d694d415a936eaeb94e6405b8', 'Workers Routes Read', 'zone'],
      ['c8fed203ed3043cba015a93ad1616f1f', 'Zone Read', 'zone'],
    ]);
  });

  it('accept workflow_run with the other events and production for the carved-out deploy files (Q71b)', () => {
    expect(load(deployPolicy()).has('ci-deploy-x')).toBe(true);
    expect(
      load(
        deployPolicy({ workflow: RUNTIME_PUBLISH, events: '[workflow_run, workflow_dispatch]' })
      ).has('ci-deploy-x')
    ).toBe(true);
    expect(Q71_CLOUDFLARE_DEPLOY_CARVE_OUT.jobWorkflowRefs).toEqual([
      DEPLOY_WORKERS,
      RUNTIME_PUBLISH,
    ]);
  });

  it.each([
    [
      'another workflow file',
      { workflow: 'Kilo-Org/cloud/.github/workflows/ci.yml@refs/heads/main' },
      'accepts no other event',
    ],
    ['another repository id', { repositoryId: '1145038392' }, 'accepts no other event'],
    ['push among the events', { events: '[workflow_run, push]' }, 'accepts no other event'],
    [
      'a secret beside the deploy grant',
      {
        rest: `secrets: [SOME_SECRET]
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: ${SCRIPTS}, name: Workers Scripts Write, scope: account }
    intendedScripts: [x]
    maxActive: 1
    maxPerHour: 12
`,
      },
      'accepts no other event',
    ],
    ['no deploy grant', { rest: 'secrets: []\n' }, 'accepts no other event'],
  ])('keep the Q71 rule for %s', (_name, parts, message) => {
    expect(() => load(deployPolicy(parts))).toThrow(message);
    expect(() => load(deployPolicy(parts))).toThrow('cannot grant production');
  });

  it('keep the environment binding a workflow_run policy needs', () => {
    expect(() => load(deployPolicy({ environments: '[staging]', environment: '' }))).toThrow(
      'a github-oidc policy that accepts workflow_run must bind identity.environment'
    );
  });

  it('share no identity: one policy per GitHub environment and workflow file', () => {
    expect(() =>
      loadPolicies({
        'ci-deploy-x.yaml': deployPolicy(),
        'ci-deploy-y.yaml': deployPolicy().replace(
          'workload: ci-deploy-x',
          'workload: ci-deploy-y'
        ),
      })
    ).toThrow('declare the same identity');
  });

  it('refuse a set of deploy policies whose tokens together could exceed an environment share', () => {
    const second = deployPolicy({
      workflow: RUNTIME_PUBLISH,
      events: '[workflow_run, workflow_dispatch]',
    }).replace('workload: ci-deploy-x', 'workload: ci-deploy-y');
    // 2 x 40 twice: 160 tokens at once, against 100.
    expect(() =>
      loadPolicies({ 'ci-deploy-x.yaml': deployPolicy(), 'ci-deploy-y.yaml': second })
    ).toThrow(
      "the production cloudflare-deploy policies may hold 160 tokens at once, above the environment's share of 100"
    );
    // The shipped set fits: 2 x 40 + bouncer 2 + runtime 1 + catalog 1 in production.
    expect(policyIndex.has('ci-deploy-cloud')).toBe(true);
  });
});

describe('deploy-workers.yml caller pins', () => {
  const STS_ISSUER = 'https://sts.test';
  const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
  const WORKFLOWS = 'Kilo-Org/cloud/.github/workflows';

  function claims(environment: string, caller: string): Record<string, string> {
    return {
      sub: `repo:Kilo-Org@201822503/cloud@1145038391:environment:${environment}`,
      repository: 'Kilo-Org/cloud',
      repository_id: '1145038391',
      repository_owner_id: '201822503',
      environment,
      ref: 'refs/heads/main',
      event_name: 'workflow_dispatch',
      job_workflow_ref: DEPLOY_WORKERS,
      workflow_ref: `${WORKFLOWS}/${caller}.yml@refs/heads/main`,
      run_id: '4242',
    };
  }

  it.each([
    [
      'ci-deploy-cloud',
      'production',
      'production',
      ['deploy-production', 'worker-version-deploy', 'deploy-workers'],
    ],
    ['ci-deploy-cloud-staging', 'staging', 'staging', ['deploy-staging', 'deploy-workers']],
  ] as const)(
    'admits only the pinned callers of %s, and refuses any other workflow',
    async (workload, stsEnvironment, githubEnvironment, callers) => {
      expect(policyIndex.get(stsEnvironment, workload)?.identity, workload).toMatchObject({
        callerWorkflowRefs: callers.map(caller => `${WORKFLOWS}/${caller}.yml@refs/heads/main`),
      });
      const github = await createProvider(GITHUB_ISSUER, STS_ISSUER);
      const verifier = new IdentityVerifier({
        policies: policyIndex.all(),
        environment: stsEnvironment,
        audience: STS_ISSUER,
        fetch: providerFetch([github]).fetch,
      });
      for (const caller of callers) {
        expect(
          await verifier.verify(await signToken(github, claims(githubEnvironment, caller))),
          caller
        ).toMatchObject({ status: 'verified', workload });
      }
      for (const caller of ['stale-prs', 'ci', 'deploy-production-staging']) {
        expect(
          await verifier.verify(await signToken(github, claims(githubEnvironment, caller))),
          caller
        ).toMatchObject({
          status: 'denied',
          reason: 'identity_rejected',
          subject: { actor: workload, claims: { caller_workflow: 'mismatch' } },
        });
      }
      const { workflow_ref: _missing, ...withoutCaller } = claims(
        githubEnvironment,
        'deploy-workers'
      );
      expect(await verifier.verify(await signToken(github, withoutCaller))).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: workload, claims: { caller_workflow: 'missing' } },
      });
    }
  );
});
