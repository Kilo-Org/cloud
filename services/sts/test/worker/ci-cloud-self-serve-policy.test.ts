import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { providerFetch, sharedProvider, signToken } from './support';

const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const WORKLOAD = 'ci-cloud-self-serve-create';
const OWNER_ID = '201822503';
const REPOSITORY_ID = '1516558906';

/** The claims GitHub gives a job of `file`; the defaults are the approved run on main. */
function claims({
  event = 'workflow_dispatch',
  ref = 'refs/heads/main',
  file = 'infra-self-serve-apply.yml',
  environment = 'production-infra-apply',
} = {}): Record<string, string> {
  const workflow = `Kilo-Org/infra/.github/workflows/${file}@${ref}`;
  return {
    sub: `repo:Kilo-Org@${OWNER_ID}/infra@${REPOSITORY_ID}:environment:${environment}`,
    repository_id: REPOSITORY_ID,
    repository_owner_id: OWNER_ID,
    repository: 'Kilo-Org/infra',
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

describe('shipped ci-cloud-self-serve-create policy', () => {
  it('grants one 15-minute token for D1, Queues, KV and R2, and nothing else', () => {
    const policy = policyIndex.get('production', WORKLOAD);
    if (policy === null) throw new Error(`${WORKLOAD} is not served in production`);
    expect(policy.secrets).toEqual([]);
    expect(policy.scopes).toEqual([]);
    expect(policy.dynamic).toHaveLength(1);
    const [grant] = policy.dynamic;
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('missing Cloudflare grant');
    expect(grant.permissionGroups.map(group => group.name)).toEqual([
      'D1 Write',
      'Queues Write',
      'Workers KV Storage Write',
      'Workers R2 Storage Write',
    ]);
    expect(grant).toMatchObject({ zones: [], intendedScripts: [], intendedRoutes: [] });
    expect(grant).toMatchObject({ ttlSeconds: 900, maxActive: 1, maxPerHour: 6 });
    expect(policyIndex.get('development', WORKLOAD)).toBeNull();
  });

  it('accepts the approved run on main', async () => {
    expect(await verify(claims())).toMatchObject({ status: 'verified', workload: WORKLOAD });
  });

  it('routes infra-apply in the same environment to the private read policy', async () => {
    expect(await verify(claims({ file: 'infra-apply.yml' }))).toMatchObject({
      status: 'verified',
      workload: 'ci-infra-bouncer-apply',
    });
  });

  const pullRequest = claims({ event: 'pull_request', ref: 'refs/pull/1/merge' });
  const onMain = claims();
  it.each([
    ['a pull request run', pullRequest],
    // These name the workflow file of main, so only the event or the ref refuses them.
    ['a pull_request event on main', { ...onMain, event_name: 'pull_request' }],
    ['a pull_request_target event on main', { ...onMain, event_name: 'pull_request_target' }],
    ['a pull request ref', { ...onMain, ref: 'refs/pull/1/merge' }],
    ['a push', { ...onMain, event_name: 'push' }],
    ['a schedule', { ...onMain, event_name: 'schedule' }],
    ['a branch', claims({ ref: 'refs/heads/feature' })],
    ['a branch that names the workflow of main', { ...onMain, ref: 'refs/heads/feature' }],
    ['an unprotected main', { ...onMain, ref_protected: 'false' }],
    ['the production environment', claims({ environment: 'production' })],
    ['the plan workflow', claims({ file: 'infra-plan.yml' })],
    ['the cloud apply environment', claims({ environment: 'production-infra-cloud' })],
    ['another caller', { ...onMain, workflow_ref: claims({ file: 'ci.yml' }).workflow_ref }],
  ])('refuses %s', async (_name, body) => {
    expect(await verify(body)).toMatchObject({ status: 'denied' });
  });

  it('refuses a job without a GitHub environment', async () => {
    const { environment: _environment, ...body } = onMain;
    expect(
      await verify({
        ...body,
        sub: `repo:Kilo-Org@${OWNER_ID}/infra@${REPOSITORY_ID}:ref:refs/heads/main`,
      })
    ).toMatchObject({ status: 'denied' });
  });
});
