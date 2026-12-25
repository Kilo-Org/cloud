import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, cloudflareDeployGrant } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken } from './support';

// The OpenTofu plan and daily drift jobs: infra-apply.yml on main, environment production.
const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const OWNER_ID = '201822503';
const WEBHOOK = 'KWF_SLACK_ALERT_WEBHOOK_URL';
const UNLISTED_REPOSITORY = { name: 'infra-fixture', id: '999999999' };

const POLICIES = [
  {
    workload: 'ci-infra-cloud-apply',
    repository: { name: 'cloud', id: '1145038391' },
    events: ['schedule', 'workflow_dispatch'],
    secrets: [],
    cloudflareGroups: [
      'Access: Apps and Policies Read',
      'D1 Read',
      'Hyperdrive Read',
      'Queues Read',
      'Workers KV Storage Read',
      'Workers R2 Storage Read',
      'Zone Read',
    ],
  },
  {
    workload: 'ci-infra-byok-apply',
    repository: { name: 'byok_lambda', id: '1437566158' },
    events: ['schedule'],
    secrets: [WEBHOOK],
    cloudflareGroups: undefined,
  },
];

type Repository = { name: string; id: string };

/** The claims GitHub gives a job of `file` in `repository`; the defaults are the scheduled run. */
function claims(
  repository: Repository,
  {
    event = 'schedule',
    ref = 'refs/heads/main',
    file = 'infra-apply.yml',
    environment = 'production',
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
  const github = await createProvider(GITHUB_ISSUER, STS_ISSUER);
  const verifier = new IdentityVerifier({
    policies: policyIndex.all(),
    environment: 'production',
    audience: STS_ISSUER,
    fetch: providerFetch([github]).fetch,
  });
  return verifier.verify(await signToken(github, body));
}

describe.each(POLICIES)('shipped $workload policy', shipped => {
  const { workload, repository, events, secrets, cloudflareGroups } = shipped;
  it('grants only read-only Cloudflare groups and the listed secrets, in production', () => {
    const policy = policyIndex.get('production', workload);
    if (policy === null) throw new Error(`${workload} is not served in production`);
    expect(policy.secrets).toEqual(secrets);
    expect(policy.scopes).toEqual([]);
    expect(policy.dynamic).toHaveLength(cloudflareGroups === undefined ? 0 : 1);
    expect(cloudflareDeployGrant(policy)?.permissionGroups.map(group => group.name)).toEqual(
      cloudflareGroups
    );
    expect(bundleFolder(policy).path).toBe(`/ci/${workload}`);
    expect(policyIndex.get('development', workload)).toBeNull();
  });

  it.each(events)('accepts infra-apply.yml on main for %s', async event => {
    expect(await verify(claims(repository, { event }))).toMatchObject({
      status: 'verified',
      workload,
    });
  });

  it('refuses every other event', async () => {
    const others = ['schedule', 'workflow_dispatch', 'push', 'pull_request', 'workflow_run'];
    for (const event of others.filter(name => !events.includes(name))) {
      expect(await verify(claims(repository, { event })), event).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  });

  it('refuses a branch ref, a pull request ref and an unprotected main', async () => {
    const refused = {
      branch: claims(repository, { ref: 'refs/heads/feature' }),
      // This one names the pinned workflow file on main, so only the ref checks refuse it.
      'branch running the workflow of main': {
        ...claims(repository),
        ref: 'refs/heads/feature',
      },
      'pull request': claims(repository, { event: 'pull_request', ref: 'refs/pull/1/merge' }),
      'unprotected main': { ...claims(repository), ref_protected: 'false' },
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
      'workflow file': claims(repository, { file: 'infra-plan.yml' }),
      caller: {
        ...claims(repository),
        workflow_ref: claims(repository, { file: 'ci.yml' }).workflow_ref,
      },
      environment: claims(repository, { environment: 'preview' }),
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
    const own = claims(repository);
    expect(
      await verify({
        ...other,
        job_workflow_ref: own.job_workflow_ref,
        workflow_ref: own.workflow_ref,
      })
    ).toMatchObject({ status: 'denied' });
  });
});
