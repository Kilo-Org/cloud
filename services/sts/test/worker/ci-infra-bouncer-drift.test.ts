import { STS_SCOPE_REGISTRY } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';
import { providerFetch, sharedProvider, signToken } from './support';

// The scheduled image-pin watch of Kilo-Org/bouncer: watch-image-pins.yml on main,
// GitHub environment infra-drift, schedule event only. Top-level `environments`
// names the STS environment (production); `identity.environment` names the
// GitHub environment the job runs in.
const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const OWNER_ID = '201822503';
const WORKLOAD = 'ci-infra-bouncer-drift';
const REPOSITORY = { name: 'bouncer', id: '1395255492' };
const UNLISTED_REPOSITORY = { name: 'infra-fixture', id: '999999999' };

type Repository = { name: string; id: string };

/** The claims GitHub gives a job of `file` in `repository`; the defaults are the scheduled run. */
function claims(
  repository: Repository,
  {
    event = 'schedule',
    ref = 'refs/heads/main',
    file = 'watch-image-pins.yml',
    environment = 'infra-drift',
  } = {}
): Record<string, string> {
  const workflow = `Kilo-Org/${repository.name}/.github/workflows/${file}@${ref}`;
  return {
    sub: `repo:Kilo-Org@${OWNER_ID}/${repository.name}@${repository.id}:environment:${environment}`,
    repository_id: repository.id,
    repository_owner_id: OWNER_ID,
    repository: `Kilo-Org/${repository.name}`,
    repository_owner: 'Kilo-Org',
    environment,
    ref,
    ref_protected: 'true',
    event_name: event,
    job_workflow_ref: workflow,
    workflow_ref: workflow,
    run_id: '4242',
  };
}

async function verify(body: Record<string, string>): Promise<VerifyOutcome> {
  const github = await sharedProvider(GITHUB_ISSUER, STS_ISSUER);
  const verifier = new IdentityVerifier({
    policies: policyIndex.all(),
    environment: 'production',
    audience: STS_ISSUER,
    fetch: providerFetch([github]).fetch,
  });
  return verifier.verify(await signToken(github, body));
}

describe(`shipped ${WORKLOAD} policy`, () => {
  it('grants only the webhook, in production', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (policy === null) throw new Error(`${WORKLOAD} is not served in production`);
    expect(policy.environments).toEqual(['production']);
    if (policy.identity.kind !== 'github-oidc') throw new Error('missing github identity');
    expect(policy.identity).toMatchObject({
      repository: 'Kilo-Org/bouncer',
      repositoryId: '1395255492',
      repositoryOwnerId: '201822503',
      environment: 'infra-drift',
      refs: ['refs/heads/main'],
      jobWorkflowRefs: ['Kilo-Org/bouncer/.github/workflows/watch-image-pins.yml@refs/heads/main'],
      events: ['schedule'],
      directWorkflow: true,
      requireRefProtected: true,
    });
    expect(policy.identity.callerWorkflowRefs).toBeUndefined();
    expect(policy.aliases).toBeUndefined();
    expect(policy.secrets).toEqual(['KWF_SLACK_ALERT_WEBHOOK_URL']);
    expect(policy.localOnlySecrets ?? []).toEqual([]);
    expect(policy.dynamic).toEqual([]);
    expect(policy.scopes).toEqual([]);
    expect(bundleFolder(policy).path).toBe(`/ci/${WORKLOAD}`);
    expect(policyIndex.get('development', WORKLOAD)).toBeNull();
  });

  it('cannot deliver the inventory App signing key through a bundle', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (!policy) throw new Error('missing drift policy');
    const key = 'KILO_INFRA_GITHUB_APP_PRIVATE_KEY';
    expect(policyFileProblems({ ...policy, secrets: [...policy.secrets, key] })).toContain(
      `secret ${key} is a minting credential (/ci/minting); no policy may be granted it`
    );
  });

  it('refuses any widening or identity change to the pinned policy', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (!policy) throw new Error('missing drift policy');
    expect(policyFileProblems(policy)).toEqual([]);
    const identity = policy.identity;
    if (identity.kind !== 'github-oidc') throw new Error('missing github identity');
    const scope = Object.values(STS_SCOPE_REGISTRY)[0]?.scopes[0];
    if (scope === undefined) throw new Error('missing registered scope');
    const mutations: [string, typeof policy][] = [
      ['widened secrets', { ...policy, secrets: [...policy.secrets, 'BOUNCER_INFRA_AXIOM_TOKEN'] }],
      ['local-only secret', { ...policy, localOnlySecrets: ['KWF_SLACK_ALERT_WEBHOOK_URL'] }],
      [
        'alias',
        { ...policy, aliases: { KWF_SLACK_ALERT_WEBHOOK_URL: 'BOUNCER_INFRA_AXIOM_TOKEN' } },
      ],
      ['scope', { ...policy, scopes: [scope] }],
      ['extra environment', { ...policy, environments: ['production', 'development'] }],
      [
        'another repository id',
        { ...policy, identity: { ...identity, repositoryId: '999999999' } },
      ],
      ['another environment', { ...policy, identity: { ...identity, environment: 'production' } }],
      [
        'another event',
        { ...policy, identity: { ...identity, events: ['schedule', 'workflow_dispatch'] } },
      ],
      ['unprotected ref', { ...policy, identity: { ...identity, requireRefProtected: undefined } }],
      ['indirect workflow', { ...policy, identity: { ...identity, directWorkflow: undefined } }],
      [
        'caller workflow',
        {
          ...policy,
          identity: {
            ...identity,
            directWorkflow: undefined,
            callerWorkflowRefs: [
              'Kilo-Org/bouncer/.github/workflows/watch-image-pins.yml@refs/heads/main',
            ],
          },
        },
      ],
    ];
    for (const [name, mutated] of mutations) {
      expect(policyFileProblems(mutated), name).not.toEqual([]);
    }
  });

  it('accepts watch-image-pins.yml on main in infra-drift for schedule', async () => {
    expect(await verify(claims(REPOSITORY))).toMatchObject({
      status: 'verified',
      workload: WORKLOAD,
    });
  });

  it('refuses every other event, including workflow_dispatch', async () => {
    for (const event of ['workflow_dispatch', 'push', 'pull_request', 'workflow_run']) {
      expect(await verify(claims(REPOSITORY, { event })), event).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  });

  it('refuses a branch ref, a pull request ref and an unprotected main', async () => {
    const refused = {
      branch: claims(REPOSITORY, { ref: 'refs/heads/feature' }),
      // This one names the pinned workflow file on main, so only the ref checks refuse it.
      'branch running the workflow of main': {
        ...claims(REPOSITORY),
        ref: 'refs/heads/feature',
      },
      'pull request': claims(REPOSITORY, { event: 'pull_request', ref: 'refs/pull/1/merge' }),
      'unprotected main': { ...claims(REPOSITORY), ref_protected: 'false' },
    };
    for (const [name, body] of Object.entries(refused)) {
      expect(await verify(body), name).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  });

  it('refuses another workflow file, another caller and another GitHub environment', async () => {
    const refused = {
      'workflow file': claims(REPOSITORY, { file: 'infra-drift.yml' }),
      caller: {
        ...claims(REPOSITORY),
        workflow_ref: claims(REPOSITORY, { file: 'ci.yml' }).workflow_ref,
      },
      environment: claims(REPOSITORY, { environment: 'production' }),
      'no environment': claims(REPOSITORY, { environment: '' }),
    };
    for (const [name, body] of Object.entries(refused)) {
      expect(await verify(body), name).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  });

  it('refuses another repository, even one that names this workflow', async () => {
    expect(await verify(claims(UNLISTED_REPOSITORY))).toMatchObject({ status: 'denied' });
    const other = claims(UNLISTED_REPOSITORY);
    const own = claims(REPOSITORY);
    expect(
      await verify({
        ...other,
        job_workflow_ref: own.job_workflow_ref,
        workflow_ref: own.workflow_ref,
      })
    ).toMatchObject({ status: 'denied' });
  });
});
