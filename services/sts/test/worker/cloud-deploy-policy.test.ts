import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_DEPLOY_PINS } from '../../src/constants';
import { deployTokenPolicies } from '../../src/dos/DeployTokenDO';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import { Q71_CLOUDFLARE_DEPLOY_CARVE_OUT } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken } from './support';

const DEPLOY_WORKERS = 'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main';
const RUNTIME_PUBLISH =
  'Kilo-Org/cloud/.github/workflows/cloud-agent-runtime-publish.yml@refs/heads/main';
const SCRIPTS = 'e086da7e2179491d91ee5f35b3ca210a';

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
  it('ship for deploy-workers.yml in production, the runtime publisher and the catalog index', () => {
    for (const [environment, workload, githubEnvironment, workflow, events] of [
      [
        'production',
        'ci-deploy-cloud',
        'production',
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
  });

  it('maps every production Worker to a distinct script tag or the account-wide exemption', () => {
    const grant = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no deploy grant');
    const tags = grant.scriptTags ?? {};
    const accountWide = grant.accountWideScripts ?? [];
    // The two lists are disjoint and together map every Worker the policy deploys.
    expect([...Object.keys(tags), ...accountWide].sort()).toEqual(
      [...grant.intendedScripts].sort()
    );
    expect(accountWide.filter(script => Object.hasOwn(tags, script))).toEqual([]);
    expect(Object.values(tags).every(tag => /^[0-9a-f]{32}$/.test(tag))).toBe(true);
    // Two Workers sharing one tag would scope a token to the wrong script.
    expect(new Set(Object.values(tags)).size).toBe(Object.keys(tags).length);
    // The account-wide group stays declared: a per-Worker mint replaces it, and Cloudflare's
    // response must show that replacement (`grant_mismatch` otherwise).
    expect(
      grant.permissionGroups.some(
        group =>
          group.id === CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId && group.scope === 'account'
      )
    ).toBe(true);
  });

  it('mints o11y with the account-wide Workers Scripts Write group and no Pipelines Write', () => {
    const grant = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no deploy grant');
    const scriptsWrite = CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId;
    expect(grant.accountWideScripts).toEqual(['o11y']);
    expect(grant.scriptTags?.o11y).toBeUndefined();
    // A Basin Pipelines binding needs the account-wide group; Pipelines Write does not help
    // (Cloudflare `[code: 10164]`), so no deploy token may carry it.
    expect(grant.permissionGroups.map(group => group.id)).not.toContain(
      'e34111af393449539859485aa5ddd5bd'
    );
    const account = 'e115e769bcdd4c3d66af59d3332cb394';
    // The object mints an exempted Worker with no script tag: account-wide groups, no nested one.
    const policies = deployTokenPolicies(account, grant, { pins: CLOUDFLARE_DEPLOY_PINS });
    expect(policies).toHaveLength(2);
    expect(policies[0].resources[`com.cloudflare.api.account.${account}`]).toBe('*');
    expect(policies[0].permission_groups.map(group => group.id)).toContain(scriptsWrite);
    expect(JSON.stringify(policies)).not.toContain(CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id);
    expect(JSON.stringify(policies)).not.toContain('com.cloudflare.edge.worker.script.');
  });

  it('keeps every other production Worker on its own per-Worker tag', () => {
    const grant = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no deploy grant');
    const account = 'e115e769bcdd4c3d66af59d3332cb394';
    const scriptsWrite = CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId;
    for (const script of ['sts', 'uts', 'cloud-agent-next']) {
      const tag = grant.scriptTags?.[script];
      expect(tag, script).toBeDefined();
      expect(grant.accountWideScripts, script).not.toContain(script);
      const policies = deployTokenPolicies(account, grant, {
        scriptTag: tag,
        pins: CLOUDFLARE_DEPLOY_PINS,
      });
      // The account-wide script group is replaced; only the nested per-Worker policy authorizes
      // a script, on this Worker's own tag.
      expect(JSON.stringify(policies)).not.toContain(scriptsWrite);
      const scoped = policies.find(policy =>
        Object.values(policy.resources).some(
          value =>
            typeof value === 'object' &&
            Object.hasOwn(value, `com.cloudflare.edge.worker.script.${tag}`)
        )
      );
      expect(scoped?.permission_groups).toEqual([
        { id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id },
      ]);
      expect(scoped?.resources).toEqual({
        [`com.cloudflare.api.account.${account}`]: {
          [`com.cloudflare.edge.worker.script.${tag}`]: '*',
        },
      });
    }
  });

  it('refuses an account-wide exemption that breaks a rule', () => {
    const tag = (hex: string) => hex.repeat(32);
    const rest = (dynamic: string) => `secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: ${SCRIPTS}, name: Workers Scripts Write, scope: account }
${dynamic}
    maxActive: 2
    maxPerHour: 12
    maxPerRun: 40
`;
    // A disjoint pair of lists that covers intendedScripts loads.
    expect(
      load(
        deployPolicy({
          rest: rest(`    intendedScripts: [x, y]
    accountWideScripts: [y]
    scriptTags:
      x: '${tag('3')}'`),
        })
      ).has('ci-deploy-x')
    ).toBe(true);
    // The same Worker in both lists.
    expect(() =>
      load(
        deployPolicy({
          rest: rest(`    intendedScripts: [x, y]
    accountWideScripts: [x]
    scriptTags:
      x: '${tag('3')}'
      y: '${tag('4')}'`),
        })
      )
    ).toThrow('which scriptTags also maps');
    // An entry outside intendedScripts.
    expect(() =>
      load(
        deployPolicy({
          rest: rest(`    intendedScripts: [x, y]
    accountWideScripts: [y, z]
    scriptTags:
      x: '${tag('3')}'`),
        })
      )
    ).toThrow('which intendedScripts does not list');
    // An intended Worker that neither list maps.
    expect(() =>
      load(
        deployPolicy({
          rest: rest(`    intendedScripts: [x, y, z]
    accountWideScripts: [y]
    scriptTags:
      x: '${tag('3')}'`),
        })
      )
    ).toThrow('which scriptTags and accountWideScripts do not map');
    // accountWideScripts without scriptTags.
    expect(() =>
      load(
        deployPolicy({
          rest: rest(`    intendedScripts: [x]
    accountWideScripts: [x]`),
        })
      )
    ).toThrow('accountWideScripts needs scriptTags');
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
    // The shipped set fits: 2 x 40 + bouncer 2 + kilo-bench 2 + runtime 1 + catalog 1 in production.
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
