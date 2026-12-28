import { beforeAll, describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

// The unified CI inference token (kilocode CI design 5.5 and 6.2): each job presents its GitHub
// OIDC token to STS and receives one `uts:bot-token.mint` token for its single bot account. The
// policies here are the whole caller list; UTS selects the payer organization from its own
// `BOT_TOKEN_POLICIES`, never from the job. Every policy binds the repository ids, one GitHub
// environment, one workflow file at `main`, and refuses a reusable-workflow caller.
const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const OWNER_ID = '201822503';
const MAIN = 'refs/heads/main';

type Case = {
  workload: string;
  repository: string;
  repositoryId: string;
  /** The GitHub environment the job must run in; the policy's identity claim. */
  environment: string;
  /** The workflow file whose direct job may mint, from `.github/workflows/`. */
  workflow: string;
  events: string[];
  /** Only Kilo-Org/kilocode still issues GitHub's default (name-only) subject. */
  legacySubject?: true;
  secrets?: readonly string[];
  /** A `github-app-token` grant this policy adds beside the bot mint. */
  dynamic?: Record<string, unknown>[];
  /** Production branches that must be protected in GitHub. */
  requireRefProtected?: true;
};

const BENCH_INGEST_SECRETS = ['KILO_BENCH_CF_ACCESS_CLIENT_SECRET'];

const CASES: Case[] = [
  {
    workload: 'ci-kilocode-landing-review-bot',
    repository: 'Kilo-Org/kilocode-landing',
    repositoryId: '1033243276',
    environment: 'review-bot',
    workflow: 'kilo-review.yml',
    events: ['workflow_dispatch'],
    requireRefProtected: true,
  },
  {
    workload: 'ci-kilocode-publish-version',
    repository: 'Kilo-Org/kilocode',
    repositoryId: '946087422',
    environment: 'release-draft',
    workflow: 'publish.yml',
    events: ['workflow_dispatch'],
    legacySubject: true,
    requireRefProtected: true,
  },
  {
    workload: 'ci-kilo-bench-eval',
    repository: 'Kilo-Org/kilo-bench',
    repositoryId: '1160413907',
    environment: 'bench',
    workflow: 'eval.yml',
    events: ['workflow_dispatch'],
    secrets: BENCH_INGEST_SECRETS,
    requireRefProtected: true,
  },
  {
    workload: 'ci-kilo-bench-deepswe',
    repository: 'Kilo-Org/kilo-bench',
    repositoryId: '1160413907',
    environment: 'bench',
    workflow: 'deepswe.yml',
    events: ['workflow_dispatch'],
    secrets: BENCH_INGEST_SECRETS,
    requireRefProtected: true,
  },
  {
    workload: 'ci-kilo-bench-frontier',
    repository: 'Kilo-Org/kilo-bench',
    repositoryId: '1160413907',
    environment: 'bench',
    workflow: 'frontier-bench.yml',
    events: ['workflow_dispatch'],
    secrets: BENCH_INGEST_SECRETS,
    requireRefProtected: true,
  },
  {
    workload: 'ci-kilo-bench-smoke',
    repository: 'Kilo-Org/kilo-bench',
    repositoryId: '1160413907',
    environment: 'bench',
    workflow: 'smoke-test.yml',
    events: ['workflow_dispatch'],
    requireRefProtected: true,
    // The release tag and asset download live in Kilo-Org/kilocode.
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/kilocode'],
        permissions: { contents: 'read' },
        maxPerHour: 4,
        maxPerRun: 2,
      },
    ],
  },
  {
    workload: 'ci-handbook-weekly-digest',
    repository: 'Kilo-Org/handbook',
    repositoryId: '1070863450',
    environment: 'Production',
    workflow: 'weekly-digest.yml',
    events: ['schedule', 'workflow_dispatch'],
    requireRefProtected: true,
    // Reads the digest's pull requests, pushes its changelog branch and opens its pull request.
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/handbook'],
        permissions: { contents: 'write', pull_requests: 'write' },
        maxPerHour: 4,
      },
    ],
  },
  {
    workload: 'ci-handbook-kilo-review',
    repository: 'Kilo-Org/handbook',
    repositoryId: '1070863450',
    environment: 'Production',
    workflow: 'kilo-review.yml',
    events: ['workflow_dispatch'],
    requireRefProtected: true,
  },
  {
    workload: 'ci-bouncer-review',
    repository: 'Kilo-Org/bouncer',
    repositoryId: '1395255492',
    environment: 'bouncer-review',
    workflow: 'deploy.yml',
    events: ['schedule'],
    requireRefProtected: true,
  },
];

const workflow = (c: Case, ref = MAIN) => `${c.repository}/.github/workflows/${c.workflow}@${ref}`;

function subject(c: Case, legacy = c.legacySubject === true): string {
  const [owner, name] = c.repository.split('/');
  return legacy
    ? `repo:${c.repository}:environment:${c.environment}`
    : `repo:${owner}@${OWNER_ID}/${name}@${c.repositoryId}:environment:${c.environment}`;
}

function claims(c: Case, event = c.events[0] ?? ''): Record<string, string> {
  const ref = workflow(c);
  return {
    sub: subject(c),
    repository: c.repository,
    repository_id: c.repositoryId,
    repository_owner_id: OWNER_ID,
    environment: c.environment,
    ref: MAIN,
    event_name: event,
    job_workflow_ref: ref,
    workflow_ref: ref,
    run_id: '4242',
    ref_protected: 'true',
  };
}

let github: TestProvider;
let production: IdentityVerifier;
let development: IdentityVerifier;

beforeAll(async () => {
  github = await createProvider(GITHUB_ISSUER, STS_ISSUER);
  const options = {
    policies: policyIndex.all(),
    audience: STS_ISSUER,
    fetch: providerFetch([github]).fetch,
  };
  production = new IdentityVerifier({ ...options, environment: 'production' });
  development = new IdentityVerifier({ ...options, environment: 'development' });
});

async function verify(
  verifier: IdentityVerifier,
  body: Record<string, string>
): Promise<VerifyOutcome> {
  return verifier.verify(await signToken(github, body));
}

function policyOf(c: Case) {
  const policy = policyIndex.get('production', c.workload);
  if (policy === null || policy.identity.kind !== 'github-oidc') {
    throw new Error(`Expected a GitHub policy for ${c.workload}`);
  }
  return { policy, identity: policy.identity };
}

describe.each(CASES)('$workload', c => {
  it('grants only the expected production secrets and UTS bot-mint scope', () => {
    const { policy, identity } = policyOf(c);
    expect(policy.environments).toEqual(['production']);
    expect(policy.audiences).toEqual(['uts']);
    expect(policy.scopes).toEqual(['uts:bot-token.mint']);
    expect(policy.secrets).toEqual(c.secrets ?? []);
    expect(policy.localOnlySecrets).toBeUndefined();
    expect(policy.dynamic).toEqual(c.dynamic ?? []);
    expect(policy.environmentGrants).toEqual({});
    expect(policyFileProblems(policy)).toEqual([]);
    expect(identity).toMatchObject({
      kind: 'github-oidc',
      repository: c.repository,
      repositoryId: c.repositoryId,
      repositoryOwnerId: OWNER_ID,
      environment: c.environment,
      refs: [MAIN],
      jobWorkflowRefs: [workflow(c)],
      events: c.events,
      directWorkflow: true,
    });
    expect(identity.requireRefProtected).toBe(c.requireRefProtected);
    expect(identity.legacySubject).toBe(c.legacySubject === true ? true : undefined);
    expect(identity.jobWorkflowEvents).toBeUndefined();
    expect(identity.repoContextRef).toBeUndefined();
    expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${c.workload}` });
    expect(policyIndex.get('development', c.workload)).toBeNull();
  });

  it.each(c.events)('admits the exact workflow on %s', async event => {
    expect(await verify(production, claims(c, event))).toMatchObject({
      status: 'verified',
      workload: c.workload,
      provider: 'github',
      run: { jobWorkflowRef: workflow(c), runId: '4242' },
    });
  });

  it('admits nothing on development STS', async () => {
    expect(await verify(development, claims(c))).toMatchObject({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });

  it('refuses another repository id, owner id, GitHub environment or workflow file', async () => {
    const base = claims(c);
    const unlisted = { ...c, environment: 'unlisted' };
    const changes: Record<string, string>[] = [
      { repository_id: '1' },
      { repository_owner_id: '1' },
      { environment: 'unlisted', sub: subject(unlisted, false) },
      { job_workflow_ref: workflow({ ...c, workflow: 'other.yml' }) },
    ];
    for (const change of changes) {
      const outcome = await verify(production, { ...base, ...change });
      expect(outcome, JSON.stringify(change)).toMatchObject({ status: 'denied' });
      expect(outcome).not.toMatchObject({ workload: c.workload });
    }
  });

  it('refuses a fork running the same workflow', async () => {
    const fork = { ...c, repository: 'fork/repo', repositoryId: '1' };
    expect(await verify(production, claims(fork))).toMatchObject({ status: 'denied' });
  });

  it('refuses another ref and an unlisted event', async () => {
    for (const ref of ['refs/heads/v2', 'refs/heads/feature', 'refs/tags/v1.0.0']) {
      expect(
        await verify(production, {
          ...claims(c),
          ref,
          job_workflow_ref: workflow(c, ref),
          workflow_ref: workflow(c, ref),
        }),
        ref
      ).toMatchObject({ status: 'denied' });
    }
    const events = ['pull_request', 'push', 'schedule', 'workflow_dispatch', 'workflow_run'];
    const deniedEvents = events.filter(event => !c.events.includes(event));
    for (const event of deniedEvents) {
      expect(await verify(production, claims(c, event)), event).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: c.workload, claims: { event_name: event } },
      });
    }
  });

  it.skipIf(c.requireRefProtected !== true)('refuses an unprotected ref', async () => {
    const base = claims(c);
    const unprotected = { ...base };
    delete unprotected.ref_protected;
    for (const body of [unprotected, { ...base, ref_protected: 'false' }]) {
      expect(await verify(production, body)).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  });

  it('refuses a reusable-workflow caller', async () => {
    const laundered = {
      ...claims(c),
      workflow_ref: `${c.repository}/.github/workflows/other.yml@${MAIN}`,
    };
    expect(await verify(production, laundered)).toMatchObject({
      status: 'denied',
      reason: 'identity_rejected',
    });
  });

  it('accepts only the subject form GitHub issues for the repository', async () => {
    const base = claims(c);
    if (c.legacySubject === true) {
      for (const legacy of [true, false]) {
        expect(await verify(production, { ...base, sub: subject(c, legacy) })).toMatchObject({
          status: 'verified',
          workload: c.workload,
        });
      }
    } else {
      expect(await verify(production, { ...base, sub: subject(c, true) })).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
      expect(await verify(production, { ...base, sub: subject(c, false) })).toMatchObject({
        status: 'verified',
        workload: c.workload,
      });
    }
    const [owner, name] = c.repository.split('/');
    for (const sub of [
      `repo:${owner}@${OWNER_ID}/${name}@1:environment:${c.environment}`,
      `repo:${owner}@1/${name}@${c.repositoryId}:environment:${c.environment}`,
      `repo:${c.repository}:ref:${MAIN}`,
      `repo:${c.repository}:pull_request`,
    ]) {
      expect(await verify(production, { ...base, sub }), sub).toMatchObject({ status: 'denied' });
    }
  });
});

describe('handbook Wauzers owner sync', () => {
  const c: Case = {
    workload: 'ci-handbook-sync-wauzers-owners',
    repository: 'Kilo-Org/handbook',
    repositoryId: '1070863450',
    environment: 'Production',
    workflow: 'sync-wauzers-owners.yml',
    events: ['push', 'workflow_dispatch'],
    requireRefProtected: true,
  };

  it('can fetch only the webhook from its production bundle', () => {
    const { policy, identity } = policyOf(c);
    expect(identity.requireRefProtected).toBe(true);
    expect(policy).toMatchObject({
      environments: ['production'],
      secrets: ['KILO_DBT_WEBHOOK_URL'],
      audiences: [],
      scopes: [],
      dynamic: [],
      environmentGrants: {},
    });
    expect(bundleFolder(policy)).toEqual({
      root: '/ci',
      path: '/ci/ci-handbook-sync-wauzers-owners',
    });
  });

  it.each(c.events)('authenticates a direct job on main for %s', async event => {
    expect(await verify(production, claims(c, event))).toMatchObject({
      status: 'verified',
      workload: c.workload,
    });
  });

  it('refuses an unprotected ref', async () => {
    const base = claims(c);
    const unprotected = { ...base };
    delete unprotected.ref_protected;
    for (const body of [unprotected, { ...base, ref_protected: 'false' }]) {
      expect(await verify(production, body)).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  });

  const rejectedClaims: Record<string, string>[] = [
    { repository_id: '1' },
    { repository_owner_id: '1' },
    { environment: 'unlisted', sub: subject({ ...c, environment: 'unlisted' }) },
    { event_name: 'schedule' },
    { ref: 'refs/heads/feature' },
    { job_workflow_ref: workflow({ ...c, workflow: 'other.yml' }) },
    { workflow_ref: workflow({ ...c, workflow: 'other.yml' }) },
  ];
  it.each(rejectedClaims)('refuses changed claims %j', async changes => {
    expect(await verify(production, { ...claims(c), ...changes })).toMatchObject({
      status: 'denied',
    });
  });

  it('does not authenticate on development STS', async () => {
    expect(await verify(development, claims(c))).toMatchObject({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });
});

describe('cross-policy resolution', () => {
  it('resolves each kilo-bench workflow to its own workload on the bench environment', async () => {
    for (const c of CASES.filter(entry => entry.repository === 'Kilo-Org/kilo-bench')) {
      expect(await verify(production, claims(c))).toMatchObject({
        status: 'verified',
        workload: c.workload,
      });
    }
  });

  it('keeps publish.yml release apart from publish.yml release-keys', async () => {
    const publish = CASES.find(c => c.workload === 'ci-kilocode-publish-version');
    if (publish === undefined) throw new Error('publish-version case missing');
    expect(await verify(production, claims(publish))).toMatchObject({
      status: 'verified',
      workload: 'ci-kilocode-publish-version',
    });
    // The shared `release` environment also holds `publish` and `oidc-check`, which carry
    // `id-token: write`; STS sees the workflow file and environment, never the job, so a job in
    // `release` must not receive the bot mint.
    for (const sub of [
      subject({ ...publish, environment: 'release' }, true),
      subject({ ...publish, environment: 'release' }, false),
    ]) {
      const shared = { ...claims(publish), environment: 'release', sub };
      const outcome = await verify(production, shared);
      expect(outcome, sub).toMatchObject({ status: 'denied' });
      expect(outcome).not.toMatchObject({ workload: 'ci-kilocode-publish-version' });
    }
    const releaseKeys = {
      ...claims(publish),
      environment: 'release-keys',
      sub: 'repo:Kilo-Org/kilocode:environment:release-keys',
    };
    expect(await verify(production, releaseKeys)).toMatchObject({
      status: 'verified',
      workload: 'ci-kilocode-release',
    });
  });

  it('admits the Landing review-bot identity alone', async () => {
    const bot = CASES.find(c => c.workload === 'ci-kilocode-landing-review-bot');
    if (bot === undefined) throw new Error('landing bot case missing');
    expect(await verify(production, claims(bot))).toMatchObject({
      status: 'verified',
      workload: 'ci-kilocode-landing-review-bot',
    });
  });
});
