import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import {
  INFRA_PLAN_POLICIES,
  cloudflareDeployGrant,
  isPinnedInfraPlanPolicy,
  policyFileProblems,
  type Policy,
} from '../../src/policy/schema';
import ciInfraBouncerApply from '../../policy/ci-infra-bouncer-apply.yaml';
import ciInfraCloudApply from '../../policy/ci-infra-cloud-apply.yaml';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const MAIN = 'refs/heads/main';
const PRODUCTION = 'production';

const SOURCES: Record<string, string> = {
  'ci-infra-cloud-apply': ciInfraCloudApply,
  'ci-infra-bouncer-apply': ciInfraBouncerApply,
};

/** The exact Cloudflare read grant of each plan: an added group or zone must change this table. */
const READ_GRANTS: Record<
  (typeof INFRA_PLAN_POLICIES)[number]['workload'],
  { groups: string[]; zones: string[] }
> = {
  'ci-infra-cloud-apply': {
    groups: [
      'Access: Apps and Policies Read',
      'D1 Read',
      'Hyperdrive Read',
      'Queues Read',
      'Workers KV Storage Read',
      'Workers R2 Storage Read',
      'Zone Read',
    ],
    zones: [
      '9f7103cbcadbe93a052c120f231e8507', // kiloapps.io
      '1417bcc629d528e478b1da6615ea3799', // kiloapps.ai
      '3edc43fcb932d0f7678af035a2dc1faf', // kiloclaw.ai
      '947a49e543b03ac79e48ac4d37159165', // kilosessions.ai
      'c37507f74abf24160449831e998a03cc', // kilousercontent.com
    ],
  },
  'ci-infra-bouncer-apply': {
    groups: [
      'Access: Apps and Policies Read',
      'Access: Identity Providers Read',
      'Zone Read',
      'DNS Read',
      'Zone Settings Read',
      'Zone WAF Read',
      'Dynamic URL Redirects Read',
    ],
    zones: [
      '9f7103cbcadbe93a052c120f231e8507', // kiloapps.io
      '1417bcc629d528e478b1da6615ea3799', // kiloapps.ai
      '3edc43fcb932d0f7678af035a2dc1faf', // kiloclaw.ai
      '947a49e543b03ac79e48ac4d37159165', // kilosessions.ai
      'c37507f74abf24160449831e998a03cc', // kilousercontent.com
      '9015982a6cbafaed20fc9ed84b5fdaca', // kilo-sts.dev
      '8db00ed640f6e40ff82a16a44fe664e6', // pinchbench.com
    ],
  },
};

function claims(
  workload: (typeof INFRA_PLAN_POLICIES)[number],
  overrides: {
    event?: string;
    ref?: string;
    environment?: string;
    workflow?: string;
    workflowRef?: string;
    jobWorkflowRef?: string;
    refProtected?: string;
  } = {}
): Record<string, string> {
  const ref = overrides.ref ?? MAIN;
  const environment = overrides.environment ?? PRODUCTION;
  const repositoryName = workload.repository.slice(workload.repository.indexOf('/') + 1);
  const workflow = overrides.workflow ?? 'infra-apply.yml';
  const jobWorkflowRef =
    overrides.jobWorkflowRef ?? `${workload.repository}/.github/workflows/${workflow}@${ref}`;
  const workflowRef = overrides.workflowRef ?? jobWorkflowRef;
  const subject = `repo:Kilo-Org@${workload.repositoryOwnerId}/${repositoryName}@${workload.repositoryId}`;
  return {
    sub: environment === '' ? `${subject}:ref:${ref}` : `${subject}:environment:${environment}`,
    repository_id: workload.repositoryId,
    repository_owner_id: workload.repositoryOwnerId,
    repository: workload.repository,
    repository_owner: 'Kilo-Org',
    ...(environment === '' ? {} : { environment }),
    ref,
    ref_protected: overrides.refProtected ?? 'true',
    event_name: overrides.event ?? workload.events[0],
    job_workflow_ref: jobWorkflowRef,
    workflow_ref: workflowRef,
    run_id: '4242',
  };
}

/** The policy source without its top-level `field` list, so a test can append its own. */
function withoutList(source: string, field: string): string {
  return source.replace(new RegExp(`^${field}:.*\\n(?: {2}- .*\\n)*`, 'm'), '');
}

async function fixture(): Promise<{
  verify: (body: Record<string, string>) => Promise<VerifyOutcome>;
}> {
  const github: TestProvider = await createProvider(GITHUB_ISSUER, STS_ISSUER);
  const verifier = new IdentityVerifier({
    policies: policyIndex.all(),
    environment: PRODUCTION,
    audience: STS_ISSUER,
    fetch: providerFetch([github]).fetch,
  });
  return { verify: async body => verifier.verify(await signToken(github, body)) };
}

describe('shipped infra plan policies', () => {
  it.each(INFRA_PLAN_POLICIES)(
    '$workload is pinned to its repository, workflow and protected main environment',
    workload => {
      const policy = policyIndex.get(PRODUCTION, workload.workload);
      expect(policy).not.toBeNull();
      if (policy?.identity.kind !== 'github-oidc') throw new Error('missing github identity');
      expect(isPinnedInfraPlanPolicy(policy, policy.identity)).toBe(true);
      expect(policyFileProblems(policy)).toEqual([]);
      expect(policy.identity).toMatchObject({
        kind: 'github-oidc',
        repository: workload.repository,
        repositoryId: workload.repositoryId,
        repositoryOwnerId: workload.repositoryOwnerId,
        environment: PRODUCTION,
        refs: [MAIN],
        jobWorkflowRefs: [workload.workflowRef],
        events: workload.events,
        directWorkflow: true,
        requireRefProtected: true,
      });
      expect(policy.secrets).toEqual(workload.secrets);
      expect(policyIndex.get('development', workload.workload)).toBeNull();
    }
  );

  it.each(INFRA_PLAN_POLICIES)('$workload loader refuses an unlisted secret', workload => {
    const source = SOURCES[workload.workload];
    if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
    for (const [field, names] of [
      ['secrets', ['EXTRA_SECRET']],
      ['localOnlySecrets', [...workload.secrets, 'EXTRA_SECRET']],
    ] as const) {
      const extra = `${withoutList(source, field)}${field}: [${names.join(', ')}]\n`;
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: extra }), field).toThrow(
        /infra plan policy must match/
      );
    }
  });

  it('refuses a bouncer key that could fall back to /shared', () => {
    const source = SOURCES['ci-infra-bouncer-apply'];
    if (source === undefined) throw new Error('missing bouncer source');
    const shared = source.replace(/^localOnlySecrets:$/m, 'secrets:');
    expect(shared).not.toBe(source);
    expect(() => loadPolicies({ 'ci-infra-bouncer-apply.yaml': shared })).toThrow(
      /infra plan policy must match/
    );
  });

  it.each(INFRA_PLAN_POLICIES)('$workload grants exactly its read groups and zones', plan => {
    const policy = policyIndex.get(PRODUCTION, plan.workload);
    if (policy === null) throw new Error(`${plan.workload} is not served in production`);
    const grant = cloudflareDeployGrant(policy);
    expect({
      groups: grant?.permissionGroups.map(group => group.name),
      zones: grant?.zones,
    }).toEqual(READ_GRANTS[plan.workload]);
  });

  it('refuses a write group in a pinned infra plan policy on kilo-sts.dev', () => {
    const source = SOURCES['ci-infra-bouncer-apply'];
    if (source === undefined) throw new Error('missing bouncer source');
    const withWrite = source.replace(
      `      - id: 7ea222f6d5064cfa89ea366d7c1fee89
        name: 'Access: Apps and Policies Read'
        scope: account`,
      `      - id: 28f4b596e7d643029c524985477ae49a
        name: Workers Routes Write
        scope: zone`
    );
    expect(withWrite).not.toBe(source);
    expect(() => loadPolicies({ 'ci-infra-bouncer-apply.yaml': withWrite })).toThrow(
      /infra plan policy must match/
    );
  });

  it.each(INFRA_PLAN_POLICIES)('$workload loader refuses raised grant limits', workload => {
    const source = SOURCES[workload.workload];
    if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
    const raised = source.replace(/ {4}maxPerHour: \d+/, '    maxPerHour: 7');
    expect(raised).not.toBe(source);
    expect(() => loadPolicies({ [`${workload.workload}.yaml`]: raised })).toThrow(
      /infra plan policy must match/
    );
  });

  it.each(INFRA_PLAN_POLICIES)(
    '$workload loader refuses extra grant fields and non-empty script or route lists',
    workload => {
      const source = SOURCES[workload.workload];
      if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
      const cases: [string, string, RegExp][] = [
        [
          'scriptTags',
          source.replace(/ {4}intendedRoutes: \[\]/, '    intendedRoutes: []\n    scriptTags: {}'),
          /infra plan policy must match/,
        ],
        [
          'maxPerRun',
          source.replace(/ {4}maxPerHour: \d+/, '    maxPerHour: 6\n    maxPerRun: 2'),
          /infra plan policy must match/,
        ],
        [
          'a route',
          source.replace(
            / {4}intendedRoutes: \[\]/,
            '    intendedRoutes:\n      - "example.com/*"'
          ),
          /infra plan policy must match/,
        ],
        [
          'a script',
          source.replace(/ {4}intendedScripts: \[\]/, '    intendedScripts:\n      - "fixture"'),
          /infra plan policy must match/,
        ],
        [
          'an unknown key',
          source.replace(/ {4}maxPerHour: \d+/, '    maxPerHour: 6\n    futureField: true'),
          /infra plan policy must match|Unrecognized key/,
        ],
      ];
      for (const [name, mutated, error] of cases) {
        expect(mutated, name).not.toBe(source);
        expect(() => loadPolicies({ [`${workload.workload}.yaml`]: mutated }), name).toThrow(error);
      }
    }
  );

  it.each(INFRA_PLAN_POLICIES)('$workload pin refuses a future grant field', workload => {
    const policy = policyIndex.get(PRODUCTION, workload.workload);
    if (policy?.identity.kind !== 'github-oidc') throw new Error('missing github identity');
    const grant = cloudflareDeployGrant(policy);
    if (grant === undefined) throw new Error('missing deploy grant');
    const futureField = { futureField: true };
    const mutated: Policy = { ...policy, dynamic: [{ ...grant, ...futureField }] };
    expect(isPinnedInfraPlanPolicy(mutated, policy.identity)).toBe(false);
  });

  it('grants no infra plan policy a Write or Edit permission group', () => {
    // No Write or Edit group is granted.
    for (const { workload } of INFRA_PLAN_POLICIES) {
      const policy = policyIndex.get(PRODUCTION, workload);
      const grant = policy?.dynamic[0];
      if (grant?.grant !== 'cloudflare-deploy')
        throw new Error(`missing deploy grant: ${workload}`);
      expect(
        grant.permissionGroups.filter(group => /(Write|Edit)$/.test(group.name)),
        `${workload} Write/Edit permission groups`
      ).toEqual([]);
    }
  });

  it.each(INFRA_PLAN_POLICIES)('$workload accepts its pinned events on main', async workload => {
    const { verify } = await fixture();
    for (const event of workload.events) {
      expect(await verify(claims(workload, { event })), event).toMatchObject({
        status: 'verified',
        workload: workload.workload,
        provider: 'github',
        run: { jobWorkflowRef: workload.workflowRef, runId: '4242' },
      });
    }
  });

  it.each(INFRA_PLAN_POLICIES)('$workload refuses branch, tag and pull refs', async workload => {
    const { verify } = await fixture();
    for (const ref of [
      'refs/heads/feature',
      'refs/heads/main2',
      'refs/tags/v1',
      'refs/pull/1/merge',
    ]) {
      for (const jobWorkflowRef of [
        `${workload.repository}/.github/workflows/infra-apply.yml@${ref}`,
        workload.workflowRef,
      ]) {
        expect(
          await verify(claims(workload, { ref, jobWorkflowRef, workflowRef: jobWorkflowRef })),
          `${ref} ${jobWorkflowRef}`
        ).toMatchObject({ status: 'denied' });
      }
    }
  });

  it.each(INFRA_PLAN_POLICIES)('$workload refuses events outside its pin', async workload => {
    const { verify } = await fixture();
    const disallowed = [
      'push',
      'schedule',
      'workflow_dispatch',
      'workflow_run',
      'pull_request',
      'pull_request_target',
      'issues',
      'issue_comment',
      'merge_group',
      'workflow_call',
    ].filter(event => !(workload.events as readonly string[]).includes(event));
    for (const event of disallowed) {
      expect(await verify(claims(workload, { event })), event).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: workload.workload, claims: { event_name: event } },
      });
    }
  });

  it.each(INFRA_PLAN_POLICIES)('$workload refuses another workflow file', async workload => {
    const { verify } = await fixture();
    for (const workflow of ['deploy.yml', 'ci.yml', 'infra-plan.yml', 'infra-other.yml']) {
      expect(await verify(claims(workload, { workflow })), workflow).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
    expect(
      await verify(
        claims(workload, {
          workflowRef: `${workload.repository}/.github/workflows/deploy-workers.yml@${MAIN}`,
        })
      )
    ).toMatchObject({ status: 'denied', reason: 'identity_rejected' });
  });

  it.each(INFRA_PLAN_POLICIES)(
    '$workload refuses another environment or unprotected ref',
    async workload => {
      const { verify } = await fixture();
      expect(await verify(claims(workload, { environment: 'staging' }))).toMatchObject({
        status: 'denied',
      });
      expect(await verify(claims(workload, { environment: '' }))).toMatchObject({
        status: 'denied',
      });
      expect(await verify(claims(workload, { refProtected: 'false' }))).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  );

  it.each(INFRA_PLAN_POLICIES)(
    '$workload loader refuses branch, pull_request and other workflows',
    workload => {
      const source = SOURCES[workload.workload];
      if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: source })).not.toThrow();
      const otherWorkflow = source.replace(
        workload.workflowRef,
        `${workload.repository}/.github/workflows/deploy.yml@refs/heads/main`
      );
      expect(otherWorkflow).not.toBe(source);
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: otherWorkflow })).toThrow(
        /infra plan policy must match/
      );
      const branch = source.replace('  refs: [refs/heads/main]', '  refs: [refs/heads/feature]');
      expect(branch).not.toBe(source);
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: branch })).toThrow(
        /accepts only refs\/heads\/main/
      );
      const replaceEvents = (events: readonly string[]) => {
        const next = source.replace(/ {2}events: \[[^\]]*\]/, `  events: [${events.join(', ')}]`);
        expect(next).not.toBe(source);
        return next;
      };
      const push = replaceEvents(['push']);
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: push })).toThrow(
        /infra plan policy must match/
      );
      const extra = (['schedule', 'workflow_dispatch', 'push'] as const).find(
        event => !(workload.events as readonly string[]).includes(event)
      );
      if (extra === undefined) throw new Error('no unpinned event for test');
      const extraEvent = replaceEvents([...workload.events, extra]);
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: extraEvent })).toThrow(
        /infra plan policy must match/
      );
    }
  );
});
