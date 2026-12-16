import {
  STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_APPLY,
  STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_DRY_RUN,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import { bundleFolder, D53_M112_CI_BUNDLE_CARVE_OUT } from '../../src/policy/schema';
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

type StsEnvironment = 'production' | 'development';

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

const EXPECTED: Expected[] = [
  {
    workload: 'ci-vercel-promote',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'promote-vercel-deployment.yml',
    events: CARVE_OUT_EVENTS,
    secrets: ['AXIOM_ANNOTATION_TOKEN'],
    callers: ['deploy-production.yml', 'redeploy-web.yml', 'deploy-ai-gateway-secure-proxy.yml'],
    carveOut: true,
  },
  {
    workload: 'ci-cloud-agent-sentry',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'cloud-agent-sentry-sourcemaps.yml',
    events: CARVE_OUT_EVENTS,
    secrets: ['SENTRY_AUTH_TOKEN'],
    callers: ['deploy-production.yml', 'worker-version-deploy.yml', 'deploy-workers.yml'],
    carveOut: true,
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
    // o11y's account-wide Workers Scripts Write group is bound to this one job file, so no other
    // Worker's deploy job can present its identity.
    workload: 'ci-deploy-o11y',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-o11y.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-o11y-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
        ],
        zones: ['9f7103cbcadbe93a052c120f231e8507'],
        intendedScripts: ['o11y'],
        intendedRoutes: [],
        ttlSeconds: 3600,
        maxActive: 1,
        maxPerHour: 6,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    // uts and uts-feed deploy from their own workflows under their own verified identities; sts
    // registers the same shape, staged for the Phase 2 cutover. Each policy maps one script tag,
    // so its token is scoped to that single Worker.
    workload: 'ci-deploy-sts',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-sts.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-sts-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
          { id: '366f57075ffc42689627bcf8242a1b6d', name: 'Queues Write', scope: 'account' },
        ],
        zones: ['9015982a6cbafaed20fc9ed84b5fdaca'],
        intendedScripts: ['sts'],
        scriptTags: { sts: '1c85818c62ee49379f27b2592db9330a' },
        intendedRoutes: [],
        ttlSeconds: 1800,
        maxActive: 2,
        maxPerHour: 12,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-deploy-uts',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-uts.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-uts-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
          { id: '366f57075ffc42689627bcf8242a1b6d', name: 'Queues Write', scope: 'account' },
        ],
        zones: ['9f7103cbcadbe93a052c120f231e8507'],
        intendedScripts: ['uts'],
        scriptTags: { uts: 'b9f7077af4ae4addbe235d82385fe75f' },
        intendedRoutes: [],
        ttlSeconds: 3600,
        maxActive: 1,
        maxPerHour: 12,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-deploy-uts-feed',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-uts-feed.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-uts-feed-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
        ],
        zones: ['9f7103cbcadbe93a052c120f231e8507'],
        intendedScripts: ['uts-feed'],
        scriptTags: { 'uts-feed': '944c7e786101476f93d024c78517d17b' },
        intendedRoutes: [],
        ttlSeconds: 3600,
        maxActive: 1,
        maxPerHour: 12,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-deploy-audit-relay',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-audit-relay.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-audit-relay-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
          { id: '366f57075ffc42689627bcf8242a1b6d', name: 'Queues Write', scope: 'account' },
          {
            id: 'bf7481a1826f439697cb59a20b22293e',
            name: 'Workers R2 Storage Write',
            scope: 'account',
          },
        ],
        zones: ['9f7103cbcadbe93a052c120f231e8507'],
        intendedScripts: ['audit-relay'],
        scriptTags: { 'audit-relay': '154c59e51d944e0bbd17e07a3eb5e334' },
        intendedRoutes: [],
        ttlSeconds: 3600,
        maxActive: 1,
        maxPerHour: 12,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-deploy-internal-read-proxy',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-internal-read-proxy.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-internal-read-proxy-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
          { id: '366f57075ffc42689627bcf8242a1b6d', name: 'Queues Write', scope: 'account' },
        ],
        zones: ['9f7103cbcadbe93a052c120f231e8507'],
        intendedScripts: ['internal-read-proxy'],
        scriptTags: { 'internal-read-proxy': 'cec5847b0e364a1389272729d561a5cf' },
        intendedRoutes: [],
        ttlSeconds: 3600,
        maxActive: 1,
        maxPerHour: 12,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-deploy-cloud-agent-next',
    stsEnvironment: 'production',
    environment: 'production',
    workflow: 'deploy-cloud-agent-next.yml',
    events: CARVE_OUT_EVENTS,
    secrets: [],
    callers: ['deploy-production.yml', 'deploy-workers.yml', 'worker-version-deploy.yml'],
    dynamic: [
      {
        grant: 'cloudflare-deploy',
        permissionSet: 'cloud-cloud-agent-next-deploy',
        permissionGroups: [
          {
            id: 'e086da7e2179491d91ee5f35b3ca210a',
            name: 'Workers Scripts Write',
            scope: 'account',
          },
          {
            id: 'bdbcd690c763475a985e8641dddc09f7',
            name: 'Workers Containers Write',
            scope: 'account',
          },
          {
            id: '28f4b596e7d643029c524985477ae49a',
            name: 'Workers Routes Write',
            scope: 'zone',
          },
          { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read', scope: 'zone' },
          { id: '366f57075ffc42689627bcf8242a1b6d', name: 'Queues Write', scope: 'account' },
          {
            id: 'bf7481a1826f439697cb59a20b22293e',
            name: 'Workers R2 Storage Write',
            scope: 'account',
          },
        ],
        zones: ['1417bcc629d528e478b1da6615ea3799', '947a49e543b03ac79e48ac4d37159165'],
        intendedScripts: ['cloud-agent-next'],
        scriptTags: { 'cloud-agent-next': 'c9d11be997b14c28934f5ba5161bfa96' },
        intendedRoutes: ['*.cloud-agent.kiloapps.ai/*'],
        ttlSeconds: 3600,
        maxActive: 1,
        maxPerHour: 12,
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
    events: ['schedule', 'workflow_dispatch'],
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
    events: ['schedule', 'workflow_dispatch'],
    secrets: ['EXPO_TOKEN'],
    carveOut: false,
  },
  {
    workload: 'ci-kilo-app-release-notes',
    stsEnvironment: 'production',
    environment: 'release-catalog-notes',
    workflow: 'kilo-app-release.yml',
    events: ['schedule', 'workflow_dispatch'],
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
    callers: ['ci.yml', 'uts-production-migrations.yml'],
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
    workload: 'ci-prod-operator-read',
    stsEnvironment: 'production',
    environment: 'production-operator-scripts-read',
    workflow: 'prod-operator-script.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    dynamic: [
      {
        grant: 'db-migration-lease',
        target: 'app-readonly',
        ttlSeconds: 1800,
        maxPerRun: 2,
        maxPerHour: 30,
        defaultStatementTimeoutMs: 120000,
        maxStatementTimeoutMs: 1800000,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-prod-operator-write',
    stsEnvironment: 'production',
    environment: 'production-operator-scripts-write',
    workflow: 'prod-operator-script.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    dynamic: [
      {
        grant: 'db-migration-lease',
        target: 'app-dml',
        ttlSeconds: 1800,
        maxPerRun: 2,
        maxPerHour: 20,
        defaultStatementTimeoutMs: 120000,
        maxStatementTimeoutMs: 1800000,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-prod-operator-backfill-dry-run',
    stsEnvironment: 'production',
    environment: 'production-operator-scripts-read',
    workflow: 'retained-disk-backfill.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    mint: STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_DRY_RUN,
    carveOut: false,
  },
  {
    workload: 'ci-prod-operator-backfill-apply',
    stsEnvironment: 'production',
    environment: 'production-operator-scripts-write',
    workflow: 'retained-disk-backfill.yml',
    events: ['workflow_dispatch'],
    secrets: [],
    mint: STS_CLOUD_AGENT_NEXT_RETAINED_DISK_BACKFILL_APPLY,
    carveOut: false,
  },
  {
    workload: 'ci-env-sync-github',
    stsEnvironment: 'production',
    environment: 'production-env-sync',
    workflow: 'reconcile-env-vars.yml',
    events: ['push', 'schedule', 'workflow_dispatch'],
    callers: ['sync-env-vars.yml'],
    secrets: [],
    dynamic: [
      {
        grant: 'github-app-token',
        installation: 'kilo-env-sync',
        repositories: ['Kilo-Org/cloud'],
        permissions: { actions_variables: 'write' },
        maxPerHour: 12,
        maxPerRun: 2,
      },
    ],
    carveOut: false,
  },
  {
    workload: 'ci-eas-env-sync',
    stsEnvironment: 'production',
    environment: 'production-eas-env-sync',
    workflow: 'reconcile-env-vars.yml',
    events: ['push', 'schedule', 'workflow_dispatch'],
    callers: ['sync-env-vars.yml'],
    secrets: ['EXPO_TOKEN', 'SENTRY_AUTH_TOKEN'],
    carveOut: false,
  },
];

/** Every GitHub environment a cloud job can name, plus none. */
const GITHUB_ENVIRONMENTS = [
  'production',
  'production-env-sync',
  'production-eas-env-sync',
  'production-vercel-decision',
  'production-vercel-promote-secure-proxy',
  'production-vercel-app',
  'production-vercel-ai-gateway',
  'production-vercel-ai-gateway-secure-proxy',
  'production-catalog-merge',
  'production-operator-scripts-read',
  'production-operator-scripts-write',
  'release',
  'release-kilo-mcp',
  'release-expo-preflight',
  'release-catalog-notes',
  'kilo-app-changelog-pr',
  'meta-janitor-approve',
  'kilo-mcp-release',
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
      for (const other of ['production', 'development'] as const) {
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

  it.each([
    ['uts-production-migrations.yml', 'workflow_dispatch', 'uts-production-migrations'],
    ['deploy-workers.yml', 'workflow_dispatch', 'production'],
    ['worker-version-deploy.yml', 'workflow_dispatch', 'production'],
  ])('accepts additional top-level caller %s', async (caller, event, environment) => {
    const file = environment === 'production' ? 'cloud-agent-sentry-sourcemaps.yml' : caller;
    const { verify } = await fixture('production');
    expect(await verify(claims(environment, file, event, MAIN, caller))).toMatchObject({
      status: 'verified',
      workload: environment === 'production' ? 'ci-cloud-agent-sentry' : 'ci-uts-migrate',
    });
  });

  it('refuses a caller the policy does not pin, and a missing caller', async () => {
    const { verify } = await fixture('production');
    for (const [workload, file, event, environment] of [
      ['ci-vercel-promote', 'promote-vercel-deployment.yml', 'workflow_run', 'production'],
      ['ci-kilo-mcp-release', 'kilo-mcp-release.yml', 'workflow_run', 'release-kilo-mcp'],
      ['ci-cloud-agent-sentry', 'cloud-agent-sentry-sourcemaps.yml', 'workflow_run', 'production'],
      ['ci-uts-migrate', 'uts-production-migrations.yml', 'push', 'uts-production-migrations'],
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
            // A token of another file may match only a policy that holds no secret bundle, or its
            // own file's policy: it must never open another workflow's bundle.
            if (outcome.status === 'verified') {
              if (holders.has(outcome.workload)) {
                expect(
                  EXPECTED.some(
                    other => other.workload === outcome.workload && other.workflow === file
                  ),
                  `${file} ${event}`
                ).toBe(true);
              }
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
secrets: ${overrides.secrets ?? '[AXIOM_ANNOTATION_TOKEN]'}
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
      ['a token grant', { extra: "scopes: ['web:sts.canary']" }],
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
});
