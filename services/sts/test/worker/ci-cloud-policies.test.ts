import { STS_WEB_MCP_CATALOG_TOKEN_MINT } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import {
  bundleFolder,
  CI_VERCEL_DECISION_BUNDLE_EXCEPTION,
  D53_M112_CI_BUNDLE_CARVE_OUT,
} from '../../src/policy/schema';
import { CLOUD_WORKFLOW_FILES } from './cloud-workflow-files';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';

// The shipped Kilo-Org/cloud CI bundle policies, checked against the exact GitHub Actions identities
// their workflows present. Kilo-Org/cloud issues the immutable subject format.
const STS_ISSUER = 'https://sts.test';
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const REPOSITORY_ID = '1145038391';
const OWNER_ID = '201822503';
const WORKFLOWS = 'Kilo-Org/cloud/.github/workflows';
const MAIN = 'refs/heads/main';
const CARVE_OUT_EVENTS = ['workflow_run', 'schedule', 'workflow_dispatch'];

type StsEnvironment = 'production' | 'staging';

type Expected = {
  workload: string;
  stsEnvironment: StsEnvironment;
  /** The GitHub environment; absent for a job without one. */
  environment?: string;
  workflow: string;
  events: string[];
  secrets: string[];
  /** The top-level workflows whose runs may call the job, when the policy pins them. */
  callers?: string[];
  mint?: { audience: string; scope: string };
  dynamic?: Record<string, unknown>[];
  /** Inside D53_M112_CI_BUNDLE_CARVE_OUT. */
  carveOut: boolean;
};

/** The stage job's GitHub environment for each Vercel environment and project, and its token. */
const VERCEL_STAGE = (
  [
    ['production', 'app', 'VERCEL_TOKEN_APP', 'deploy-production.yml'],
    ['production', 'ai-gateway', 'VERCEL_TOKEN_AI_GATEWAY', 'deploy-production.yml'],
    [
      'production',
      'ai-gateway-secure-proxy',
      'VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY',
      'deploy-ai-gateway-secure-proxy.yml',
    ],
    ['staging', 'app', 'VERCEL_TOKEN_APP', 'deploy-staging.yml'],
    ['staging', 'ai-gateway', 'VERCEL_TOKEN_AI_GATEWAY', 'deploy-staging.yml'],
  ] as const
).map(([target, project, token, caller]) => ({
  environment: `${target}-vercel-${project}`,
  workload: `ci-vercel-stage-${target}-${project}`,
  token,
  caller,
}));
const VERCEL_PROJECT_TOKENS = [
  'VERCEL_TOKEN_APP',
  'VERCEL_TOKEN_AI_GATEWAY',
  'VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY',
];

const EXPECTED: Expected[] = [
  ...VERCEL_STAGE.map(stage => ({
    workload: stage.workload,
    stsEnvironment: 'production' as const,
    environment: stage.environment,
    workflow: 'stage-vercel-deployment.yml',
    events:
      stage.token === 'VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY'
        ? ['workflow_dispatch']
        : CARVE_OUT_EVENTS,
    secrets: [stage.token],
    callers: [stage.caller],
    carveOut: true,
  })),
  {
    workload: 'ci-vercel-promote',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'promote-vercel-deployment.yml',
    events: CARVE_OUT_EVENTS,
    secrets: ['VERCEL_TOKEN', 'AXIOM_ANNOTATION_TOKEN'],
    callers: ['deploy-production.yml', 'redeploy-web.yml', 'deploy-ai-gateway-secure-proxy.yml'],
    carveOut: true,
  },
  {
    workload: 'ci-vercel-decision',
    stsEnvironment: 'production',
    environment: 'production-vercel-decision',
    workflow: 'decide-vercel-apps.yml',
    events: CARVE_OUT_EVENTS,
    secrets: ['VERCEL_TOKEN_APP', 'VERCEL_TOKEN_AI_GATEWAY'],
    callers: ['deploy-production.yml', 'deploy-staging.yml'],
    carveOut: false,
  },
  {
    workload: 'ci-vercel-promote-secure-proxy',
    stsEnvironment: 'production',
    environment: 'production-vercel-promote-secure-proxy',
    workflow: 'promote-vercel-deployment.yml',
    events: ['workflow_dispatch'],
    secrets: ['VERCEL_TOKEN'],
    callers: ['deploy-ai-gateway-secure-proxy.yml'],
    carveOut: true,
  },
  {
    workload: 'ci-cloud-agent-sentry',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'cloud-agent-sentry-sourcemaps.yml',
    events: CARVE_OUT_EVENTS,
    secrets: ['SENTRY_AUTH_TOKEN'],
    carveOut: true,
  },
  {
    workload: 'ci-cloud-agent-sentry-staging',
    stsEnvironment: 'production',
    environment: 'staging',
    workflow: 'cloud-agent-sentry-sourcemaps.yml',
    events: CARVE_OUT_EVENTS,
    secrets: ['SENTRY_AUTH_TOKEN'],
    carveOut: true,
  },
  {
    workload: 'ci-cloud-agent-e2e',
    stsEnvironment: 'production',
    environment: 'cloud-agent-e2e',
    workflow: 'cloud-agent-e2e.yml',
    events: ['workflow_dispatch'],
    secrets: ['E2E_ACCESS_CLIENT_ID', 'E2E_ACCESS_CLIENT_SECRET'],
    carveOut: false,
  },
  {
    workload: 'ci-kilo-mcp-release',
    stsEnvironment: 'production',
    environment: 'release-kilo-mcp',
    workflow: 'kilo-mcp-release.yml',
    events: ['workflow_run', 'schedule', 'workflow_dispatch'],
    secrets: [],
    callers: ['deploy-production.yml'],
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
        maxPerHour: 6,
        maxPerRun: 4,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-cloud-catalog-merge',
    stsEnvironment: 'production',
    environment: 'production-catalog-merge',
    workflow: 'kilo-mcp-catalog.yml',
    events: ['push'],
    secrets: [],
    mint: STS_WEB_MCP_CATALOG_TOKEN_MINT,
    carveOut: false,
  },
  {
    workload: 'ci-cloud-extension-release',
    stsEnvironment: 'production',
    environment: 'release',
    workflow: 'extension-store-release.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
        maxPerHour: 6,
        maxPerRun: 4,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-kilo-app-release',
    stsEnvironment: 'production',
    environment: 'release',
    workflow: 'kilo-app-release.yml',
    events: ['push', 'schedule', 'workflow_dispatch'],
    secrets: ['EXPO_TOKEN'],
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
        maxPerHour: 6,
        maxPerRun: 6,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-kilo-app-release-preflight',
    stsEnvironment: 'production',
    environment: 'release-expo-preflight',
    workflow: 'kilo-app-release.yml',
    events: ['push', 'schedule', 'workflow_dispatch'],
    secrets: ['EXPO_TOKEN'],
    carveOut: false,
  },
  {
    workload: 'ci-kilo-app-release-notes',
    stsEnvironment: 'production',
    environment: 'release-catalog-notes',
    workflow: 'kilo-app-release.yml',
    events: ['push', 'schedule', 'workflow_dispatch'],
    secrets: [],
    mint: STS_WEB_MCP_CATALOG_TOKEN_MINT,
    carveOut: false,
  },
  {
    workload: 'ci-kilo-app-changelog-history',
    stsEnvironment: 'production',
    environment: 'release-catalog-notes',
    workflow: 'kilo-app-changelog-history.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    mint: STS_WEB_MCP_CATALOG_TOKEN_MINT,
    carveOut: false,
  },
  {
    // The rewrite job's PR create, in its own environment so the bundle that runs
    // the rewrite script never carries the App key.
    workload: 'ci-kilo-app-changelog-pr',
    stsEnvironment: 'production',
    environment: 'kilo-app-changelog-pr',
    workflow: 'kilo-app-changelog-history.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'read', pull_requests: 'write' },
        maxPerHour: 4,
      },
    ],
    carveOut: false,
  },
  {
    // The only policy that accepts `issue_comment`: the janitor approval opens a
    // review with the App token, because the repository refuses a GITHUB_TOKEN
    // approve and the janitor PR's author is kilo-code-bot.
    workload: 'ci-meta-janitor-approve',
    stsEnvironment: 'production',
    environment: 'meta-janitor-approve',
    workflow: 'meta-janitor-approve.yml',
    events: ['issue_comment'],
    secrets: [],
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/cloud'],
        permissions: { pull_requests: 'write' },
        maxPerHour: 12,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-uts-migrate',
    stsEnvironment: 'production',
    environment: 'uts-production-migrations',
    workflow: 'uts-production-migrations.yml',
    events: ['push', 'workflow_dispatch'],
    secrets: [],
    dynamic: [
      {
        grant: 'db-migration-lease',
        target: 'uts',
        ttlSeconds: 900,
        maxPerRun: 2,
        maxPerHour: 60,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-uts-migrate-staging',
    stsEnvironment: 'staging',
    environment: 'staging',
    workflow: 'uts-staging-migrations.yml',
    events: ['workflow_run', 'schedule', 'workflow_dispatch'],
    secrets: [],
    dynamic: [
      {
        grant: 'db-migration-lease',
        target: 'uts',
        ttlSeconds: 900,
        maxPerRun: 2,
        maxPerHour: 60,
      },
    ],
    carveOut: false,
  },
];

/** Every GitHub environment a cloud job can name, plus none. */
const GITHUB_ENVIRONMENTS = [
  'production',
  'staging',
  'production-vercel-decision',
  'production-vercel-promote-secure-proxy',
  'production-catalog-merge',
  ...VERCEL_STAGE.map(stage => stage.environment),
  'release',
  'release-kilo-mcp',
  'release-expo-preflight',
  'release-catalog-notes',
  'kilo-app-changelog-pr',
  'meta-janitor-approve',
  'kilo-mcp-release',
  'cloud-agent-e2e',
  'cloud-agent-runtime-publication',
  'uts-production-migrations',
  'copilot',
  'scheduled-deploy-production',
  undefined,
];

const pinned = (file: string, ref = MAIN) => `${WORKFLOWS}/${file}@${ref}`;

/**
 * The top-level workflow a job file runs under, for the pinned policies: the first listed caller
 * of the policy that runs that job in that environment. A file no expected policy names runs
 * itself, as a directly dispatched workflow does.
 */
function callerFor(environment: string | undefined, file: string): string {
  return (
    EXPECTED.find(policy => policy.workflow === file && policy.environment === environment)
      ?.callers?.[0] ?? file
  );
}

function claims(
  environment: string | undefined,
  file: string,
  event: string,
  ref = MAIN,
  callerFile = callerFor(environment, file)
): Record<string, string> {
  const repository = `repo:Kilo-Org@${OWNER_ID}/cloud@${REPOSITORY_ID}`;
  return {
    sub:
      environment === undefined
        ? `${repository}:ref:${ref}`
        : `${repository}:environment:${environment}`,
    repository_id: REPOSITORY_ID,
    repository_owner_id: OWNER_ID,
    repository: 'Kilo-Org/cloud',
    repository_owner: 'Kilo-Org',
    ...(environment === undefined ? {} : { environment }),
    ref,
    event_name: event,
    job_workflow_ref: pinned(file, ref),
    workflow_ref: pinned(callerFile, ref),
    run_id: '4242',
  };
}

async function fixture(environment: StsEnvironment): Promise<{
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

const cases = EXPECTED.flatMap(policy =>
  policy.events.map(event => [policy.workload, policy.workflow, event, policy] as const)
);

/** The cloud policies whose bundle holds a secret, by workload. */
function secretHolders(): Set<string> {
  return new Set(
    policyIndex
      .all()
      .filter(policy => policy.identity.kind === 'github-oidc' && policy.secrets.length > 0)
      .filter(
        policy =>
          policy.identity.kind === 'github-oidc' && policy.identity.repositoryId === REPOSITORY_ID
      )
      .map(policy => policy.workload)
  );
}

describe('shipped Kilo-Org/cloud CI bundle policies', () => {
  it('load with exactly the requested identity and secrets, bundles in /ci', () => {
    const shipped = policyIndex
      .all()
      .filter(policy => policy.identity.kind === 'github-oidc')
      .filter(
        policy =>
          policy.identity.kind === 'github-oidc' &&
          policy.identity.repositoryId === REPOSITORY_ID &&
          policy.secrets.length > 0
      );
    expect(shipped.map(policy => policy.workload).sort()).toEqual(
      EXPECTED.filter(expected => expected.secrets.length > 0)
        .map(expected => expected.workload)
        .sort()
    );
    for (const expected of EXPECTED) {
      const policy = policyIndex.get(expected.stsEnvironment, expected.workload);
      expect(policy, expected.workload).toMatchObject({
        workload: expected.workload,
        environments: [expected.stsEnvironment],
        secrets: expected.secrets,
        audiences: expected.mint ? [expected.mint.audience] : [],
        scopes: expected.mint ? [expected.mint.scope] : [],
        dynamic: expected.dynamic ?? [],
        identity: {
          kind: 'github-oidc',
          repository: 'Kilo-Org/cloud',
          repositoryId: REPOSITORY_ID,
          repositoryOwnerId: OWNER_ID,
          refs: [MAIN],
          jobWorkflowRefs: [pinned(expected.workflow)],
          events: expected.events,
        },
      });
      expect(policy?.identity).not.toHaveProperty('legacySubject');
      if (policy === null || policy.identity.kind !== 'github-oidc') {
        throw new Error(`${expected.workload} is not served in ${expected.stsEnvironment}`);
      }
      expect(policy.identity.environment).toBe(expected.environment);
      for (const other of ['production', 'staging'] as const) {
        if (other !== expected.stsEnvironment) {
          expect(policyIndex.get(other, expected.workload)).toBeNull();
        }
      }
      expect(bundleFolder(policy)).toEqual({ root: '/ci', path: `/ci/${expected.workload}` });
    }
  });

  it.each(cases)('issues %s for %s on %s', async (workload, file, event, policy) => {
    const { verify } = await fixture(policy.stsEnvironment);
    expect(await verify(claims(policy.environment, file, event))).toMatchObject({
      status: 'verified',
      workload,
      provider: 'github',
      run: { jobWorkflowRef: pinned(file), runId: '4242' },
    });
  });

  it('accepts the direct cloud-agent-e2e job by its workflow file, not job_workflow_ref', async () => {
    expect(policyIndex.get('production', 'ci-cloud-agent-e2e')?.identity).toMatchObject({
      directWorkflow: true,
    });
    const { verify } = await fixture('production');
    const { job_workflow_ref: _jobWorkflowRef, ...withoutJobWorkflow } = claims(
      'cloud-agent-e2e',
      'cloud-agent-e2e.yml',
      'workflow_dispatch'
    );
    expect(await verify(withoutJobWorkflow)).toMatchObject({
      status: 'verified',
      workload: 'ci-cloud-agent-e2e',
    });

    const { workflow_ref: _workflowRef, ...withoutWorkflow } = withoutJobWorkflow;
    expect(await verify(withoutWorkflow)).toMatchObject({ status: 'denied' });
    expect(await verify({ ...withoutJobWorkflow, workflow_ref: pinned('ci.yml') })).toMatchObject({
      status: 'denied',
    });
  });

  it.each(cases)('refuses %s for %s on another ref', async (workload, file, event, policy) => {
    const { verify } = await fixture(policy.stsEnvironment);
    for (const ref of [
      'refs/heads/feature',
      'refs/heads/main2',
      'refs/tags/v1',
      'refs/pull/1/merge',
    ]) {
      for (const jobWorkflowRef of [pinned(file, ref), pinned(file)]) {
        const outcome = await verify({
          ...claims(policy.environment, file, event),
          ref,
          job_workflow_ref: jobWorkflowRef,
        });
        expect(outcome, `${ref} ${jobWorkflowRef}`).toMatchObject({ status: 'denied' });
        expect(outcome).not.toMatchObject({ workload });
      }
    }
  });

  it.each(EXPECTED)('refuses $workload on an unlisted event', async policy => {
    const { verify } = await fixture(policy.stsEnvironment);
    const unlisted = [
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
    ].filter(event => !policy.events.includes(event));
    expect(unlisted.length).toBeGreaterThan(0);
    for (const event of unlisted) {
      expect(await verify(claims(policy.environment, policy.workflow, event)), event).toMatchObject(
        {
          status: 'denied',
          reason: 'identity_rejected',
          subject: { actor: policy.workload, claims: { event_name: event } },
        }
      );
    }
  });

  it.each(EXPECTED)('refuses $workload in another GitHub environment', async policy => {
    const { verify } = await fixture(policy.stsEnvironment);
    for (const environment of GITHUB_ENVIRONMENTS) {
      if (environment === policy.environment) continue;
      const outcome = await verify(claims(environment, policy.workflow, policy.events[0] ?? ''));
      // The same file in its other environment may verify, as that environment's own policy.
      expect(outcome, `${policy.workload} in ${environment ?? 'no environment'}`).not.toMatchObject(
        { workload: policy.workload }
      );
      if (outcome.status === 'verified') {
        if (policy.workload === 'ci-cloud-catalog-merge' && environment === 'production') {
          expect(outcome.workload).toBe('ci-deploy-cloud-mcp-catalog');
          expect(policyIndex.get('production', outcome.workload)?.secrets).toEqual([]);
          continue;
        }
        expect(
          EXPECTED.some(
            other =>
              other.workload === outcome.workload &&
              other.workflow === policy.workflow &&
              other.environment === environment
          ),
          `${policy.workload} in ${environment ?? 'no environment'}`
        ).toBe(true);
      }
    }
  });

  it('refuses a caller the policy does not pin, and a missing caller', async () => {
    const { verify } = await fixture('production');
    for (const [workload, file, event, environment] of [
      ['ci-vercel-promote', 'promote-vercel-deployment.yml', 'workflow_run', 'production'],
      [
        'ci-vercel-decision',
        'decide-vercel-apps.yml',
        'workflow_run',
        'production-vercel-decision',
      ],
      ['ci-kilo-mcp-release', 'kilo-mcp-release.yml', 'workflow_run', 'release-kilo-mcp'],
    ] as const) {
      const base = claims(environment, file, event);
      expect(base.workflow_ref).not.toBe(pinned(file));
      const wrong = await verify({
        ...base,
        workflow_ref: pinned('stale-prs', 'refs/heads/main'),
      });
      expect(wrong, workload).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: workload, claims: { caller_workflow: 'mismatch' } },
      });
      const { workflow_ref: _missing, ...withoutCaller } = base;
      expect(await verify(withoutCaller), workload).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: workload, claims: { caller_workflow: 'missing' } },
      });
    }
  });

  it('refuses another repository id or owner id', async () => {
    const { verify } = await fixture('production');
    const base = claims('production', 'promote-vercel-deployment.yml', 'workflow_run');
    const changes: Record<string, string>[] = [
      { repository_id: '999999999' },
      { repository_owner_id: '1' },
      { sub: `repo:Kilo-Org@${OWNER_ID}/cloud@999999999:environment:production` },
      { sub: 'repo:Kilo-Org/cloud:environment:production' },
    ];
    for (const ids of changes) {
      const outcome = await verify({ ...base, ...ids });
      expect(outcome, JSON.stringify(ids)).toMatchObject({ status: 'denied' });
      expect(outcome).not.toMatchObject({ workload: 'ci-vercel-promote' });
    }
  });

  // Every caller of stage-vercel-deployment.yml presents the same job_workflow_ref, so the GitHub
  // environment is what tells one Vercel project's job from another's: a token of one project's
  // stage job, or of the promote job, opens no other project's token, in any environment or event.
  describe('Vercel project tokens', () => {
    it.each(VERCEL_STAGE)('a stage job in $environment opens $token only', async stage => {
      const { verify } = await fixture('production');
      const events =
        stage.token === 'VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY'
          ? ['workflow_dispatch']
          : CARVE_OUT_EVENTS;
      for (const event of events) {
        const outcome = await verify(
          claims(stage.environment, 'stage-vercel-deployment.yml', event)
        );
        expect(outcome, event).toMatchObject({ status: 'verified', workload: stage.workload });
        if (outcome.status !== 'verified') throw new Error(event);
        expect(policyIndex.get('production', outcome.workload)?.secrets).toEqual([stage.token]);
      }
    });

    it('opens at most the project token of the GitHub environment a stage or promote job runs in', async () => {
      for (const stsEnvironment of ['production', 'staging'] as const) {
        const { verify } = await fixture(stsEnvironment);
        for (const file of ['stage-vercel-deployment.yml', 'promote-vercel-deployment.yml']) {
          for (const environment of GITHUB_ENVIRONMENTS) {
            const own = VERCEL_STAGE.find(stage => stage.environment === environment);
            for (const event of CARVE_OUT_EVENTS) {
              const outcome = await verify(claims(environment, file, event));
              const label = `${stsEnvironment} ${file} ${environment ?? 'no environment'} ${event}`;
              const secrets =
                outcome.status === 'verified'
                  ? (policyIndex.get(stsEnvironment, outcome.workload)?.secrets ?? [])
                  : [];
              const opened = secrets.filter(secret => VERCEL_PROJECT_TOKENS.includes(secret));
              if (
                file === 'stage-vercel-deployment.yml' &&
                own &&
                stsEnvironment === 'production' &&
                (own.token !== 'VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY' ||
                  event === 'workflow_dispatch')
              ) {
                expect(opened, label).toEqual([own.token]);
              } else {
                expect(opened, label).toEqual([]);
              }
            }
          }
        }
      }
    });

    it('keeps the promote job on the team token, with no project token', () => {
      // The team token: project tokens cannot promote.
      expect(policyIndex.get('production', 'ci-vercel-promote')?.secrets).toEqual([
        'VERCEL_TOKEN',
        'AXIOM_ANNOTATION_TOKEN',
      ]);
      expect(policyIndex.get('production', 'ci-vercel-promote-secure-proxy')?.secrets).toEqual([
        'VERCEL_TOKEN',
      ]);
    });
  });

  // D53/M112 security requirement: each carve-out policy admits one workflow file, and a token from
  // any other workflow file of this repository, on the carve-out triggers and in that policy's
  // GitHub environment, opens no secret bundle of it.
  describe('D53/M112 carve-out', () => {
    const carved = EXPECTED.filter(policy => policy.carveOut);

    it('lists exactly the carved-out policies, each with one workflow file of the carve-out', () => {
      const files: readonly string[] = D53_M112_CI_BUNDLE_CARVE_OUT.jobWorkflowRefs;
      const inCarveOut = policyIndex
        .all()
        .filter(
          policy =>
            policy.identity.kind === 'github-oidc' &&
            policy.identity.jobWorkflowRefs.some(entry => files.includes(entry))
        );
      expect(inCarveOut.map(policy => policy.workload).sort()).toEqual(
        carved.map(policy => policy.workload).sort()
      );
      for (const policy of inCarveOut) {
        if (policy.identity.kind !== 'github-oidc') throw new Error(policy.workload);
        expect(policy.identity.jobWorkflowRefs, policy.workload).toHaveLength(1);
      }
      // Every carve-out file is used by a shipped policy.
      expect(
        files.every(file =>
          inCarveOut.some(
            policy =>
              policy.identity.kind === 'github-oidc' && policy.identity.jobWorkflowRefs[0] === file
          )
        )
      ).toBe(true);
    });

    it.each(carved)(
      'refuses every other workflow file for $workload on the carve-out triggers',
      async policy => {
        const { verify } = await fixture(policy.stsEnvironment);
        const holders = secretHolders();
        for (const file of CLOUD_WORKFLOW_FILES) {
          if (file === policy.workflow) continue;
          for (const event of CARVE_OUT_EVENTS) {
            const outcome = await verify(claims(policy.environment, file, event));
            expect(outcome, `${file} ${event}`).not.toMatchObject({ workload: policy.workload });
            // A token of another file may match only that file's own policy, which then is not a
            // secret bundle of another workflow.
            if (outcome.status === 'verified') {
              expect(holders.has(outcome.workload), `${file} ${event}`).toBe(
                EXPECTED.some(
                  other => other.workload === outcome.workload && other.workflow === file
                )
              );
            }
          }
        }
      }
    );

    it.each(carved)('matches the job workflow ref of $workload exactly', async policy => {
      const { verify } = await fixture(policy.stsEnvironment);
      const job = pinned(policy.workflow);
      const stem = policy.workflow.replace(/\.yml$/, '');
      for (const jobWorkflowRef of [
        `${WORKFLOWS}/${policy.workflow}`,
        `${WORKFLOWS}/${policy.workflow}@refs/heads/mai`,
        `${WORKFLOWS}/${policy.workflow}@refs/heads/main/x`,
        `${WORKFLOWS}/${stem}.yaml@${MAIN}`,
        `${WORKFLOWS}/x-${policy.workflow}@${MAIN}`,
        `${WORKFLOWS}/sub/${policy.workflow}@${MAIN}`,
        `${WORKFLOWS}/*.yml@${MAIN}`,
        `kilo-org/cloud/.github/workflows/${policy.workflow}@${MAIN}`,
        `Kilo-Org/cloud-fork/.github/workflows/${policy.workflow}@${MAIN}`,
        `x${job}`,
        `${job}x`,
      ]) {
        for (const event of policy.events) {
          const outcome = await verify({
            ...claims(policy.environment, policy.workflow, event),
            job_workflow_ref: jobWorkflowRef,
          });
          expect(outcome, `${jobWorkflowRef} ${event}`).toMatchObject({ status: 'denied' });
        }
      }
    });

    const carveOutPolicy = (overrides: {
      workload?: string;
      environments?: string;
      repositoryId?: string;
      repositoryOwnerId?: string;
      environment?: string | null;
      refs?: string;
      workflows?: string;
      events?: string;
      extra?: string;
      secrets?: string;
    }) => `
workload: ${overrides.workload ?? 'ci-carve-test'}
environments: ${overrides.environments ?? '[production]'}
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '${overrides.repositoryId ?? REPOSITORY_ID}'
  repositoryOwnerId: '${overrides.repositoryOwnerId ?? OWNER_ID}'
${overrides.environment === null ? '' : `  environment: ${overrides.environment ?? 'production'}\n`}  refs: ${overrides.refs ?? `[${MAIN}]`}
  jobWorkflowRefs: ${overrides.workflows ?? `[${pinned('promote-vercel-deployment.yml')}]`}
  events: ${overrides.events ?? '[workflow_run, schedule, workflow_dispatch]'}
secrets: ${overrides.secrets ?? '[VERCEL_TOKEN]'}
${overrides.extra ?? ''}`;

    const load = (source: string) => () => loadPolicies({ 'ci-carve-test.yaml': source });

    it('admits a policy that meets every condition', () => {
      expect(load(carveOutPolicy({}))).not.toThrow();
      expect(load(carveOutPolicy({ events: '[workflow_run]' }))).not.toThrow();
    });

    it.each([
      [
        'a second workflow file',
        {
          workflows: `[${pinned('promote-vercel-deployment.yml')}, ${pinned('stage-vercel-deployment.yml')}]`,
        },
      ],
      ['a file outside the carve-out', { workflows: `[${pinned('deploy-workers.yml')}]` }],
      ['the push event', { events: '[workflow_run, push]' }],
      ['another repository id', { repositoryId: '1395255492' }],
      ['no GitHub environment', { environment: null }],
      ['no secret', { secrets: '[]' }],
      ['a token grant', { extra: "audiences: [web]\nscopes: ['web:sts.canary']" }],
      ['another repository owner id', { repositoryOwnerId: '1' }],
      [
        'an environment grant',
        { extra: 'environmentGrants:\n  production:\n    secrets: [OTHER_TOKEN]' },
      ],
    ])('refuses workflow_run with other events in production with %s', (_name, overrides) => {
      expect(load(carveOutPolicy(overrides))).toThrow(/workflow_run/);
    });

    it('refuses a carve-out file on another ref', () => {
      expect(
        load(
          carveOutPolicy({
            refs: '[refs/heads/main, refs/heads/release]',
            workflows: `[${pinned('promote-vercel-deployment.yml', 'refs/heads/release')}]`,
          })
        )
      ).toThrow(/workflow_run|accepts only refs\/heads\/main/);
    });

    // A dynamic grant takes the policy out of the carve-out, so it accepts workflow_run alone.
    it('refuses a carve-out policy with a dynamic grant', () => {
      expect(
        load(
          carveOutPolicy({
            extra:
              'dynamic:\n  - grant: github-app-token\n    installation: kilo-maintainer\n    repositories: [Kilo-Org/cloud]\n    permissions:\n      contents: read\n    maxPerHour: 1',
          })
        )
      ).toThrow(/workflow_run/);
    });

    it('refuses a carve-out policy with no event', () => {
      expect(load(carveOutPolicy({ events: '[]' }))).toThrow(/does not match the policy schema/);
    });
  });

  // M64: the Vercel decision policy is its own exact exception, so the D53/M112 list neither
  // admits it nor grows to cover it.
  describe('M64 Vercel decision exception', () => {
    const decision = EXPECTED.find(policy => policy.workload === 'ci-vercel-decision');
    if (decision === undefined) throw new Error('ci-vercel-decision is missing from EXPECTED');
    const [entry] = CI_VERCEL_DECISION_BUNDLE_EXCEPTION;
    if (entry === undefined) throw new Error('CI_VERCEL_DECISION_BUNDLE_EXCEPTION is empty');
    const callers = decision.callers;
    if (callers === undefined) throw new Error('ci-vercel-decision pins no callers');
    const callerWorkflowRefs = callers.map(file => pinned(file));

    it('pins exactly the shipped policy', () => {
      expect(entry).toEqual({
        workload: decision.workload,
        repository: 'Kilo-Org/cloud',
        repositoryId: REPOSITORY_ID,
        repositoryOwnerId: OWNER_ID,
        environment: decision.environment,
        refs: [MAIN],
        jobWorkflowRefs: [pinned(decision.workflow)],
        callerWorkflowRefs,
        events: decision.events,
        environments: [decision.stsEnvironment],
        secrets: decision.secrets,
      });
    });

    it('stays outside the D53/M112 carve-out', () => {
      expect(D53_M112_CI_BUNDLE_CARVE_OUT.jobWorkflowRefs).not.toContain(pinned(decision.workflow));
    });

    it('refuses every other workflow file on its triggers and environment', async () => {
      const { verify } = await fixture(decision.stsEnvironment);
      for (const file of CLOUD_WORKFLOW_FILES) {
        if (file === decision.workflow) continue;
        for (const event of CARVE_OUT_EVENTS) {
          const outcome = await verify(claims(decision.environment, file, event));
          expect(outcome, `${file} ${event}`).not.toMatchObject({ workload: decision.workload });
        }
      }
    });

    it('matches the job workflow ref of ci-vercel-decision exactly', async () => {
      const { verify } = await fixture(decision.stsEnvironment);
      const job = pinned(decision.workflow);
      const stem = decision.workflow.replace(/\.yml$/, '');
      for (const jobWorkflowRef of [
        `${WORKFLOWS}/${decision.workflow}`,
        `${WORKFLOWS}/${decision.workflow}@refs/heads/mai`,
        `${WORKFLOWS}/${decision.workflow}@refs/heads/main/x`,
        `${WORKFLOWS}/${stem}.yaml@${MAIN}`,
        `${WORKFLOWS}/x-${decision.workflow}@${MAIN}`,
        `${WORKFLOWS}/sub/${decision.workflow}@${MAIN}`,
        `${WORKFLOWS}/*.yml@${MAIN}`,
        `kilo-org/cloud/.github/workflows/${decision.workflow}@${MAIN}`,
        `Kilo-Org/cloud-fork/.github/workflows/${decision.workflow}@${MAIN}`,
        `x${job}`,
        `${job}x`,
      ]) {
        for (const event of decision.events) {
          const outcome = await verify({
            ...claims(decision.environment, decision.workflow, event),
            job_workflow_ref: jobWorkflowRef,
          });
          expect(outcome, `${jobWorkflowRef} ${event}`).toMatchObject({ status: 'denied' });
        }
      }
    });

    type DecisionOverrides = {
      workload?: string;
      environments?: string;
      repositoryId?: string;
      repositoryOwnerId?: string;
      environment?: string;
      refs?: string;
      workflows?: string;
      /** A YAML list; `null` omits the field. */
      callers?: string | null;
      events?: string;
      secrets?: string;
      identityExtra?: string;
      extra?: string;
    };

    const decisionPolicy = (overrides: DecisionOverrides = {}) => {
      const callers =
        overrides.callers === null
          ? ''
          : `  callerWorkflowRefs: ${overrides.callers ?? `[${callerWorkflowRefs.join(', ')}]`}\n`;
      return `workload: ${overrides.workload ?? 'ci-vercel-decision'}
environments: ${overrides.environments ?? '[production]'}
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '${overrides.repositoryId ?? REPOSITORY_ID}'
  repositoryOwnerId: '${overrides.repositoryOwnerId ?? OWNER_ID}'
  environment: ${overrides.environment ?? 'production-vercel-decision'}
  refs: ${overrides.refs ?? `[${MAIN}]`}
  jobWorkflowRefs: ${overrides.workflows ?? `[${pinned('decide-vercel-apps.yml')}]`}
${callers}${overrides.identityExtra ?? ''}  events: ${overrides.events ?? '[workflow_run, schedule, workflow_dispatch]'}
secrets: ${overrides.secrets ?? '[VERCEL_TOKEN_APP, VERCEL_TOKEN_AI_GATEWAY]'}
${overrides.extra ?? ''}`;
    };

    const load =
      (overrides: DecisionOverrides = {}) =>
      () =>
        loadPolicies({
          [`${overrides.workload ?? 'ci-vercel-decision'}.yaml`]: decisionPolicy(overrides),
        });

    it('admits the exact policy', () => {
      expect(load()).not.toThrow();
    });

    it.each([
      ['no caller workflow refs', { callers: null }],
      ['one caller workflow ref', { callers: `[${pinned('deploy-production.yml')}]` }],
      [
        'another caller workflow',
        {
          callers: `[${pinned('deploy-production.yml')}, ${pinned('deploy-ai-gateway-secure-proxy.yml')}]`,
        },
      ],
      [
        'a widened caller list',
        {
          callers: `[${pinned('deploy-production.yml')}, ${pinned('deploy-staging.yml')}, ${pinned('ci.yml')}]`,
        },
      ],
    ])('refuses %s', (_name: string, overrides: DecisionOverrides) => {
      expect(load(overrides)).toThrow(/workflow_run|does not match the policy schema/);
    });

    it.each([
      ['a workflow_run-only policy', { events: '[workflow_run]' }],
      ['an extra event', { events: '[workflow_run, schedule, workflow_dispatch, push]' }],
      ['one secret', { secrets: '[VERCEL_TOKEN_APP]' }],
      [
        'an extra secret',
        { secrets: '[VERCEL_TOKEN_APP, VERCEL_TOKEN_AI_GATEWAY, AXIOM_ANNOTATION_TOKEN]' },
      ],
      ['the broad production environment', { environment: 'production' }],
      ['another ref', { refs: '[refs/heads/release]' }],
      ['a file outside the exception', { workflows: `[${pinned('deploy-workers.yml')}]` }],
      ['another workload name', { workload: 'ci-vercel-decision-other' }],
      ['another repository id', { repositoryId: '1395255492' }],
      ['another repository owner id', { repositoryOwnerId: '1' }],
      ['a token grant', { extra: "audiences: [web]\nscopes: ['web:sts.canary']" }],
      [
        'an environment grant',
        { extra: 'environmentGrants:\n  production:\n    secrets: [OTHER_TOKEN]' },
      ],
      ['a job workflow event override', { identityExtra: '  jobWorkflowEvents: {}\n' }],
    ])('refuses %s', (_name: string, overrides: DecisionOverrides) => {
      expect(load(overrides)).toThrow(
        /workflow_run|does not match the policy schema|jobWorkflowEvents/
      );
    });
  });
});
