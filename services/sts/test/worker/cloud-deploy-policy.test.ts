import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import {
  STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH,
  STS_TOKEN_HTTP_PATH,
} from '@kilocode/sts-contracts';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveWorkloadSecrets, type FolderCopy } from '../../src/bundle/resolve';
import {
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID,
} from '../../src/constants';
import { selectDeployTokenScriptTags } from '../../src/deploy-tokens/script-selection';
import { deployGrantFingerprintSource, deployTokenPolicies } from '../../src/dos/DeployTokenDO';
import { handleRequest } from '../../src/http';
import { IdentityVerifier } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import compiled from '../../src/policy/compiled.generated.json';
import { loadPolicies, loadPolicyDocuments, policyIdentityDigest } from '../../src/policy/load';
import {
  bundleFolder,
  policyFileProblems,
  Q71_CLOUDFLARE_DEPLOY_CARVE_OUT,
  type GithubIdentity,
} from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { env } from './test-env';

const DEPLOY_WORKERS = 'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main';
const RUNTIME_PUBLISH =
  'Kilo-Org/cloud/.github/workflows/cloud-agent-runtime-publish.yml@refs/heads/main';
const DEPLOY_STS = 'Kilo-Org/cloud/.github/workflows/deploy-sts.yml@refs/heads/main';
const DEPLOY_UTS = 'Kilo-Org/cloud/.github/workflows/deploy-uts.yml@refs/heads/main';
const DEPLOY_UTS_FEED = 'Kilo-Org/cloud/.github/workflows/deploy-uts-feed.yml@refs/heads/main';
const DEPLOY_AUDIT_RELAY =
  'Kilo-Org/cloud/.github/workflows/deploy-audit-relay.yml@refs/heads/main';
const DEPLOY_INTERNAL_READ_PROXY =
  'Kilo-Org/cloud/.github/workflows/deploy-internal-read-proxy.yml@refs/heads/main';
const DEPLOY_CLOUD_AGENT_NEXT =
  'Kilo-Org/cloud/.github/workflows/deploy-cloud-agent-next.yml@refs/heads/main';
const ACCOUNT = 'e115e769bcdd4c3d66af59d3332cb394';
const KILOAPPS_ZONE = '9f7103cbcadbe93a052c120f231e8507';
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
      - { id: 09b2857d1c31407795e75e3fed8617a1, name: D1 Write, scope: account }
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
      for (const other of ['development', 'production'] as const) {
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
      maxPerRun: 36,
      ttlSeconds: 3600,
    });
    // The runtime publisher runs once per main merge, one token at a time, revoked when it ends.
    expect(policyIndex.get('production', 'ci-deploy-cloud-runtime')?.dynamic[0]).toMatchObject({
      maxActive: 1,
      maxPerHour: 30,
      ttlSeconds: 2700,
    });
  });

  it('maps every production Worker to a distinct script tag for a per-Worker mint', () => {
    const grant = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no deploy grant');
    const tags = grant.scriptTags ?? {};
    expect(Object.keys(tags).sort()).toEqual([...grant.intendedScripts].sort());
    expect(Object.values(tags).every(tag => /^[0-9a-f]{32}$/.test(tag))).toBe(true);
    // Two Workers sharing one tag would scope a token to the wrong script.
    expect(new Set(Object.values(tags)).size).toBe(grant.intendedScripts.length);
    // The account-wide group stays declared: a per-Worker mint replaces it, and Cloudflare's
    // response must show that replacement (`grant_mismatch` otherwise).
    expect(
      grant.permissionGroups.some(
        group =>
          group.id === CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId && group.scope === 'account'
      )
    ).toBe(true);
    expect(Object.keys(grant.permissionGroupsByScript ?? {}).sort()).toEqual(
      [...grant.intendedScripts].sort()
    );
    expect(
      deployTokenPolicies(ACCOUNT, grant, {
        scriptTags: [tags['models-health-check']],
        pins: CLOUDFLARE_DEPLOY_PINS,
        script: 'models-health-check',
      })
    ).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id }],
        resources: {
          [`com.cloudflare.api.account.${ACCOUNT}`]: {
            [`com.cloudflare.edge.worker.script.${tags['models-health-check']}`]: '*',
          },
        },
      },
    ]);
    expect(
      deployTokenPolicies(ACCOUNT, grant, {
        scriptTags: [tags['auto-routing-benchmark']],
        pins: CLOUDFLARE_DEPLOY_PINS,
        script: 'auto-routing-benchmark',
      })
    ).toEqual([
      {
        effect: 'allow',
        permission_groups: [
          { id: 'bdbcd690c763475a985e8641dddc09f7' },
          { id: '366f57075ffc42689627bcf8242a1b6d' },
          { id: '09b2857d1c31407795e75e3fed8617a1' },
        ],
        resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id }],
        resources: {
          [`com.cloudflare.api.account.${ACCOUNT}`]: {
            [`com.cloudflare.edge.worker.script.${tags['auto-routing-benchmark']}`]: '*',
          },
        },
      },
      {
        effect: 'allow',
        permission_groups: [
          { id: CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID },
          { id: 'c8fed203ed3043cba015a93ad1616f1f' },
        ],
        resources: { [`com.cloudflare.api.account.zone.${KILOAPPS_ZONE}`]: '*' },
      },
    ]);
  });

  it('scopes o11y to its pinned script tag and narrowed groups in the shared deploy policy', () => {
    const shared = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (shared?.grant !== 'cloudflare-deploy') throw new Error('no deploy grant');
    expect(shared.intendedScripts).toContain('o11y');
    expect(shared.scriptTags?.o11y).toBe('fa9a63ef34fa44b0b1864607e03bcb56');
    expect(shared.permissionGroupsByScript?.o11y).toEqual([
      CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId,
      CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID,
      'c8fed203ed3043cba015a93ad1616f1f',
    ]);
    const policies = deployTokenPolicies(ACCOUNT, shared, {
      scriptTags: ['fa9a63ef34fa44b0b1864607e03bcb56'],
      pins: CLOUDFLARE_DEPLOY_PINS,
      script: 'o11y',
    });
    expect(policies).toHaveLength(2);
    expect(policies[0]?.permission_groups).toEqual([
      { id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id },
    ]);
    expect(policies[1]?.permission_groups).toEqual([
      { id: CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID },
      { id: 'c8fed203ed3043cba015a93ad1616f1f' },
    ]);
    expect(policyIndex.get('production', 'ci-deploy-o11y')).toBeNull();
  });

  it('registers sts, uts, uts-feed, audit-relay, internal-read-proxy and cloud-agent-next dedicated identities, one script tag each', () => {
    // uts and uts-feed deploy from these policies today; ci-deploy-sts is staged for the Phase 2
    // cutover and already registered so the switch is a workflow-only follow-up.
    const dedicated = [
      {
        workload: 'ci-deploy-sts',
        workflow: DEPLOY_STS,
        script: 'sts',
        tag: '1c85818c62ee49379f27b2592db9330a',
        permissionSet: 'cloud-sts-deploy',
        queues: true,
        zones: ['9015982a6cbafaed20fc9ed84b5fdaca'],
        ttlSeconds: 1800,
        maxActive: 2,
      },
      {
        workload: 'ci-deploy-uts',
        workflow: DEPLOY_UTS,
        script: 'uts',
        tag: 'b9f7077af4ae4addbe235d82385fe75f',
        permissionSet: 'cloud-uts-deploy',
        queues: true,
        ttlSeconds: 900,
      },
      {
        workload: 'ci-deploy-uts-feed',
        workflow: DEPLOY_UTS_FEED,
        script: 'uts-feed',
        tag: '944c7e786101476f93d024c78517d17b',
        permissionSet: 'cloud-uts-feed-deploy',
        queues: false,
        ttlSeconds: 1500,
      },
      {
        workload: 'ci-deploy-audit-relay',
        workflow: DEPLOY_AUDIT_RELAY,
        script: 'audit-relay',
        tag: '154c59e51d944e0bbd17e07a3eb5e334',
        permissionSet: 'cloud-audit-relay-deploy',
        queues: true,
        r2: true,
        events: ['schedule', 'workflow_dispatch'],
      },
      {
        workload: 'ci-deploy-internal-read-proxy',
        workflow: DEPLOY_INTERNAL_READ_PROXY,
        script: 'internal-read-proxy',
        tag: 'cec5847b0e364a1389272729d561a5cf',
        permissionSet: 'cloud-internal-read-proxy-deploy',
        queues: true,
      },
      {
        workload: 'ci-deploy-cloud-agent-next',
        workflow: DEPLOY_CLOUD_AGENT_NEXT,
        script: 'cloud-agent-next',
        tag: 'c9d11be997b14c28934f5ba5161bfa96',
        permissionSet: 'cloud-cloud-agent-next-deploy',
        queues: true,
        r2: true,
        containers: true,
        zones: ['1417bcc629d528e478b1da6615ea3799', '947a49e543b03ac79e48ac4d37159165'],
        intendedRoutes: ['*.cloud-agent.kiloapps.ai/*'],
        maxPerRun: 4,
      },
    ] as const;
    const callers = [
      'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
      'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
      'Kilo-Org/cloud/.github/workflows/worker-version-deploy.yml@refs/heads/main',
    ];
    for (const entry of dedicated) {
      const { workload, workflow, script, tag, permissionSet, queues } = entry;
      const r2 = 'r2' in entry ? entry.r2 : false;
      const containers = 'containers' in entry ? entry.containers : false;
      const zones = 'zones' in entry ? entry.zones : [KILOAPPS_ZONE];
      const intendedRoutes = 'intendedRoutes' in entry ? entry.intendedRoutes : [];
      const entryMaxPerRun = 'maxPerRun' in entry ? entry.maxPerRun : 2;
      const ttlSeconds = 'ttlSeconds' in entry ? entry.ttlSeconds : 3600;
      const maxActive = 'maxActive' in entry ? entry.maxActive : 1;
      const maxPerHour = 12;
      const events =
        'events' in entry ? entry.events : ['workflow_run', 'schedule', 'workflow_dispatch'];
      const policy = policyIndex.get('production', workload);
      if (policy?.identity.kind !== 'github-oidc') throw new Error(`${workload} is github-oidc`);
      expect(policy.identity).toMatchObject({
        jobWorkflowRefs: [workflow],
        callerWorkflowRefs: callers,
        events,
      });
      const grant = policy.dynamic[0];
      expect(grant).toMatchObject({
        grant: 'cloudflare-deploy',
        permissionSet,
        zones,
        intendedScripts: [script],
        intendedRoutes,
        ttlSeconds,
        maxActive,
        maxPerHour,
        maxPerRun: entryMaxPerRun,
      });
      if (grant?.grant !== 'cloudflare-deploy') throw new Error(`${workload} deploy grant`);
      expect(grant.scriptTags).toEqual({ [script]: tag });
      // The policy maps no other Worker's tag, so a mint naming one cannot be scoped to it.
      for (const other of [
        'sts',
        'uts',
        'uts-feed',
        'o11y',
        'audit-relay',
        'internal-read-proxy',
        'cloud-agent-next',
      ]) {
        if (other !== script) expect(grant.scriptTags?.[other]).toBeUndefined();
      }
      expect(grant.permissionGroups.map(group => [group.name, group.scope])).toEqual([
        ['Workers Scripts Write', 'account'],
        ...(containers ? [['Workers Containers Write', 'account'] as const] : []),
        ['Workers Routes Write', 'zone'],
        ['Zone Read', 'zone'],
        ...(queues ? [['Queues Write', 'account'] as const] : []),
        ...(r2 ? [['Workers R2 Storage Write', 'account'] as const] : []),
      ]);
      // The mint replaces the account-wide script group with the per-Worker group on this tag.
      const policies = deployTokenPolicies(ACCOUNT, grant, {
        scriptTags: [tag],
        pins: CLOUDFLARE_DEPLOY_PINS,
      });
      expect(JSON.stringify(policies)).not.toContain(CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId);
      expect(policies).toContainEqual({
        effect: 'allow',
        permission_groups: [{ id: CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id }],
        resources: {
          [`com.cloudflare.api.account.${ACCOUNT}`]: {
            [`com.cloudflare.edge.worker.script.${tag}`]: '*',
          },
        },
      });
      expect(policies.some(item => JSON.stringify(item).includes(zones[0]))).toBe(true);
    }
  });

  it('pins the reserved script tags to their dedicated workloads and script names', () => {
    expect(CLOUDFLARE_DEPLOY_PINS.reservedScriptTags).toEqual({
      '1c85818c62ee49379f27b2592db9330a': { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
      b9f7077af4ae4addbe235d82385fe75f: { script: 'uts', ownerWorkload: 'ci-deploy-uts' },
      '944c7e786101476f93d024c78517d17b': {
        script: 'uts-feed',
        ownerWorkload: 'ci-deploy-uts-feed',
      },
      '154c59e51d944e0bbd17e07a3eb5e334': {
        script: 'audit-relay',
        ownerWorkload: 'ci-deploy-audit-relay',
      },
      cec5847b0e364a1389272729d561a5cf: {
        script: 'internal-read-proxy',
        ownerWorkload: 'ci-deploy-internal-read-proxy',
      },
      c9d11be997b14c28934f5ba5161bfa96: {
        script: 'cloud-agent-next',
        ownerWorkload: 'ci-deploy-cloud-agent-next',
      },
    });
    // The dedicated owners still load cleanly under those pins (policyIndex itself is built
    // by the loader, so a reserved-tag refusal would have failed this file's import).
    for (const workload of [
      'ci-deploy-sts',
      'ci-deploy-uts',
      'ci-deploy-uts-feed',
      'ci-deploy-audit-relay',
      'ci-deploy-internal-read-proxy',
      'ci-deploy-cloud-agent-next',
    ]) {
      const policy = policyIndex.get('production', workload);
      if (policy === null) throw new Error(`no ${workload} policy`);
      expect(policyFileProblems(policy).join('\n'), workload).not.toContain('reserved script tag');
    }
    // Empty reserved pins fail closed at load, not open.
    const shared = policyIndex.get('production', 'ci-deploy-cloud');
    if (shared === null) throw new Error('no ci-deploy-cloud policy');
    expect(
      policyFileProblems(shared, undefined, {
        ...CLOUDFLARE_DEPLOY_PINS,
        reservedScriptTags: {},
      }).join('\n')
    ).toContain('CLOUDFLARE_DEPLOY_PINS pins no reserved script tags');
  });

  it.each([
    ['innocent-worker', '1c85818c62ee49379f27b2592db9330a', 'sts', 'ci-deploy-sts'],
    ['sts', '1c85818c62ee49379f27b2592db9330a', 'sts', 'ci-deploy-sts'],
    ['innocent-worker', 'b9f7077af4ae4addbe235d82385fe75f', 'uts', 'ci-deploy-uts'],
    ['innocent-worker', '944c7e786101476f93d024c78517d17b', 'uts-feed', 'ci-deploy-uts-feed'],
    ['innocent-worker', '154c59e51d944e0bbd17e07a3eb5e334', 'audit-relay', 'ci-deploy-audit-relay'],
    [
      'innocent-worker',
      'cec5847b0e364a1389272729d561a5cf',
      'internal-read-proxy',
      'ci-deploy-internal-read-proxy',
    ],
    [
      'innocent-worker',
      'c9d11be997b14c28934f5ba5161bfa96',
      'cloud-agent-next',
      'ci-deploy-cloud-agent-next',
    ],
  ])(
    'refuses a non-owner grant mapping %s to the reserved tag of %s at load',
    (script, tag, reservedScript, owner) => {
      const source = deployPolicy({
        rest: `secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: 09b2857d1c31407795e75e3fed8617a1, name: D1 Write, scope: account }
    intendedScripts: [${script}]
    scriptTags: { ${script}: '${tag}' }
    maxActive: 2
    maxPerHour: 12
    maxPerRun: 40
`,
      });
      expect(() => load(source)).toThrow(
        `scriptTags maps ${script} to the script tag of ${reservedScript}, which is reserved for ${owner}`
      );
    }
  );

  it('refuses a non-owner grant mapping the audit-relay script name to another tag at load', () => {
    const source = deployPolicy({
      rest: `secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: 09b2857d1c31407795e75e3fed8617a1, name: D1 Write, scope: account }
    intendedScripts: [audit-relay]
    scriptTags: { audit-relay: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    maxActive: 2
    maxPerHour: 12
    maxPerRun: 40
`,
    });
    expect(() => load(source)).toThrow(
      'workload ci-deploy-x maps the audit-relay script tag; only ci-deploy-audit-relay may'
    );
  });

  it('refuses a non-owner grant mapping the internal-read-proxy script name to another tag at load', () => {
    const source = deployPolicy({
      rest: `secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: 09b2857d1c31407795e75e3fed8617a1, name: D1 Write, scope: account }
    intendedScripts: [internal-read-proxy]
    scriptTags: { internal-read-proxy: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    maxActive: 2
    maxPerHour: 12
    maxPerRun: 40
`,
    });
    expect(() => load(source)).toThrow(
      'workload ci-deploy-x maps the internal-read-proxy script tag; only ci-deploy-internal-read-proxy may'
    );
  });

  it('refuses a non-owner grant mapping the cloud-agent-next script name to another tag at load', () => {
    const source = deployPolicy({
      rest: `secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: x
    permissionGroups:
      - { id: 09b2857d1c31407795e75e3fed8617a1, name: D1 Write, scope: account }
    intendedScripts: [cloud-agent-next]
    scriptTags: { cloud-agent-next: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    maxActive: 2
    maxPerHour: 12
    maxPerRun: 40
`,
    });
    expect(() => load(source)).toThrow(
      'workload ci-deploy-x maps the cloud-agent-next script tag; only ci-deploy-cloud-agent-next may'
    );
  });

  it('refuses the owner workload mapping its reserved tag under a wrong script name at load', () => {
    const owner = policyIndex.get('production', 'ci-deploy-sts');
    if (owner === null) throw new Error('no ci-deploy-sts policy');
    const grant = owner.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no ci-deploy-sts grant');
    // Right workload, wrong name: ci-deploy-sts owns this tag only as `sts`.
    const wrong = {
      ...owner,
      dynamic: [
        {
          ...grant,
          intendedScripts: ['innocent-worker'],
          scriptTags: { 'innocent-worker': '1c85818c62ee49379f27b2592db9330a' },
        },
      ],
    };
    expect(policyFileProblems(wrong).join('\n')).toContain(
      'scriptTags maps innocent-worker to the script tag of sts, which is reserved for ci-deploy-sts'
    );
  });

  it('refuses an owner workload whose reserved script drifts from its pinned tag, and a non-owner using the reserved script name', () => {
    const owner = policyIndex.get('production', 'ci-deploy-sts');
    if (owner === null) throw new Error('no ci-deploy-sts policy');
    const grant = owner.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no ci-deploy-sts grant');
    const drifted = {
      ...owner,
      dynamic: [
        {
          ...grant,
          intendedScripts: ['sts'],
          scriptTags: { sts: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        },
      ],
    };
    expect(policyFileProblems(drifted).join('\n')).toContain(
      'ci-deploy-sts must map its reserved script sts to the reserved script tag 1c85818c62ee49379f27b2592db9330a'
    );
    const borrowedName = {
      ...owner,
      workload: 'ci-deploy-other',
      identity: { kind: 'worker-binding' as const },
      dynamic: [
        {
          ...grant,
          intendedScripts: ['sts'],
          scriptTags: { sts: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        },
      ],
    };
    expect(policyFileProblems(borrowedName).join('\n')).toContain(
      'workload ci-deploy-other maps the sts script tag; only ci-deploy-sts may'
    );
  });

  it('fails Custom Domain zone checks closed when the named zone binding is absent', () => {
    const bouncer = policyIndex.get('production', 'ci-deploy-bouncer');
    if (bouncer === null) throw new Error('no ci-deploy-bouncer policy');
    expect(
      policyFileProblems(bouncer, undefined, {
        ...CLOUDFLARE_DEPLOY_PINS,
        namedZones: {},
      }).join('\n')
    ).toContain('Workers Routes Write requires zone patterns');
  });

  it('refuses the shared deploy identity a scoped token for sts, uts, uts-feed, audit-relay, internal-read-proxy or cloud-agent-next', () => {
    const shared = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (shared?.grant !== 'cloudflare-deploy') throw new Error('no shared deploy grant');
    for (const script of [
      'sts',
      'uts',
      'uts-feed',
      'audit-relay',
      'internal-read-proxy',
      'cloud-agent-next',
    ]) {
      expect(shared.intendedScripts).not.toContain(script);
      expect(Object.hasOwn(shared.scriptTags ?? {}, script)).toBe(false);
      expect(shared.scriptTags?.[script]).toBeUndefined();
    }
    // DeployTokenDO.mint fails closed on a missing mapping (`script_not_allowed`), so a job under
    // the shared identity cannot obtain the account-wide set by naming one of these Workers.
    expect(shared.allowAllScripts).toBeUndefined();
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
      DEPLOY_STS,
      DEPLOY_UTS,
      DEPLOY_UTS_FEED,
      DEPLOY_AUDIT_RELAY,
      DEPLOY_INTERNAL_READ_PROXY,
      DEPLOY_CLOUD_AGENT_NEXT,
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
    expect(() => load(deployPolicy({ environments: '[development]', environment: '' }))).toThrow(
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

  it('refuses account-wide scripts outside the pinned exceptions, even under another label', () => {
    const unscoped = deployPolicy().replace('09b2857d1c31407795e75e3fed8617a1', SCRIPTS);
    expect(() => load(unscoped)).toThrow('Workers Scripts Write requires scriptTags');
  });

  it('refuses Workers Routes Write without an intended zone route, even under another label', () => {
    const routesWriteWithoutRoute = deployPolicy().replace(
      '    intendedScripts: [x]',
      `      - { id: '28f4b596e7d643029c524985477ae49a', name: Zone Read, scope: zone }
    zones: ['${KILOAPPS_ZONE}']
    intendedScripts: [x]`
    );
    expect(() => load(routesWriteWithoutRoute)).toThrow(
      'Workers Routes Write requires zone patterns'
    );
  });

  it('ships Bouncer with exactly two script tags and route write only on the Custom Domain zone', () => {
    const grant = policyIndex.get('production', 'ci-deploy-bouncer')?.dynamic[0];
    expect(grant).toMatchObject({
      allowAllScripts: true,
      intendedScripts: ['bouncer', 'bouncer-watch'],
      permissionGroups: [
        {
          id: 'bdbcd690c763475a985e8641dddc09f7',
          name: 'Workers Containers Write',
          scope: 'account',
        },
        {
          id: CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID,
          name: 'Workers Routes Write',
          scope: 'zone',
        },
      ],
      scriptTags: {
        bouncer: 'a542c210332645b7bad8e8424ef5cedb',
        'bouncer-watch': 'd844de0c3b4b4606bf2bc5ce8f3c381b',
      },
      zones: [KILOAPPS_ZONE],
      intendedRoutes: [],
      ttlSeconds: 900,
      maxActive: 2,
      maxPerHour: 12,
      maxPerRun: 4,
    });
  });

  it('keeps live Bouncer tokens covered across the per-run limit increase', async () => {
    const policy = policyIndex.get('production', 'ci-deploy-bouncer');
    const grant = policy?.dynamic[0];
    if (!policy || grant?.grant !== 'cloudflare-deploy') throw new Error('missing deploy grant');
    const previous = { ...grant, maxPerRun: 2 };
    expect(await policyIdentityDigest(policy)).toBe(
      await policyIdentityDigest({ ...policy, dynamic: [previous] })
    );
    expect(deployGrantFingerprintSource(grant, ACCOUNT, CLOUDFLARE_DEPLOY_PINS, undefined)).toBe(
      deployGrantFingerprintSource(previous, ACCOUNT, CLOUDFLARE_DEPLOY_PINS, undefined)
    );
  });

  it('refuses route write for a Custom Domain workload that adds another zone', () => {
    const policy = policyIndex.get('production', 'ci-deploy-bouncer');
    const grant = policy?.dynamic[0];
    if (policy === null || grant?.grant !== 'cloudflare-deploy') {
      throw new Error('missing Bouncer deploy policy');
    }
    const extraZone = '1417bcc629d528e478b1da6615ea3799'; // a permitted production zone
    const widened = { ...policy, dynamic: [{ ...grant, zones: [KILOAPPS_ZONE, extraZone] }] };
    expect(policyFileProblems(widened).join('\n')).toContain(
      'Workers Routes Write requires zone patterns'
    );
  });

  it.each<[string, Partial<GithubIdentity>]>([
    ['repository name', { repository: 'Kilo-Org/other' }],
    ['repository ID', { repositoryId: '1395255493' }],
    ['owner ID', { repositoryOwnerId: '201822504' }],
    ['GitHub environment', { environment: 'preview' }],
    ['ref', { refs: ['refs/heads/deploy'] }],
    [
      'job workflow',
      { jobWorkflowRefs: ['Kilo-Org/bouncer/.github/workflows/other.yml@refs/heads/main'] },
    ],
    ['caller workflow', { callerWorkflowRefs: [DEPLOY_WORKERS] }],
    ['event', { events: ['push', 'schedule', 'workflow_dispatch'] }],
    ['push only', { events: ['push'] }],
    ['schedule only', { events: ['schedule'] }],
    ['direct workflow', { directWorkflow: undefined }],
    ['protected ref', { requireRefProtected: undefined }],
    [
      'workflow event override',
      {
        jobWorkflowEvents: {
          'Kilo-Org/bouncer/.github/workflows/deploy.yml@refs/heads/main': ['workflow_dispatch'],
        },
      },
    ],
  ])(
    'refuses the Custom Domain route permission after changing Bouncer’s %s',
    (_field, override) => {
      const policy = policyIndex.get('production', 'ci-deploy-bouncer');
      if (policy?.identity.kind !== 'github-oidc') throw new Error('missing Bouncer deploy policy');
      const identity = { ...policy.identity, ...override };
      expect(policyFileProblems({ ...policy, identity }).join('\n')).toContain(
        'Workers Routes Write requires zone patterns'
      );
    }
  );

  it('refuses the Custom Domain route permission for a widened STS environment', () => {
    const policy = policyIndex.get('production', 'ci-deploy-bouncer');
    if (policy === null) throw new Error('missing Bouncer deploy policy');
    expect(
      policyFileProblems({ ...policy, environments: ['production', 'development'] }).join('\n')
    ).toContain('Workers Routes Write requires zone patterns');
  });

  it('refuses the Custom Domain route permission when a cloud deploy borrows a sibling workflow', () => {
    const policy = policyIndex.get('production', 'ci-deploy-uts');
    if (policy?.identity.kind !== 'github-oidc') throw new Error('missing UTS deploy policy');
    const grant = policy.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('missing UTS deploy grant');
    const identity = { ...policy.identity, jobWorkflowRefs: [DEPLOY_UTS_FEED] };
    for (const intendedRoutes of [[], ['uts.kiloapps.io/*']]) {
      expect(
        policyFileProblems({
          ...policy,
          identity,
          dynamic: [{ ...grant, intendedRoutes }],
        }).join('\n')
      ).toContain('Workers Routes Write requires zone patterns');
    }
  });

  it.each<[string, number]>([
    ['ci-deploy-uts', 900],
    ['ci-deploy-uts-feed', 1500],
  ])(
    'caps the Custom Domain route permission TTL to the workflow budget for %s',
    (workload, maxTtlSeconds) => {
      const policy = policyIndex.get('production', workload);
      if (policy?.dynamic[0]?.grant !== 'cloudflare-deploy') {
        throw new Error(`missing ${workload} deploy policy`);
      }
      const grant = policy.dynamic[0];
      expect(grant.ttlSeconds).toBe(maxTtlSeconds);
      const routeLists = [[], [`${grant.intendedScripts[0]}.kiloapps.io/*`]];
      for (const intendedRoutes of routeLists) {
        const atCap = { ...policy, dynamic: [{ ...grant, intendedRoutes }] };
        expect(policyFileProblems(atCap)).toEqual([]);
        for (const ttlSeconds of [maxTtlSeconds + 1, 3600]) {
          const raised = { ...policy, dynamic: [{ ...grant, intendedRoutes, ttlSeconds }] };
          expect(policyFileProblems(raised).join('\n')).toContain(
            `${workload} ttlSeconds is above ${maxTtlSeconds}`
          );
        }
      }
    }
  );

  it('caps the account-scoped runtime deploy token TTL to the publish job timeout', () => {
    const policy = policyIndex.get('production', 'ci-deploy-cloud-runtime');
    if (policy?.dynamic[0]?.grant !== 'cloudflare-deploy') {
      throw new Error('missing ci-deploy-cloud-runtime deploy policy');
    }
    const grant = policy.dynamic[0];
    expect(grant.ttlSeconds).toBe(2700);
    expect(policyFileProblems(policy)).toEqual([]);
    for (const ttlSeconds of [2701, 3600]) {
      const raised = { ...policy, dynamic: [{ ...grant, ttlSeconds }] };
      expect(policyFileProblems(raised).join('\n')).toContain(
        'ci-deploy-cloud-runtime ttlSeconds is above 2700'
      );
    }
  });

  it.each([
    '',
    ' ',
    'placeholder',
    '<route>',
    'example.com/<placeholder>',
    'https://example.com/?q=*',
    'example.com/*.jpg',
    'example.com/*\n',
  ])('refuses invalid intendedRoutes entries: %j', route => {
    const source = deployPolicy().replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x]\n    intendedRoutes: [${JSON.stringify(route)}]`
    );
    expect(() => load(source)).toThrow('does not match the policy schema');
  });

  it.each([
    [undefined, 'require intendedRoutesByScript'],
    ['', 'must map every intended route'],
    [
      "\n      x: ['example.com/*']\n      y: ['example.com/*']",
      'maps example.com/* more than once',
    ],
  ])('refuses ambiguous route ownership (%s)', (mapping, problem) => {
    const source = deployPolicy().replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    intendedRoutes: ['example.com/*']${mapping === undefined ? '' : `\n    intendedRoutesByScript:${mapping || ' {}'}`}`
    );
    expect(() => load(source)).toThrow(problem);
  });

  it('binds each production deploy route to its owning Worker', () => {
    expect(policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0]).toMatchObject({
      intendedRoutesByScript: {
        'kilo-ai-attribution': ['ai-attribution.kiloapps.io/*'],
        kiloclaw: ['*.kiloclaw.ai/*'],
      },
    });
    expect(policyIndex.get('production', 'ci-deploy-cloud-agent-next')?.dynamic[0]).toMatchObject({
      intendedRoutes: ['*.cloud-agent.kiloapps.ai/*'],
    });
  });

  it('accepts Cloudflare hostname and wildcard route forms', () => {
    const source = deployPolicy().replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x]
    intendedRoutes: ['example.com', '*example.com/*', 'https://*.example.com/path*']`
    );
    expect(load(source).get('production', 'ci-deploy-x')?.dynamic[0]).toMatchObject({
      intendedRoutes: ['example.com', '*example.com/*', 'https://*.example.com/path*'],
    });
  });

  it('refuse a set of deploy policies whose tokens together could exceed an environment share', () => {
    const second = deployPolicy({
      workflow: RUNTIME_PUBLISH,
      events: '[workflow_run, workflow_dispatch]',
    }).replace('workload: ci-deploy-x', 'workload: ci-deploy-y');
    // 2 x 40 twice: 160 tokens at once, against 110.
    expect(() =>
      loadPolicies({ 'ci-deploy-x.yaml': deployPolicy(), 'ci-deploy-y.yaml': second })
    ).toThrow(
      "the production cloudflare-deploy policies may hold 160 tokens at once, above the environment's share of 110"
    );
    // Loading the shipped set checks the same aggregate cap.
    expect(policyIndex.has('ci-deploy-cloud')).toBe(true);
  });
});

describe('Bouncer deployment policy', () => {
  it('serves the shared alert webhook and Bouncer deploy query token', () => {
    const policy = policyIndex.get('production', 'ci-deploy-bouncer');
    if (!policy) throw new Error('missing Bouncer deploy policy');
    const token = 'BOUNCER_DEPLOY_AXIOM_QUERY_TOKEN';
    const webhook = 'KWF_SLACK_ALERT_WEBHOOK_URL';
    const path = bundleFolder(policy).path;
    expect(path).toBe('/ci/ci-deploy-bouncer');
    expect(policy.secrets).toEqual([webhook, token]);
    expect(policyFileProblems({ ...policy, localOnlySecrets: [token] }).join('\n')).toContain(
      'Workers Routes Write requires zone patterns'
    );
    const entry = (path: string, name: string) => ({
      path,
      name,
      value: `${path}:${name}`,
      id: `${path}/${name}`,
      version: 1,
    });
    const resolve = (entries: FolderCopy['entries']) =>
      resolveWorkloadSecrets(
        path,
        policy.secrets,
        { entries, refused: [] },
        { entries: policy.secrets.map(name => entry('/shared', name)), refused: [] },
        policy.aliases,
        policy.localOnlySecrets
      );
    expect(resolve([]).secrets).toMatchObject({
      [token]: { source: 'shared', value: `/shared:${token}` },
      [webhook]: { source: 'shared', value: `/shared:${webhook}` },
    });
    expect(resolve([entry(path, token)]).secrets).toMatchObject({
      [token]: { source: 'own', value: `${path}:${token}` },
      [webhook]: { source: 'shared', value: `/shared:${webhook}` },
    });
  });

  const STS_ISSUER = 'https://sts.test';
  const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
  const WORKFLOW = 'Kilo-Org/bouncer/.github/workflows/deploy.yml@refs/heads/main';
  const PLAN = 'ci-deploy-bouncer-plan';
  const DEPLOY = 'ci-deploy-bouncer';

  it('mints just the read role on both tags for plan, never the deploy role or an account grant', () => {
    const policy = policyIndex.get('production', PLAN);
    const grant = policy?.dynamic[0];
    const deploy = policyIndex.get('production', DEPLOY)?.dynamic[0];
    if (!policy || grant?.grant !== 'cloudflare-deploy' || deploy?.grant !== 'cloudflare-deploy') {
      throw new Error('missing Bouncer grant');
    }
    expect(policyIndex.get('development', PLAN)).toBeNull();
    expect(bundleFolder(policy).path).toBe('/ci/ci-deploy-bouncer-plan');
    expect(policy.secrets).toEqual(['BOUNCER_DEPLOY_AXIOM_QUERY_TOKEN']);
    expect(policyFileProblems({ ...policy, localOnlySecrets: policy.secrets }).join('\n')).toContain(
      'read-only Bouncer plan'
    );
    expect(policy.scopes).toEqual([]);
    expect(policy.dynamic).toHaveLength(1);
    expect(grant.permissionSet).toBe('bouncer-deploy-plan');
    const other = { ...policy, workload: 'ci-other', dynamic: [deploy] };
    expect(policyFileProblems(other).join('\n')).toContain('read-only Bouncer plan');
    expect(
      policyFileProblems({ ...policy, dynamic: [{ ...grant, maxPerRun: 2 }] }).join('\n')
    ).toContain('read-only Bouncer plan');
    expect(grant.intendedScripts).toEqual([]);
    expect(grant.scriptTags).toEqual(deploy.scriptTags);
    const selection = selectDeployTokenScriptTags(grant, undefined);
    if (!selection.ok) throw new Error('the plan must accept an empty request');
    const options = { pins: CLOUDFLARE_DEPLOY_PINS, scriptTags: selection.selectedTags };
    const resources = {
      [`com.cloudflare.api.account.${ACCOUNT}`]: {
        'com.cloudflare.edge.worker.script.a542c210332645b7bad8e8424ef5cedb': '*',
        'com.cloudflare.edge.worker.script.d844de0c3b4b4606bf2bc5ce8f3c381b': '*',
      },
    };
    expect(deployTokenPolicies(ACCOUNT, grant, options)).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: '1b68681d11f443a4979c6d08c3211f13' }],
        resources,
      },
    ]);
    expect(deployTokenPolicies(ACCOUNT, deploy, options)).toContainEqual({
      effect: 'allow',
      permission_groups: [{ id: '7e79ec33834341f28dd431ab73884400' }],
      resources,
    });
    expect(policyFileProblems({ ...policy, dynamic: [deploy] }).join('\n')).toContain(
      'read-only Bouncer plan'
    );
    expect(policyFileProblems({ ...policy, workload: 'ci-other' }).join('\n')).toContain(
      'reserved for'
    );
    expect(
      policyFileProblems({
        ...policy,
        secrets: [...policy.secrets, 'KWF_SLACK_ALERT_WEBHOOK_URL'],
      }).join('\n')
    ).toContain('read-only Bouncer plan');
  });

  it.each([true, false])(
    'rejects tag drift and write permissions even with shared tags (lazy: %s)',
    lazy => {
      const file = 'ci-deploy-bouncer-plan.yaml';
      const plan = compiled[file];
      const [grant] = plan.dynamic;
      const owner = compiled['ci-deploy-bouncer.yaml'];
      const load = (change: object) =>
        loadPolicyDocuments(
          {
            'ci-deploy-bouncer.yaml': owner,
            [file]: { ...plan, dynamic: [{ ...grant, ...change }] },
          },
          { lazy }
        );
      expect(() => load({ scriptTags: { ...grant.scriptTags, bouncer: '0'.repeat(32) } })).toThrow(
        /must read ci-deploy-bouncer/
      );
      expect(() => load({ scriptTags: { ...grant.scriptTags, extra: 'a'.repeat(32) } })).toThrow(
        /read-only Bouncer plan/
      );
      const missing = Object.fromEntries(
        Object.entries(grant.scriptTags).filter(([script]) => script !== 'bouncer')
      );
      expect(() => load({ scriptTags: missing })).toThrow(/read-only Bouncer plan/);
      for (const raised of [{ ttlSeconds: 900 }, { maxActive: 2 }, { maxPerHour: 13 }]) {
        expect(() => load(raised)).toThrow(/read-only Bouncer plan/);
      }
      expect(() => load({ permissionGroups: ['workersContainersWrite'] })).toThrow(
        /read-only Bouncer plan/
      );
      expect(() =>
        load({ permissionGroups: [...grant.permissionGroups, 'workersScriptsWrite'] })
      ).toThrow(/read-only Bouncer plan/);
      const ownerExtra = {
        ...owner,
        dynamic: owner.dynamic.map((entry, index) => {
          if (index !== 0 || entry.grant !== 'cloudflare-deploy') return entry;
          return {
            ...entry,
            intendedScripts: [...entry.intendedScripts, 'extra'],
            scriptTags: { ...entry.scriptTags, extra: 'a'.repeat(32) },
          };
        }),
      };
      expect(() =>
        loadPolicyDocuments({ 'ci-deploy-bouncer.yaml': ownerExtra, [file]: plan }, { lazy })
      ).toThrow(/must read ci-deploy-bouncer's extra tag/);
    }
  );

  function bouncerClaims(environment: string) {
    return {
      sub: `repo:Kilo-Org@201822503/bouncer@1395255492:environment:${environment}`,
      repository: 'Kilo-Org/bouncer',
      repository_id: '1395255492',
      repository_owner_id: '201822503',
      environment,
      ref: 'refs/heads/main',
      ref_protected: 'true',
      event_name: 'schedule',
      job_workflow_ref: WORKFLOW,
      workflow_ref: WORKFLOW,
      run_id: '4242',
    };
  }

  let github: TestProvider;
  beforeAll(async () => {
    github = await createProvider(GITHUB_ISSUER, STS_ISSUER);
  });

  async function bouncerClient(environment: string) {
    const token = await signToken(github, bouncerClaims(environment));
    const ctx = createExecutionContext();
    const post = (path: string, body: unknown) =>
      handleRequest(
        new Request(`${STS_ISSUER}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }),
        {
          ...env,
          STS_ENVIRONMENT: 'production',
          STS_ISSUER,
          STS_DO_CAPABILITY_KEY: 'test-bouncer-job-capability-key-0123456789',
        },
        ctx
      );
    vi.stubGlobal('fetch', providerFetch([github]).fetch);
    return { post, ctx };
  }

  it('gives the alarm only the alert webhook and denies deploy and bot tokens', async () => {
    const policy = policyIndex.get('production', 'ci-bouncer-alarm');
    expect(policy).toMatchObject({
      environments: ['production'],
      secrets: ['KWF_SLACK_ALERT_WEBHOOK_URL'],
      dynamic: [],
      scopes: [],
    });
    const { post, ctx } = await bouncerClient('bouncer-alarm');
    try {
      const deploy = await post(STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH, {});
      expect(deploy.status).toBe(403);
      expect(await deploy.json()).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
      const entry = { audience: 'uts', scope: 'uts:bot-token.mint' };
      const bot = await post(STS_TOKEN_HTTP_PATH, { tokens: [entry] });
      expect(await bot.json()).toEqual({
        status: 'ok',
        tokens: [{ ...entry, status: 'denied', reason: 'audience_not_allowed' }],
      });
      await waitOnExecutionContext(ctx);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses plan requests that select the deploy grant or name a Worker', async () => {
    const { post, ctx } = await bouncerClient('bouncer-plan');
    try {
      for (const [body, status] of [
        [{ permissionSet: 'bouncer-deploy' }, 400],
        [{ workload: DEPLOY }, 400],
        [{ script: 'bouncer' }, 403],
        [{ script: 'bouncer-watch' }, 403],
        [{ script: 'sts' }, 403],
      ] as const) {
        const response = await post(STS_CLOUDFLARE_DEPLOY_TOKEN_HTTP_PATH, body);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual(
          status === 400
            ? { status: 'invalid_request' }
            : { status: 'denied', reason: 'script_not_allowed' }
        );
      }
      await waitOnExecutionContext(ctx);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['production', DEPLOY, ['push', 'schedule']],
    ['bouncer-plan', PLAN, ['schedule']],
    ['bouncer-alarm', 'ci-bouncer-alarm', ['schedule']],
  ] as const)(
    'admits only the direct protected-main events for %s',
    async (environment, workload, events) => {
      const verifier = new IdentityVerifier({
        policies: policyIndex.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: providerFetch([github]).fetch,
      });
      const claims = bouncerClaims(environment);
      const verify = async (overrides: Partial<typeof claims>) =>
        verifier.verify(await signToken(github, { ...claims, ...overrides }));

      for (const event_name of events) {
        expect(await verify({ event_name })).toMatchObject({
          status: 'verified',
          workload,
        });
      }
      if (workload !== DEPLOY) {
        expect(await verify({ event_name: 'push' })).toMatchObject({ status: 'denied' });
        expect(await verify({ environment: 'production' })).toMatchObject({ status: 'denied' });
      }
      for (const ref_protected of ['false', undefined]) {
        expect(await verify({ ref_protected })).toMatchObject({
          status: 'denied',
          reason: 'identity_rejected',
          subject: { actor: workload },
        });
      }
      const other = WORKFLOW.replace('deploy.yml', 'other.yml');
      for (const override of [
        { event_name: 'workflow_dispatch' },
        { event_name: 'pull_request' },
        { workflow_ref: other, job_workflow_ref: other },
        { workflow_ref: other },
        { repository: 'Kilo-Org/other', sub: claims.sub.replace('/bouncer@', '/other@') },
        { ref: 'refs/heads/other' },
        bouncerClaims('preview'),
      ]) {
        expect(await verify(override), JSON.stringify(override)).toMatchObject({
          status: 'denied',
        });
      }
    }
  );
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
      ref_protected: 'true',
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

  it('refuses the dedicated kilo-sts.dev zone on every workload other than ci-deploy-sts', () => {
    const uts = policyIndex.get('production', 'ci-deploy-uts');
    if (uts?.dynamic[0]?.grant !== 'cloudflare-deploy') throw new Error('ci-deploy-uts grant');
    const grant = uts.dynamic[0];
    const problems = policyFileProblems({
      ...uts,
      dynamic: [
        {
          ...grant,
          zones: [...grant.zones, '9015982a6cbafaed20fc9ed84b5fdaca'],
        },
      ],
    });
    expect(problems.join('\n')).toContain('kilo-sts.dev) is reserved for ci-deploy-sts');
  });

  it('refuses the plan-only pinchbench.com zone on a deploy workload', () => {
    const uts = policyIndex.get('production', 'ci-deploy-uts');
    if (uts?.dynamic[0]?.grant !== 'cloudflare-deploy') throw new Error('ci-deploy-uts grant');
    const grant = uts.dynamic[0];
    const problems = policyFileProblems({
      ...uts,
      dynamic: [{ ...grant, zones: [...grant.zones, '8db00ed640f6e40ff82a16a44fe664e6'] }],
    });
    expect(problems.join('\n')).toContain('pinchbench.com) is reserved for infrastructure plans');
  });

  it('fails the reserved zone checks closed when the named zone bindings are absent', () => {
    const uts = policyIndex.get('production', 'ci-deploy-uts');
    if (uts?.dynamic[0]?.grant !== 'cloudflare-deploy') throw new Error('ci-deploy-uts grant');
    const grant = uts.dynamic[0];
    const problems = policyFileProblems(
      {
        ...uts,
        dynamic: [
          {
            ...grant,
            zones: [...grant.zones, '9015982a6cbafaed20fc9ed84b5fdaca'],
          },
        ],
      },
      undefined,
      {
        ...CLOUDFLARE_DEPLOY_PINS,
        namedZones: {},
      }
    );
    for (const zone of ['kilo-sts.dev', 'pinchbench.com']) {
      expect(problems.join('\n')).toContain(
        `CLOUDFLARE_DEPLOY_PINS pins no ${zone} zone; cannot enforce its reservation`
      );
    }
  });
});
