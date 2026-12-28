import { describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import policyPresets from '../../src/policy/presets.json';
import {
  INFRA_PLAN_POLICIES,
  cloudflareDeployGrant,
  githubAppTokenGrant,
  isPinnedInfraPlanPolicy,
  policyFileProblems,
  type Policy,
} from '../../src/policy/schema';
import ciInfraBouncerApply from '../../policy/ci-infra-bouncer-apply.yaml';
import ciInfraBouncerDrift from '../../policy/ci-infra-bouncer-drift.yaml';
import ciInfraCloudApply from '../../policy/ci-infra-cloud-apply.yaml';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const MAIN = 'refs/heads/main';
const PRODUCTION = 'production';

const SOURCES: Record<string, string> = {
  'ci-infra-cloud-apply': ciInfraCloudApply,
  'ci-infra-bouncer-apply': ciInfraBouncerApply,
  'ci-infra-bouncer-drift': ciInfraBouncerDrift,
};

type MutableGrant = Record<string, unknown> & {
  grant?: string;
  permissionGroups?: unknown[];
  repositories?: string[];
  permissions?: Record<string, string>;
  installation?: string;
  maxPerHour?: number;
  maxPerRun?: number;
};
type MutablePolicyDocument = Record<string, unknown> & {
  workload?: string;
  identity?: Record<string, unknown>;
  dynamic?: MutableGrant[];
  localOnlySecrets?: string[];
  secrets?: string[];
};

const BOUNCER_PRESET = policyPresets['bouncer-infra-read'];

function grantOf(document: MutablePolicyDocument, grant: string): MutableGrant {
  const found = document.dynamic?.find(entry => entry.grant === grant);
  if (found === undefined) throw new Error(`missing ${grant} grant`);
  return found;
}

/**
 * Expands the shared bouncer preset inline so tests can mutate individual grant fields while
 * keeping the strict schema and pin checks as the rejection reasons.
 */
function inlinePresetSource(
  workload: (typeof INFRA_PLAN_POLICIES)[number]['workload'],
  mutate?: (document: MutablePolicyDocument) => void
): string {
  const source = SOURCES[workload];
  if (source === undefined) throw new Error(`missing ${workload}`);
  const document = parseYaml(source) as MutablePolicyDocument;
  if (document.preset !== undefined) {
    const permissionSet = document.cloudflarePermissionSet;
    delete document.preset;
    delete document.cloudflarePermissionSet;
    document.localOnlySecrets = [...BOUNCER_PRESET.localOnlySecrets];
    document.dynamic = BOUNCER_PRESET.dynamic.map(entry => {
      const copy = JSON.parse(JSON.stringify(entry)) as MutableGrant;
      if (copy.grant !== 'cloudflare-deploy') return copy;
      const { grant, ...rest } = copy;
      return permissionSet === undefined ? { grant, ...rest } : { grant, permissionSet, ...rest };
    });
  }
  mutate?.(document);
  return stringifyYaml(document);
}

/** The manual and the daily bouncer plan read the same roots, so both grants are equal. */
const BOUNCER_READ_GRANT = {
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
  'ci-infra-bouncer-apply': BOUNCER_READ_GRANT,
  'ci-infra-bouncer-drift': BOUNCER_READ_GRANT,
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
  const environment = overrides.environment ?? workload.environment;
  const repositoryName = workload.repository.slice(workload.repository.indexOf('/') + 1);
  const jobWorkflowRef =
    overrides.jobWorkflowRef ??
    (overrides.workflow === undefined
      ? workload.workflowRef.replace(/@.*$/, `@${ref}`)
      : `${workload.repository}/.github/workflows/${overrides.workflow}@${ref}`);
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
    '$workload is pinned to its repository, workflow, GitHub environment and protected main',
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
        environment: workload.environment,
        refs: [MAIN],
        jobWorkflowRefs: [workload.workflowRef],
        events: workload.events,
        directWorkflow: true,
        requireRefProtected: true,
      });
      expect(policy.secrets).toEqual(workload.secrets);
      expect(policy.localOnlySecrets ?? []).toEqual(workload.localOnlySecrets);
      expect(policyIndex.get('development', workload.workload)).toBeNull();
    }
  );

  it.each(['ci-infra-bouncer-apply', 'ci-infra-bouncer-drift'] as const)(
    '%s grants only the read-only GitHub inventory and rejects changes to its scope',
    workload => {
      const policy = policyIndex.get(PRODUCTION, workload);
      const source = SOURCES[workload];
      if (!policy || !source) throw new Error(`missing ${workload}`);
      expect(githubAppTokenGrant(policy)).toEqual({
        grant: 'github-app-token',
        installation: 'kilo-infra-github',
        repositories: [
          'Kilo-Org/cloud',
          'Kilo-Org/bouncer',
          'Kilo-Org/byok_lambda',
          'Kilo-Org/kilo-workflow',
        ],
        permissions: {
          administration: 'read',
          actions: 'read',
          members: 'read',
        },
        maxPerHour: 6,
        maxPerRun: 1,
      });
      const mutations: Record<string, (document: MutablePolicyDocument) => void> = {
        repository: document => {
          grantOf(document, 'github-app-token').repositories?.push('Kilo-Org/other');
        },
        write: document => {
          const permissions = grantOf(document, 'github-app-token').permissions;
          if (permissions === undefined) throw new Error('missing permissions');
          permissions.administration = 'write';
        },
        installation: document => {
          grantOf(document, 'github-app-token').installation = 'kilo-maintainer';
        },
        extraPermission: document => {
          const permissions = grantOf(document, 'github-app-token').permissions;
          if (permissions === undefined) throw new Error('missing permissions');
          permissions.contents = 'read';
        },
        hourlyLimit: document => {
          grantOf(document, 'github-app-token').maxPerHour = 7;
        },
        runLimit: document => {
          grantOf(document, 'github-app-token').maxPerRun = 2;
        },
        missing: document => {
          document.dynamic = document.dynamic?.filter(entry => entry.grant !== 'github-app-token');
        },
      };
      for (const [label, mutate] of Object.entries(mutations)) {
        expect(
          () => loadPolicies({ [`${workload}.yaml`]: inlinePresetSource(workload, mutate) }),
          label
        ).toThrow(/infra plan policy must match/);
      }
      for (const [label, changed] of Object.entries({
        event: source.replace(/ {2}events: .*/, '  events: [push]'),
        environment: source.replace(/ {2}environment: .*/, '  environment: staging'),
      })) {
        expect(changed, label).not.toBe(source);
        expect(() => loadPolicies({ [`${workload}.yaml`]: changed }), label).toThrow(
          /infra plan policy must match/
        );
      }
    }
  );

  it.each(['ci-infra-bouncer-apply', 'ci-infra-bouncer-drift'] as const)(
    '%s rejects a pinned github-app-token grant whose maxPerRun is omitted',
    workload => {
      const source = SOURCES[workload];
      if (source === undefined) throw new Error(`missing bouncer source`);
      const changed = inlinePresetSource(workload, document => {
        delete grantOf(document, 'github-app-token').maxPerRun;
      });
      expect(changed).not.toBe(source);
      expect(() => loadPolicies({ [`${workload}.yaml`]: changed })).toThrow(
        /infra plan policy must match/
      );
    }
  );

  it('refuses the inventory installation on other GitHub workflows', () => {
    const source = inlinePresetSource('ci-infra-bouncer-apply', document => {
      document.workload = 'ci-other';
      document.dynamic = document.dynamic?.filter(entry => entry.grant !== 'cloudflare-deploy');
    });
    expect(() => loadPolicies({ 'ci-other.yaml': source })).toThrow(
      /requires a pinned bouncer infra plan/
    );
  });

  it.each(INFRA_PLAN_POLICIES)('$workload loader refuses an unlisted secret', workload => {
    const source = SOURCES[workload.workload];
    if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
    const localOnly: readonly string[] = workload.localOnlySecrets;
    const shared = workload.secrets.filter(name => !localOnly.includes(name));
    for (const [field, names] of [
      ['secrets', [...shared, 'EXTRA_SECRET']],
      ['localOnlySecrets', [...workload.localOnlySecrets, 'EXTRA_SECRET']],
    ] as const) {
      const extra = inlinePresetSource(workload.workload, document => {
        document[field] = [...names];
      });
      expect(() => loadPolicies({ [`${workload.workload}.yaml`]: extra }), field).toThrow(
        /infra plan policy must match/
      );
    }
  });

  it.each(INFRA_PLAN_POLICIES)(
    '$workload stays pinned when its Cloudflare grant is removed',
    workload => {
      const source = SOURCES[workload.workload];
      if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
      const withoutGrant = inlinePresetSource(workload.workload, document => {
        delete document.dynamic;
      });
      expect(withoutGrant).not.toBe(source);
      const extraEvent = inlinePresetSource(workload.workload, document => {
        delete document.dynamic;
        const identity = document.identity;
        if (identity === undefined) throw new Error(`missing identity for ${workload.workload}`);
        identity.events = [...workload.events, 'push'];
      });
      expect(extraEvent).not.toBe(withoutGrant);
      // The cloud policy holds no key, so a new one stands in for the moved key.
      const names = [...workload.localOnlySecrets, ...workload.secrets];
      const keys = names.length === 0 ? ['EXTRA_SECRET'] : [...new Set<string>(names)];
      const sharedKeys = inlinePresetSource(workload.workload, document => {
        delete document.dynamic;
        delete document.localOnlySecrets;
        document.secrets = keys;
      });
      for (const [name, mutated] of Object.entries({ withoutGrant, extraEvent, sharedKeys })) {
        expect(() => loadPolicies({ [`${workload.workload}.yaml`]: mutated }), name).toThrow(
          /infra plan policy must match/
        );
      }
    }
  );

  it('refuses a Cloudflare grant for an infra workload without a pin', () => {
    const source = SOURCES['ci-infra-bouncer-drift'];
    if (source === undefined) throw new Error('missing bouncer source');
    const unlisted = source.replace(/^workload: .*$/m, 'workload: ci-infra-unlisted');
    expect(() => loadPolicies({ 'ci-infra-unlisted.yaml': unlisted })).toThrow(
      /infra plan policy must match/
    );
  });

  it('grants bouncer apply only the read-only keys of its own folder', () => {
    const policy = policyIndex.get(PRODUCTION, 'ci-infra-bouncer-apply');
    const keys = [
      'BOUNCER_INFRA_AXIOM_TOKEN',
      'BOUNCER_INFRA_INFISICAL_TOKEN',
      'BOUNCER_INFRA_STRIPE_KEY',
      'BOUNCER_INFRA_SUPABASE_TOKEN',
    ];
    expect(policy?.secrets).toEqual(keys);
    expect(policy?.localOnlySecrets).toEqual(keys);
  });

  it.each(['ci-infra-bouncer-apply', 'ci-infra-bouncer-drift'] as const)(
    '%s refuses a bouncer key that could fall back to /shared',
    workload => {
      const source = inlinePresetSource(workload);
      const names = policyIndex.get(PRODUCTION, workload)?.secrets ?? [];
      const shared = `${withoutList(withoutList(source, 'secrets'), 'localOnlySecrets')}secrets: [${names.join(', ')}]\n`;
      expect(names).toContain('BOUNCER_INFRA_AXIOM_TOKEN');
      expect(() => loadPolicies({ [`${workload}.yaml`]: shared })).toThrow(
        /infra plan policy must match/
      );
    }
  );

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
    const withWrite = inlinePresetSource('ci-infra-bouncer-apply', document => {
      const grant = grantOf(document, 'cloudflare-deploy');
      if (grant.permissionGroups === undefined) throw new Error('missing permission groups');
      grant.permissionGroups[0] = {
        id: '28f4b596e7d643029c524985477ae49a',
        name: 'Workers Routes Write',
        scope: 'zone',
      };
    });
    expect(withWrite).not.toBe(source);
    expect(() => loadPolicies({ 'ci-infra-bouncer-apply.yaml': withWrite })).toThrow(
      /infra plan policy must match/
    );
  });

  it.each(INFRA_PLAN_POLICIES)('$workload loader refuses raised grant limits', workload => {
    const source = SOURCES[workload.workload];
    if (source === undefined) throw new Error(`missing source for ${workload.workload}`);
    const raised = inlinePresetSource(workload.workload, document => {
      grantOf(document, 'cloudflare-deploy').maxPerHour = 7;
    });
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
      const cases: [string, (document: MutablePolicyDocument) => void, RegExp][] = [
        [
          'scriptTags',
          document => {
            grantOf(document, 'cloudflare-deploy').scriptTags = {};
          },
          /infra plan policy must match/,
        ],
        [
          'maxPerRun',
          document => {
            grantOf(document, 'cloudflare-deploy').maxPerRun = 2;
          },
          /infra plan policy must match/,
        ],
        [
          'a route',
          document => {
            grantOf(document, 'cloudflare-deploy').intendedRoutes = ['example.com/*'];
          },
          /infra plan policy must match/,
        ],
        [
          'a script',
          document => {
            grantOf(document, 'cloudflare-deploy').intendedScripts = ['fixture'];
          },
          /infra plan policy must match/,
        ],
        [
          'an unknown key',
          document => {
            grantOf(document, 'cloudflare-deploy').futureField = true;
          },
          /infra plan policy must match|Unrecognized key/,
        ],
      ];
      for (const [name, mutate, error] of cases) {
        const mutated = inlinePresetSource(workload.workload, mutate);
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
    const mutated: Policy = {
      ...policy,
      dynamic: policy.dynamic.map(entry =>
        entry === grant ? { ...grant, ...futureField } : entry
      ),
    };
    expect(isPinnedInfraPlanPolicy(mutated, policy.identity)).toBe(false);
  });

  it.each(['ci-infra-bouncer-apply', 'ci-infra-bouncer-drift'])(
    '%s shares the read-only preset with its own permission set',
    workload => {
      const source = SOURCES[workload];
      if (source === undefined) throw new Error(`missing ${workload}`);
      const document = parseYaml(source) as Record<string, unknown>;
      expect(document.preset).toBe('bouncer-infra-read');
      expect(document.cloudflarePermissionSet).toBe(
        workload === 'ci-infra-bouncer-apply' ? 'bouncer-infra-read' : 'bouncer-drift-read'
      );
      expect(document).not.toHaveProperty('localOnlySecrets');
      expect(document).not.toHaveProperty('dynamic');
      expect(() => loadPolicies({ [`${workload}.yaml`]: source })).not.toThrow();
    }
  );

  it('rejects unknown presets and conflicting inline declarations closed', () => {
    const source = SOURCES['ci-infra-bouncer-apply'];
    if (source === undefined) throw new Error('missing bouncer apply source');
    const unknownPreset = source.replace('preset: bouncer-infra-read', 'preset: bouncer-unknown');
    expect(unknownPreset).not.toBe(source);
    expect(() => loadPolicies({ 'ci-infra-bouncer-apply.yaml': unknownPreset })).toThrow(
      /Unrecognized key/
    );
    const conflicting = source.replace(
      'preset: bouncer-infra-read\n',
      'preset: bouncer-infra-read\nlocalOnlySecrets: [EXTRA_SECRET]\n'
    );
    expect(conflicting).not.toBe(source);
    expect(() => loadPolicies({ 'ci-infra-bouncer-apply.yaml': conflicting })).toThrow(
      /Unrecognized key/
    );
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

  it('accepts a manual bouncer apply only in the dedicated GitHub environment', async () => {
    const apply = INFRA_PLAN_POLICIES.find(pin => pin.workload === 'ci-infra-bouncer-apply');
    if (!apply) throw new Error('missing bouncer apply policy');
    const { verify } = await fixture();
    const dispatch = (environment: string) =>
      verify(
        claims(apply, { event: 'workflow_dispatch', workflow: 'infra-apply.yml', environment })
      );
    for (const environment of ['production', 'infra-drift']) {
      expect(await dispatch(environment), environment).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
    expect(await dispatch('production-infra-apply')).toMatchObject({
      status: 'verified',
      workload: 'ci-infra-bouncer-apply',
    });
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
        workload.workflowRef.replace(MAIN, ref),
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
      const other = workload.environment === PRODUCTION ? 'infra-drift' : PRODUCTION;
      for (const environment of ['staging', other]) {
        expect(await verify(claims(workload, { environment })), environment).toMatchObject({
          status: 'denied',
        });
      }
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
