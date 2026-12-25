import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  CloudflareDeployTokenResultSchema,
  CloudflareDeployTokenRevokeResultSchema,
  type CloudflareDeployTokenResult,
} from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { sha256Base64Url } from '../../src/crypto/hash';
import {
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_MINTING_TOKEN_SECRET,
  DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS,
  DEPLOY_TOKEN_DELETES_PER_ALARM,
  DEPLOY_TOKEN_DELETE_RETRY_MS,
  DEPLOY_TOKEN_MINT_BUDGET_MS,
  DEPLOY_TOKEN_PRUNE_INTERVAL_MS,
  DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
  DEPLOY_TOKEN_REVOKE_CHECK_MS,
  DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX,
  DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK,
  DEPLOY_TOKEN_ROW_RETENTION_MS,
  DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
  DEPLOY_TOKEN_SWEEP_PAGE_SIZE,
  DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
  DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK,
  DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS,
  DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS,
  MINTING_FOLDER,
  type CloudflareDeployPins,
} from '../../src/constants';
import type { CloudflareTokenPolicy } from '../../src/cloudflare/client';
import {
  deployGrantCoverageSource,
  deployGrantCoverageTail,
  deployGrantSnapshotKey,
  normalizeDeployGrantCoverage,
} from '../../src/deploy-tokens/grant-coverage';
import { serveDeployToken } from '../../src/deploy-tokens/serve';
import { selectDeployTokenScriptTags } from '../../src/deploy-tokens/script-selection';
import { mintDoCapability } from '../../src/dos/capability-auth';
import {
  DeployTokenDO,
  coalescedRowPruneAt,
  deployGrantFingerprintSource,
  deployTokenPolicies,
  returnedGrantProblem,
  type DeployTokenMintRequest,
  type DeployTokenRevokeOutcome,
  type DeployTokenRevokeRequest,
} from '../../src/dos/DeployTokenDO';
import { getDenialStub, getDeployTokenStub } from '../../src/dos/stubs';
import { handleRequest } from '../../src/http';
import { InfisicalClient } from '../../src/infisical/client';
import { signManagerAssertion } from '../../src/infisical/sign-manager-assertion';
import { loadPolicies, type PolicyIndex } from '../../src/policy/load';
import { policyIndex } from '../../src/policy';
import type { CloudflareDeployGrant } from '../../src/policy/schema';
import type { MintAuthority } from '../../src/tokens/mint';
import { stubOfflineNetwork } from './manager';
import { failManagerSigning } from './manager-signer-faults';
import { resetDenialObject, resetDeployTokenObject } from './reset';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env, fixtureIdentityDigest } from './test-env';

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const DEPLOY_WORKFLOW = 'acme/bouncer/.github/workflows/deploy.yml@refs/heads/main';
const OTHER_WORKFLOW = 'acme/other/.github/workflows/deploy.yml@refs/heads/main';
const PLAIN_WORKFLOW = 'acme/bouncer/.github/workflows/lint.yml@refs/heads/main';
/** A workflow whose parallel jobs each get a token: its policy sets maxPerRun. */
const RUNS_WORKFLOW = 'acme/runs/.github/workflows/deploy.yml@refs/heads/main';
/** A deploy workflow whose policy maps its Workers to script tags, so a mint can name one. */
const SCRIPTED_WORKFLOW = 'acme/scripted/.github/workflows/deploy.yml@refs/heads/main';
const PAIRED_WORKFLOW = 'acme/paired/.github/workflows/deploy.yml@refs/heads/main';
const PRODUCTION_FIXTURE_ENV = {
  ...env,
  STS_ENVIRONMENT: 'production',
  STS_DO_CAPABILITY_KEY: 'test-deploy-token-capability-key-0123456789',
} as const;

async function mintWithProductionPolicy(
  state: DurableObjectState,
  request: DeployTokenMintRequest
) {
  const capability = await mintDoCapability(
    PRODUCTION_FIXTURE_ENV,
    'DeployTokenDO',
    'mint',
    'production'
  );
  return new DeployTokenDO(state, PRODUCTION_FIXTURE_ENV).mint(request, capability);
}

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const D1_GROUP = 'a'.repeat(32);
const SCRIPTS_GROUP = '9'.repeat(32);
const CONTAINERS_GROUP = 'b'.repeat(32);
const ROUTES_GROUP = 'c'.repeat(32);
const PER_WORKER_GROUP = 'e'.repeat(32);
const PER_WORKER_NAME = 'Individual Workers Editor';
/** Queues Write's pinned id (constants.ts); the pure per-script narrowing test grants it. */
const QUEUES_GROUP = '366f57075ffc42689627bcf8242a1b6d';
const SCRIPT_TAG = '3'.repeat(32);
/** A tag no synthetic grant maps, reserved in TEST_PINS for a dedicated owner workload. */
const RESERVED_SCRIPT_TAG = '8'.repeat(32);
const OTHER_SCRIPT_TAG = '4'.repeat(32);
const PAIRED_TAG = '5'.repeat(32);
const OTHER_PAIRED_TAG = '6'.repeat(32);
const ZONE_ID = 'd'.repeat(32);
/** Nine further zones of the development environment, for the zone bound of the window check. */
const MORE_ZONES = Array.from({ length: 9 }, (_, index) =>
  (index + 1).toString(16).padStart(32, '0')
);
const MINTING_CREDENTIAL = '[REDACTED by s1-secret-redact]';
/** The forbidden permission group these tests pin, as setup step 3 pins the real ones. */
const PINNED_GROUP = '7'.repeat(32);

/** The pins setup step 3 fills in, for these tests. */
const TEST_PINS: CloudflareDeployPins = {
  forbiddenGroupIds: [PINNED_GROUP],
  allowedGroups: [
    { id: D1_GROUP, name: 'D1 Write', scope: 'account' },
    { id: SCRIPTS_GROUP, name: 'Workers Scripts Write', scope: 'account' },
    { id: CONTAINERS_GROUP, name: 'Containers Write', scope: 'account' },
    { id: ROUTES_GROUP, name: 'Workers Routes Write', scope: 'zone' },
  ],
  allowedZones: { development: [ZONE_ID, ...MORE_ZONES], production: [ZONE_ID] },
  // A zone-bearing grant requires the reserved-zone bindings to load; ZONE_ID is not reserved.
  namedZones: { 'kilo-sts.dev': 'f'.repeat(32), 'pinchbench.com': '9'.repeat(32) },
  scriptsWriteGroupId: SCRIPTS_GROUP,
  perWorkerScriptsGroup: { id: PER_WORKER_GROUP, name: PER_WORKER_NAME },
  reservedScriptTags: {
    [RESERVED_SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
  },
};

const GROUP_NAMES: Record<string, string> = {
  [D1_GROUP]: 'D1 Write',
  [SCRIPTS_GROUP]: 'Workers Scripts Write',
  [CONTAINERS_GROUP]: 'Containers Write',
  [ROUTES_GROUP]: 'Workers Routes Write',
  [PER_WORKER_GROUP]: PER_WORKER_NAME,
};

function deployPolicy(workload: string, repository: string, workflow: string, ids: string[]) {
  return `
workload: ${workload}
environments: [development]
identity:
  kind: github-oidc
  repository: ${repository}
  repositoryId: '${ids[0]}'
  repositoryOwnerId: '${ids[1]}'
  environment: production
  jobWorkflowRefs: [${workflow}]
  events: [push]
secrets: []
dynamic:
  - grant: cloudflare-deploy
    permissionSet: bouncer-deploy
    permissionGroups:
      - { id: '${D1_GROUP}', name: D1 Write, scope: account }
      - { id: '${CONTAINERS_GROUP}', name: Containers Write, scope: account }
      - { id: '${ROUTES_GROUP}', name: Workers Routes Write, scope: zone }
    zones: ['${ZONE_ID}']
    intendedScripts: [bouncer, bouncer-watch]
    intendedRoutes: ['bouncer.example.invalid/*', 'watch.example.invalid/*']
    intendedRoutesByScript:
      bouncer: ['bouncer.example.invalid/*']
      bouncer-watch: ['watch.example.invalid/*']
    maxActive: 2
    maxPerHour: 4
`;
}

const authority: MintAuthority = {
  scopes: {},
  policies: loadPolicies(
    {
      'ci-deploy-bouncer.yaml': deployPolicy('ci-deploy-bouncer', 'acme/bouncer', DEPLOY_WORKFLOW, [
        '321',
        '654',
      ]),
      'ci-deploy-other.yaml': deployPolicy('ci-deploy-other', 'acme/other', OTHER_WORKFLOW, [
        '322',
        '654',
      ]),
      // maxPerRun: up to 3 tokens per run attempt, 1 run attempt holding tokens, 2 per hour.
      'ci-deploy-runs.yaml': deployPolicy('ci-deploy-runs', 'acme/runs', RUNS_WORKFLOW, [
        '323',
        '654',
      ])
        .replace('maxActive: 2', 'maxActive: 1')
        .replace('maxPerHour: 4', 'maxPerHour: 2\n    maxPerRun: 3'),
      // Maps both of its Workers to a script tag, so a mint may name one. Its groups are declared
      // zone-first to prove the legacy audit keeps the YAML order rather than regrouping.
      'ci-deploy-scripted.yaml': deployPolicy(
        'ci-deploy-scripted',
        'acme/scripted',
        SCRIPTED_WORKFLOW,
        ['324', '654']
      )
        .replace(
          `      - { id: '${D1_GROUP}', name: D1 Write, scope: account }
      - { id: '${CONTAINERS_GROUP}', name: Containers Write, scope: account }
      - { id: '${ROUTES_GROUP}', name: Workers Routes Write, scope: zone }`,
          `      - { id: '${ROUTES_GROUP}', name: Workers Routes Write, scope: zone }
      - { id: '${SCRIPTS_GROUP}', name: Workers Scripts Write, scope: account }
      - { id: '${CONTAINERS_GROUP}', name: Containers Write, scope: account }`
        )
        .replace(
          '    intendedScripts: [bouncer, bouncer-watch]',
          `    intendedScripts: [bouncer, bouncer-watch]
    scriptTags:
      bouncer: '${SCRIPT_TAG}'
      bouncer-watch: '${OTHER_SCRIPT_TAG}'`
        ),
      'ci-deploy-paired.yaml': deployPolicy('ci-deploy-paired', 'acme/paired', PAIRED_WORKFLOW, [
        '325',
        '654',
      ])
        .replace(`      - { id: '${D1_GROUP}', name: D1 Write, scope: account }\n`, '')
        .replace(
          '    intendedScripts: [bouncer, bouncer-watch]',
          `    intendedScripts: [bouncer, bouncer-watch]
    scriptTags:
      bouncer: '${PAIRED_TAG}'
      bouncer-watch: '${OTHER_PAIRED_TAG}'
    allowAllScripts: true`
        ),
      'ci-bouncer-lint.yaml': `
workload: ci-bouncer-lint
environments: [development]
identity:
  kind: github-oidc
  repository: acme/bouncer
  repositoryId: '321'
  repositoryOwnerId: '654'
  environment: production
  jobWorkflowRefs: [${PLAIN_WORKFLOW}]
  events: [push]
secrets: []
`,
    },
    { cloudflareDeployPins: TEST_PINS }
  ),
};

/** The caller STS passes the object for a run of the bouncer deploy job, for direct calls. */
const CALLER = {
  workload: 'ci-deploy-bouncer',
  identity: 'github',
  channel: 'http',
  run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
} as const;

function bouncerGrant(): CloudflareDeployGrant {
  const grant = authority.policies.get('development', 'ci-deploy-bouncer')?.dynamic[0];
  if (grant === undefined || grant.grant !== 'cloudflare-deploy') throw new Error('no grant');
  return grant;
}

/** A shipped production deploy grant, for the policies the Worker bundles itself. */
function shippedGrant(workload: string): CloudflareDeployGrant {
  const grant = policyIndex.get('production', workload)?.dynamic[0];
  if (grant === undefined || grant.grant !== 'cloudflare-deploy') {
    throw new Error(`no ${workload} grant`);
  }
  return grant;
}

type Recorded = { method: string; path: string; authorization: string | null; body: unknown };

/** One policy of a created token as the fake returns it; tests may change it before it goes out. */
type FakePolicy = {
  id: string;
  effect: string;
  permission_groups: { id: string; name?: string }[];
  resources: Record<string, string | Record<string, string>>;
};

/** A listed script; Cloudflare may leave out a field, which the check counts as dropped. */
type FakeScript = { id?: string; modified_on?: string };

type FakeRoute = { id: string; pattern: string; script?: string };

type FakeCloudflare = {
  calls: Recorded[];
  creates: () => Recorded[];
  deletes: () => Recorded[];
  scriptLists: () => Recorded[];
  routeLists: () => Recorded[];
  /** Tokens that exist at the fake, by id. */
  tokens: Map<string, { name: string; expiresOn: string }>;
  /** The account's Worker scripts, as `GET .../workers/scripts` lists them. */
  scripts: FakeScript[];
  /** Each zone's Workers routes, as `GET /zones/<zone>/workers/routes` lists them (none: empty). */
  routes: Map<string, FakeRoute[]>;
  /** The account's Workers Custom Domains, as `GET .../workers/domains` lists them. */
  domains: { id: string; hostname: string; service: string }[];
  setCreateStatus: (status: number) => void;
  /** Queues custom responses for the next `POST /tokens` calls before falling back to `createStatus`. */
  queueCreateResponse: (...responses: (() => Response)[]) => void;
  setDeleteStatus: (status: number) => void;
  /** Answers a delete of these token ids with this status (no `Retry-After`), before any other. */
  deleteStatusFor: Map<string, number>;
  /** Deletes wait until the returned function is called. */
  holdDeletes: () => () => void;
  setListStatus: (status: number) => void;
  setScriptsStatus: (status: number) => void;
  /** Answers every route list with this status. */
  setRoutesStatus: (status: number) => void;
  /** Answers the Custom Domains list with this status. */
  setDomainsStatus: (status: number) => void;
  /** Adds this permission group (named) to every token the fake makes. */
  addGroup: (group: { id: string; name: string } | null) => void;
  /** Changes the policies of every token the fake makes, as Cloudflare would return them. */
  editPolicies: (edit: ((policies: FakePolicy[]) => void) | null) => void;
  setExpirySkewMs: (ms: number) => void;
  /** The next answers to a create leave out `expires_on`. */
  setOmitExpiry: (on: boolean) => void;
  manager: { reads: URL[]; loginBodies: unknown[]; removeCredential: () => void };
};

/**
 * Stands in for Cloudflare's account token API, Infisical's login and `/ci/minting` read, and the
 * GitHub issuer. Records every Cloudflare request with its authorization header. All values are
 * synthetic.
 */
function installFakes(github: TestProvider): FakeCloudflare {
  const calls: Recorded[] = [];
  const tokens = new Map<string, { name: string; expiresOn: string }>();
  const scripts: FakeScript[] = [];
  const routes = new Map<string, FakeRoute[]>();
  const domains: FakeCloudflare['domains'] = [];
  const reads: URL[] = [];
  const loginBodies: unknown[] = [];
  let createStatus = 200;
  const queuedCreateResponses: (() => Response)[] = [];
  let deleteStatus = 200;
  let listStatus = 200;
  let scriptsStatus = 200;
  let routesStatus = 200;
  let domainsStatus = 200;
  let extraGroup: { id: string; name: string } | null = null;
  let editPolicies: ((policies: FakePolicy[]) => void) | null = null;
  let expirySkewMs = 0;
  let omitExpiry = false;
  let credentialPresent = true;
  const deleteStatusFor = new Map<string, number>();
  let deleteGate: Promise<void> | null = null;
  let serial = 0;
  const issuer = providerFetch([github]).fetch;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    if (url.origin === 'https://manager.sts-test.invalid') {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        const raw = init?.body;
        loginBodies.push(typeof raw === 'string' ? JSON.parse(raw) : null);
        return Response.json({ accessToken: 'manager-access-token', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        reads.push(url);
        const folder = url.searchParams.get('secretPath');
        const secrets =
          folder === MINTING_FOLDER && credentialPresent
            ? [
                {
                  id: 'minting-id',
                  secretKey: CLOUDFLARE_MINTING_TOKEN_SECRET,
                  secretValue: MINTING_CREDENTIAL,
                  version: 3,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
              ]
            : [];
        return Response.json({ secrets, imports: [] });
      }
      return new Response('not found', { status: 404 });
    }
    if (url.origin !== 'https://api.cloudflare.com') return await issuer(input, init);
    const method = init?.method ?? 'GET';
    const raw = init?.body;
    const body: unknown = typeof raw === 'string' ? JSON.parse(raw) : null;
    const authorization = new Headers(init?.headers).get('authorization');
    const path = url.pathname.replace('/client/v4', '');
    calls.push({ method, path: `${path}${url.search}`, authorization, body });
    if (authorization !== `Bearer ${MINTING_CREDENTIAL}`) {
      return Response.json({ success: false }, { status: 403 });
    }
    const tokensPath = `/accounts/${ACCOUNT_ID}/tokens`;
    if (method === 'POST' && path === tokensPath) {
      const queued = queuedCreateResponses.shift();
      if (queued !== undefined) return queued();
      if (createStatus !== 200) {
        const headers: Record<string, string> = createStatus === 429 ? { 'retry-after': '90' } : {};
        return new Response('refused', { status: createStatus, headers });
      }
      serial += 1;
      const request = body as {
        name: string;
        expires_on: string;
        policies: {
          effect: string;
          permission_groups: { id: string }[];
          resources: FakePolicy['resources'];
        }[];
      };
      const id = serial.toString(16).padStart(32, 'e');
      const expiresOn = new Date(Date.parse(request.expires_on) + expirySkewMs)
        .toISOString()
        .replace('.000Z', 'Z');
      tokens.set(id, { name: request.name, expiresOn });
      const policies: FakePolicy[] = request.policies.map(policy => ({
        id: 'f'.repeat(32),
        effect: policy.effect,
        permission_groups: policy.permission_groups.map(group => ({
          id: group.id,
          name: GROUP_NAMES[group.id],
        })),
        resources: { ...policy.resources },
      }));
      if (extraGroup !== null) policies[0].permission_groups.push(extraGroup);
      editPolicies?.(policies);
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: {
          id,
          name: request.name,
          status: 'active',
          ...(omitExpiry ? {} : { expires_on: expiresOn }),
          policies,
          value: `cfat_synthetic-deploy-token-${serial}`,
        },
      });
    }
    if (method === 'DELETE' && path.startsWith(`${tokensPath}/`)) {
      if (deleteGate !== null) await deleteGate;
      const id = path.split('/').pop() ?? '';
      const ownStatus = deleteStatusFor.get(id);
      if (ownStatus !== undefined) return new Response('refused', { status: ownStatus });
      if (deleteStatus !== 200) {
        const headers: Record<string, string> =
          deleteStatus === 429 ? { 'retry-after': '120' } : {};
        return new Response('refused', { status: deleteStatus, headers });
      }
      if (!tokens.delete(id)) return Response.json({ success: false }, { status: 404 });
      return Response.json({ success: true, result: { id } });
    }
    if (method === 'GET' && path === tokensPath) {
      if (listStatus !== 200) return new Response('refused', { status: listStatus });
      const page = Number(url.searchParams.get('page'));
      const perPage = Number(url.searchParams.get('per_page'));
      // As Cloudflare: expired tokens only with include_expired=true.
      const withExpired = url.searchParams.get('include_expired') === 'true';
      const all = [...tokens]
        .filter(
          ([, token]) =>
            withExpired || token.expiresOn === '' || Date.parse(token.expiresOn) > Date.now()
        )
        .map(([id, token]) => ({
          id,
          name: token.name,
          status:
            token.expiresOn === '' || Date.parse(token.expiresOn) > Date.now()
              ? 'active'
              : 'expired',
          expires_on: token.expiresOn === '' ? null : token.expiresOn,
        }));
      return Response.json({
        success: true,
        result: all.slice((page - 1) * perPage, page * perPage),
        result_info: { page, per_page: perPage, count: all.length, total_count: all.length },
      });
    }
    if (method === 'GET' && path === `/accounts/${ACCOUNT_ID}/workers/scripts`) {
      if (scriptsStatus !== 200) return new Response('refused', { status: scriptsStatus });
      return Response.json({ success: true, errors: [], messages: [], result: scripts });
    }
    if (method === 'GET' && path === `/accounts/${ACCOUNT_ID}/workers/domains`) {
      if (domainsStatus !== 200) return new Response('refused', { status: domainsStatus });
      return Response.json({ success: true, errors: [], messages: [], result: domains });
    }
    const routesPath = /^\/zones\/([0-9a-f]{32})\/workers\/routes$/.exec(path);
    if (method === 'GET' && routesPath !== null) {
      if (routesStatus !== 200) return new Response('refused', { status: routesStatus });
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: routes.get(routesPath[1]) ?? [],
      });
    }
    return new Response('not found', { status: 404 });
  };
  vi.stubGlobal('fetch', fetchImpl);
  return {
    calls,
    creates: () => calls.filter(call => call.method === 'POST'),
    deletes: () => calls.filter(call => call.method === 'DELETE'),
    scriptLists: () => calls.filter(call => call.path.endsWith('/workers/scripts')),
    routeLists: () => calls.filter(call => call.path.endsWith('/workers/routes')),
    tokens,
    scripts,
    routes,
    domains,
    setCreateStatus: status => {
      createStatus = status;
    },
    queueCreateResponse: (...responses) => {
      queuedCreateResponses.push(...responses);
    },
    setDeleteStatus: status => {
      deleteStatus = status;
    },
    deleteStatusFor,
    holdDeletes: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      deleteGate = promise;
      return () => {
        deleteGate = null;
        resolve();
      };
    },
    setListStatus: status => {
      listStatus = status;
    },
    setScriptsStatus: status => {
      scriptsStatus = status;
    },
    setRoutesStatus: status => {
      routesStatus = status;
    },
    setDomainsStatus: status => {
      domainsStatus = status;
    },
    addGroup: group => {
      extraGroup = group;
    },
    editPolicies: edit => {
      editPolicies = edit;
    },
    setExpirySkewMs: ms => {
      expirySkewMs = ms;
    },
    setOmitExpiry: on => {
      omitExpiry = on;
    },
    manager: {
      reads,
      loginBodies,
      removeCredential: () => {
        credentialPresent = false;
      },
    },
  };
}

let pending: Promise<unknown>[] = [];
let github: TestProvider;

const JOB_CLAIMS = {
  sub: 'repo:acme@654/bouncer@321:environment:production',
  repository: 'acme/bouncer',
  repository_id: '321',
  repository_owner_id: '654',
  environment: 'production',
  ref: 'refs/heads/main',
  event_name: 'push',
  job_workflow_ref: DEPLOY_WORKFLOW,
  run_id: '9001',
  run_attempt: '1',
};

const OTHER_CLAIMS = {
  ...JOB_CLAIMS,
  sub: 'repo:acme@654/other@322:environment:production',
  repository: 'acme/other',
  repository_id: '322',
  job_workflow_ref: OTHER_WORKFLOW,
  run_id: '7001',
};

/** A job of the maxPerRun workflow, in run `runId` attempt `runAttempt`. */
function runsClaims(runId: string, runAttempt = '1'): Record<string, string> {
  return {
    ...JOB_CLAIMS,
    sub: 'repo:acme@654/runs@323:environment:production',
    repository: 'acme/runs',
    repository_id: '323',
    job_workflow_ref: RUNS_WORKFLOW,
    run_id: runId,
    run_attempt: runAttempt,
  };
}

/** A job of the scripted deploy workflow, whose policy maps its Workers to script tags. */
function scriptedClaims(runId = '8001'): Record<string, string> {
  return {
    ...JOB_CLAIMS,
    sub: 'repo:acme@654/scripted@324:environment:production',
    repository: 'acme/scripted',
    repository_id: '324',
    job_workflow_ref: SCRIPTED_WORKFLOW,
    run_id: runId,
    run_attempt: '1',
  };
}

function pairedClaims(): Record<string, string> {
  return {
    ...scriptedClaims(),
    sub: 'repo:acme@654/paired@325:environment:production',
    repository: 'acme/paired',
    repository_id: '325',
    job_workflow_ref: PAIRED_WORKFLOW,
  };
}

async function post(path: string, body: string, token?: string, bindings = env): Promise<Response> {
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => undefined,
    props: {},
  };
  return await handleRequest(
    new Request(`${config.issuer}${path}`, {
      method: 'POST',
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      body,
    }),
    bindings,
    ctx as unknown as ExecutionContext,
    authority
  );
}

async function mint(
  claims: Record<string, string> = JOB_CLAIMS,
  body = ''
): Promise<{ status: number; result: CloudflareDeployTokenResult; response: Response }> {
  const response = await post(
    '/v1/ci/cloudflare-deploy-token',
    body,
    await signToken(github, claims)
  );
  const result = CloudflareDeployTokenResultSchema.parse(await response.clone().json());
  return { status: response.status, result, response };
}

function issued(
  result: CloudflareDeployTokenResult
): Extract<CloudflareDeployTokenResult, { status: 'ok' }> {
  if (result.status !== 'ok') throw new Error(`expected a token, got ${JSON.stringify(result)}`);
  return result;
}

async function revoke(
  tokenId: string,
  claims: Record<string, string> = JOB_CLAIMS
): Promise<{ status: number; body: unknown }> {
  const response = await post(
    '/v1/ci/cloudflare-deploy-token/revoke',
    JSON.stringify({ tokenId }),
    await signToken(github, claims)
  );
  const body: unknown = await response.json();
  CloudflareDeployTokenRevokeResultSchema.parse(body);
  return { status: response.status, body };
}

type Event = {
  type: string;
  data: { outcome: string; outcomeDetail?: string; attributes: Record<string, unknown> };
};

async function tokenEvents(): Promise<Event[]> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event) as Event)
  );
}

/** Every value in every table of the deploy-token object, as one string. */
async function storedText(): Promise<string> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
      )
      .toArray()
      .map(row => row.name);
    return JSON.stringify(
      tables.map(table => state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray())
    );
  });
}

async function flushedDenials(): Promise<Event[]> {
  await Promise.all(pending);
  const stub = getDenialStub(env, config);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`UPDATE denial_window SET minute = '2020-01-01T00:00'`);
  });
  await runDurableObjectAlarm(stub);
  return await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event) as Event)
  );
}

/** Runs SQL in the deploy-token object (test code only), such as moving a token past its expiry. */
async function sqlInObject(statement: string): Promise<void> {
  await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
    state.storage.sql.exec(statement);
  });
}

/**
 * Runs the deploy-token object's alarm now. It is set an hour ahead first, so the runtime does not
 * fire it on its own while the test runs it.
 */
async function alarmNow(): Promise<void> {
  const stub = getDeployTokenStub(env, config);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.setAlarm(Date.now() + 3600_000);
  });
  await runDurableObjectAlarm(stub);
}

/** When the deploy-token object's alarm is set to run next. */
async function currentAlarm(): Promise<number | null> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.getAlarm()
  );
}

/** Moves this isolate's clock, which the deploy-token object reads too, `ms` ahead. */
function advanceClock(ms: number): void {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
}

/** The deploy-token object's window-check state of one token's row. */
async function windowCheckOf(
  tokenId: string
): Promise<{ window_check: string | null; window_check_attempts: number } | undefined> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ window_check: string | null; window_check_attempts: number }>(
        `SELECT window_check, window_check_attempts FROM deploy_token WHERE token_id = '${tokenId}'`
      )
      .toArray()
      .at(0)
  );
}

/** The route-evidence paging cursor held in KV, or undefined when none is held. */
async function routeEvidenceCursor(): Promise<
  { signature: string; offset: number; resets: number } | undefined
> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.kv.get<{ signature: string; offset: number; resets: number }>(
      'window_check_route_evidence_cursor'
    )
  );
}

/** A minted row's effective window intent, as the alarm reads it. */
async function intendedScriptsOf(tokenId: string): Promise<string[]> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ intended_scripts: string }>(
        `SELECT intended_scripts FROM deploy_token WHERE token_id = '${tokenId}'`
      )
      .toArray()
      .at(0);
    if (row === undefined) throw new Error('no deploy token row');
    return JSON.parse(row.intended_scripts) as string[];
  });
}

/** The deploy-token object's stored credential hold, or undefined when none runs. */
async function credentialHold(): Promise<{ until: number; hold_ms: number } | undefined> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ until: number; hold_ms: number }>(
        'SELECT until, hold_ms FROM deploy_token_credential_hold'
      )
      .toArray()
      .at(0)
  );
}

type SweepRetryRow = {
  token_id: string;
  retry_at: number;
  attempts: number;
  failure_audited: number;
};

/** The sweep's failed deletions the object tries again by id. */
async function sweepRetries(): Promise<SweepRetryRow[]> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<SweepRetryRow>(
        'SELECT token_id, retry_at, attempts, failure_audited FROM deploy_token_sweep_retry ORDER BY token_id'
      )
      .toArray()
  );
}

async function sweepState(): Promise<{ next_sweep_at: number; page: number | null }> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ next_sweep_at: number; page: number | null }>(
        'SELECT next_sweep_at, page FROM deploy_token_sweep'
      )
      .one()
  );
}

async function deployTokenEvents(type: string): Promise<Event[]> {
  return (await tokenEvents()).filter(event => event.type === `ai.kilo.sts.deploy_token.${type}`);
}

function cloudflareIso(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Everything the console received, as one string, for the no-credential-in-logs checks. */
function consoleText(spies: MockInstance[]): string {
  return JSON.stringify(spies.flatMap(spy => spy.mock.calls));
}

/** A policy index whose bouncer identity is narrowed (environment changed), grant unchanged. */
function identityNarrowedIndex(): PolicyIndex {
  return {
    ...authority.policies,
    get: (environment, workload) => {
      const policy = authority.policies.get(environment, workload);
      if (
        policy === null ||
        workload !== 'ci-deploy-bouncer' ||
        policy.identity.kind !== 'github-oidc'
      ) {
        return policy;
      }
      return { ...policy, identity: { ...policy.identity, environment: 'staging' } };
    },
  };
}

/** A policy index whose bouncer grant is `grant`, for direct-object tests of one tweaked grant. */
function grantIndex(grant: CloudflareDeployGrant): PolicyIndex {
  return {
    ...authority.policies,
    get: (environment, workload) => {
      const policy = authority.policies.get(environment, workload);
      return policy !== null && workload === 'ci-deploy-bouncer'
        ? { ...policy, dynamic: [grant] }
        : policy;
    },
  };
}

beforeAll(async () => {
  github = await createProvider(GITHUB_ISSUER, config.issuer);
  DeployTokenDO.cloudflareDeployPins = TEST_PINS;
  DeployTokenDO.policyIndexOverride = authority.policies;
});

afterAll(() => {
  DeployTokenDO.cloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS;
  DeployTokenDO.policyIndexOverride = null;
});

beforeEach(async () => {
  pending = [];
  clearDenialBuffers();
  stubOfflineNetwork();
  await resetDeployTokenObject(getDeployTokenStub(env, config));
  await resetDenialObject(getDenialStub(env, config));
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('mint', () => {
  it('gives a deploy job a 1-hour token with its permission set and audits it without the value', async () => {
    const cloudflare = installFakes(github);
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const before = Date.now();
    const { status, result, response } = await mint();
    expect(status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const token = issued(result);
    expect(token).toMatchObject({
      token: 'cfat_synthetic-deploy-token-1',
      ttlSeconds: 3600,
      permissionSet: 'bouncer-deploy',
    });

    const [create] = cloudflare.creates();
    expect(cloudflare.creates()).toHaveLength(1);
    expect(create.path).toBe(`/accounts/${ACCOUNT_ID}/tokens`);
    expect(create.authorization).toBe(`Bearer ${MINTING_CREDENTIAL}`);
    const body = create.body as {
      name: string;
      not_before: string;
      expires_on: string;
      policies: unknown;
    };
    expect(body.name).toMatch(/^sts-development-ci-deploy-bouncer-9001-\d+$/);
    expect(body.policies).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: D1_GROUP }, { id: CONTAINERS_GROUP }],
        resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: ROUTES_GROUP }],
        resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
      },
    ]);
    const notBefore = Date.parse(body.not_before);
    const expiresOn = Date.parse(body.expires_on);
    expect(notBefore).toBeGreaterThanOrEqual(before - 1000);
    expect(notBefore).toBeLessThanOrEqual(Date.now());
    expect(expiresOn - notBefore).toBeGreaterThan(3600_000 - 1000);
    expect(expiresOn - notBefore).toBeLessThanOrEqual(3600_000);
    expect(Date.parse(token.expiresAt)).toBe(expiresOn);

    // The minting credential is read from /ci/minting itself, nothing below it.
    expect(cloudflare.manager.reads).toHaveLength(1);
    expect(cloudflare.manager.reads[0].searchParams.get('secretPath')).toBe(MINTING_FOLDER);
    expect(cloudflare.manager.reads[0].searchParams.get('recursive')).toBe('false');

    // That read logs in as the dedicated minting identity, not the refresher.
    expect(cloudflare.manager.loginBodies).toHaveLength(1);
    const login = cloudflare.manager.loginBodies[0];
    if (typeof login !== 'object' || login === null || !('jwt' in login)) {
      throw new Error('login body did not carry a JWT');
    }
    expect(login).toMatchObject({ identityId: 'test-minting-identity-id' });
    expect(decodeJwt(String(login.jwt))).toMatchObject({
      iss: `${config.issuer}/manager-auth`,
      aud: 'https://manager.sts-test.invalid/identities/test-minting-identity-id',
      sub: 'sts:development:minting',
    });

    const events = await tokenEvents();
    expect(events.map(event => event.type)).toEqual(['ai.kilo.sts.deploy_token.minted']);
    expect(events[0].data.attributes).toEqual({
      workload: 'ci-deploy-bouncer',
      environment: 'development',
      identity: 'github',
      channel: 'http',
      provider: 'cloudflare',
      permissionSet: 'bouncer-deploy',
      tokenId: token.tokenId,
      tokenName: body.name,
      ttlSeconds: 3600,
      expiresAt: token.expiresAt,
      permissionGroups: [D1_GROUP, CONTAINERS_GROUP, ROUTES_GROUP],
      zones: [ZONE_ID],
      intendedScripts: ['bouncer', 'bouncer-watch'],
      jobWorkflowRef: DEPLOY_WORKFLOW,
      runId: '9001',
      runAttempt: '1',
    });
    const stored = await storedText();
    expect(stored).not.toContain('cfat_synthetic');
    expect(stored).not.toContain(MINTING_CREDENTIAL);
    const logged = consoleText(spies);
    expect(logged).not.toContain('cfat_synthetic');
    expect(logged).not.toContain(MINTING_CREDENTIAL);
  });

  it('accepts an empty body or {}, and refuses any field', async () => {
    const cloudflare = installFakes(github);
    expect((await mint(JOB_CLAIMS, '{}')).status).toBe(200);
    expect((await mint(JOB_CLAIMS, '{"ttlSeconds":86400}')).result).toEqual({
      status: 'invalid_request',
    });
    expect(cloudflare.creates()).toHaveLength(1);
  });

  it('scopes a token to the one Worker the request names, replacing the account-wide script group', async () => {
    const cloudflare = installFakes(github);
    const { status, result } = await mint(scriptedClaims(), '{"script":"bouncer"}');
    expect(status).toBe(200);
    expect(issued(result).permissionSet).toBe('bouncer-deploy');
    const [create] = cloudflare.creates();
    const body = create.body as { policies: unknown };
    expect(body.policies).toEqual([
      {
        effect: 'allow',
        permission_groups: [{ id: CONTAINERS_GROUP }],
        resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: PER_WORKER_GROUP }],
        resources: {
          [`com.cloudflare.api.account.${ACCOUNT_ID}`]: {
            [`com.cloudflare.edge.worker.script.${SCRIPT_TAG}`]: '*',
          },
        },
      },
      {
        effect: 'allow',
        permission_groups: [{ id: ROUTES_GROUP }],
        resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
      },
    ]);
    // The account-wide group appears nowhere: neither as a group nor as a resource.
    expect(JSON.stringify(body.policies)).not.toContain(SCRIPTS_GROUP);
    const [minted] = await deployTokenEvents('minted');
    expect(minted.data.attributes).toMatchObject({
      script: 'bouncer',
      permissionGroups: [CONTAINERS_GROUP, PER_WORKER_GROUP, ROUTES_GROUP],
    });
  });

  it('scopes an omitted script to exactly the opted-in pair, and a named script to one Worker', async () => {
    const cloudflare = installFakes(github);
    const all = await mint(pairedClaims(), '{}');
    const one = await mint(pairedClaims(), '{"script":"bouncer-watch"}');
    expect([all.status, one.status]).toEqual([200, 200]);
    expect(cloudflare.creates().map(call => call.body)).toEqual([
      expect.objectContaining({
        policies: expectedPolicies({
          [`com.cloudflare.edge.worker.script.${PAIRED_TAG}`]: '*',
          [`com.cloudflare.edge.worker.script.${OTHER_PAIRED_TAG}`]: '*',
        }),
      }),
      expect.objectContaining({
        policies: expectedPolicies({
          [`com.cloudflare.edge.worker.script.${OTHER_PAIRED_TAG}`]: '*',
        }),
      }),
    ]);

    expect(await intendedScriptsOf(issued(all.result).tokenId)).toEqual([
      'bouncer',
      'bouncer-watch',
    ]);
    expect(await intendedScriptsOf(issued(one.result).tokenId)).toEqual(['bouncer-watch']);
    const minted = await deployTokenEvents('minted');
    expect(minted.map(event => event.data.attributes.permissionGroups)).toEqual([
      [CONTAINERS_GROUP, PER_WORKER_GROUP, ROUTES_GROUP],
      [CONTAINERS_GROUP, PER_WORKER_GROUP, ROUTES_GROUP],
    ]);

    function expectedPolicies(scripts: Record<string, string>) {
      return [
        {
          effect: 'allow',
          permission_groups: [{ id: CONTAINERS_GROUP }],
          resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' },
        },
        {
          effect: 'allow',
          permission_groups: [{ id: PER_WORKER_GROUP }],
          resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: scripts },
        },
        {
          effect: 'allow',
          permission_groups: [{ id: ROUTES_GROUP }],
          resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
        },
      ];
    }
  });

  it('sends the Bouncer opt-in to a stale mint object without changing the legacy RPC grant', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const oldMint = vi
      .spyOn(DeployTokenDO.prototype, 'mint')
      .mockImplementation(async ({ grant }) => {
        if (Object.hasOwn(grant, 'allowAllScripts')) {
          throw new Error('unknown field in strict RPC schema');
        }
        return {
          status: 'minted',
          token: 'fixture-token',
          tokenId: 'e'.repeat(32),
          expiresAt: Date.now() + 900_000,
          ttlSeconds: 900,
        };
      });
    const issue = (workload: string, jobWorkflowRef: string, request: { script?: string } = {}) =>
      serveDeployToken(
        env,
        { ...config, environment: 'production' },
        {
          caller: { workload, identity: 'github', run: { jobWorkflowRef, runId: '1' }, claims: {} },
          request,
          policies: policyIndex,
          waitUntil: promise => pending.push(promise),
        }
      );

    expect(
      await issue(
        'ci-deploy-bouncer',
        'Kilo-Org/bouncer/.github/workflows/deploy.yml@refs/heads/main'
      )
    ).toMatchObject({ status: 'unavailable' });
    expect(
      await issue(
        'ci-deploy-sts',
        'Kilo-Org/cloud/.github/workflows/deploy-sts.yml@refs/heads/main',
        { script: 'sts' }
      )
    ).toMatchObject({ status: 'ok' });
    expect(oldMint.mock.calls[0]?.[0].grant.allowAllScripts).toBe(true);
    expect(oldMint.mock.calls[1]?.[0].grant).not.toHaveProperty('allowAllScripts');
  });

  it('selects deploy-token script tags according to the grant scope, rejecting drift', () => {
    const scoped = { scriptTags: { bouncer: SCRIPT_TAG } };
    const optedIn = {
      scriptTags: { bouncer: SCRIPT_TAG, web: OTHER_SCRIPT_TAG },
      allowAllScripts: true as const,
    };
    expect(selectDeployTokenScriptTags({}, undefined)).toEqual({
      ok: true,
      selectedTags: undefined,
    });
    expect(selectDeployTokenScriptTags({}, 'bouncer')).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
    expect(selectDeployTokenScriptTags(scoped, 'bouncer')).toEqual({
      ok: true,
      selectedTags: [SCRIPT_TAG],
    });
    expect(selectDeployTokenScriptTags(scoped, 'toString')).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
    expect(selectDeployTokenScriptTags(scoped, undefined)).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
    expect(selectDeployTokenScriptTags(optedIn, undefined)).toEqual({
      ok: true,
      selectedTags: [SCRIPT_TAG, OTHER_SCRIPT_TAG],
    });
    expect(selectDeployTokenScriptTags({ scriptTags: { bouncer: '' } }, 'bouncer')).toEqual({
      ok: false,
      reason: 'script_not_allowed',
    });
  });

  it('refuses a named script on an unscoped grant without calling the deploy-token object', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mintSpy = vi.spyOn(DeployTokenDO.prototype, 'mint');
    const { status, result } = await mint(JOB_CLAIMS, '{"script":"bouncer"}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(mintSpy).not.toHaveBeenCalled();
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data.attributes);
    expect(denials.map(attributes => attributes.reason)).toEqual(['script_not_allowed']);
  });

  it('refuses an unscoped mint on a policy that maps scripts, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The grant maps both Workers to tags, so only a per-Worker mint is possible: an omitted
    // script must never fall back to the account-wide Workers Scripts Write set.
    const { status, result } = await mint(scriptedClaims(), '{}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data.attributes);
    expect(denials.map(attributes => attributes.reason)).toEqual(['script_not_allowed']);
  });

  it('mints the account-wide permission set when the policy maps no scripts', async () => {
    const cloudflare = installFakes(github);
    expect((await mint(JOB_CLAIMS, '{}')).status).toBe(200);
    const body = cloudflare.creates()[0].body as { policies: unknown };
    expect(JSON.stringify(body.policies)).toContain(D1_GROUP);
    expect(JSON.stringify(body.policies)).not.toContain(PER_WORKER_GROUP);
    const [minted] = await deployTokenEvents('minted');
    expect(minted.data.attributes.script).toBeUndefined();
  });

  it('refuses a Worker its grant does not map, with no Cloudflare call and a denial row', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Neither a mapped Worker of a grant without tags, nor a name outside the mapping.
    for (const [claims, script] of [
      [JOB_CLAIMS, 'bouncer'],
      [scriptedClaims(), 'not-a-worker'],
      [pairedClaims(), 'not-a-worker'],
    ] as const) {
      const { status, result } = await mint(claims, JSON.stringify({ script }));
      expect(status).toBe(403);
      expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
      await Promise.all(pending);
    }
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data.attributes);
    expect(denials.map(attributes => attributes.reason)).toEqual([
      'script_not_allowed',
      'script_not_allowed',
      'script_not_allowed',
    ]);
  });

  it('deletes a token Cloudflare widens from the named Worker to the whole account', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.editPolicies(policies => {
      policies[1].resources = { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' };
    });
    expect((await mint(scriptedClaims(), '{"script":"bouncer"}')).result).toMatchObject({
      status: 'unavailable',
    });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it('deletes a pair token Cloudflare widens to a third script', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.editPolicies(policies => {
      const account = `com.cloudflare.api.account.${ACCOUNT_ID}`;
      const resource = policies[1].resources[account];
      if (typeof resource !== 'object') throw new Error('expected two scoped resources');
      policies[1].resources[account] = {
        ...resource,
        [`com.cloudflare.edge.worker.script.${SCRIPT_TAG}`]: '*',
      };
    });
    expect((await mint(pairedClaims(), '{}')).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it('mints with omitted and matching policy identity digests but refuses a mismatch', async () => {
    const cloudflare = installFakes(github);
    const policy = authority.policies.get('development', 'ci-deploy-scripted');
    const grant = policy?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const stub = getDeployTokenStub(env, config);
    const request: DeployTokenMintRequest = {
      environment: 'development',
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    };
    expect(await stub.mint({ ...request, policyIdentityDigest: 'A'.repeat(43) })).toMatchObject({
      status: 'unavailable',
    });
    expect(cloudflare.calls).toEqual([]);
    expect(await stub.mint(request)).toMatchObject({ status: 'minted' });
    expect(
      await stub.mint({
        ...request,
        caller: { ...request.caller, run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '2' } },
        script: 'bouncer-watch',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          'ci-deploy-scripted'
        ),
      })
    ).toMatchObject({ status: 'minted' });
  });

  it('mints nothing when the caller holds a narrower grant than this object', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const narrowed: CloudflareDeployGrant = {
      ...bouncerGrant(),
      permissionGroups: bouncerGrant().permissionGroups.filter(group => group.id !== D1_GROUP),
    };
    const mintWith = (grant: CloudflareDeployGrant) =>
      getDeployTokenStub(env, config).mint({
        environment: 'development',
        caller: CALLER,
        grant,
        requestedAt: Date.now(),
      });
    expect(await mintWith(narrowed)).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
    // List order is not coverage: the same grant in another order still mints.
    const reordered = {
      ...bouncerGrant(),
      permissionGroups: [...bouncerGrant().permissionGroups].reverse(),
    };
    expect(await mintWith(reordered)).toMatchObject({ status: 'minted' });
  });

  it('the object itself refuses a scripted grant that names no script', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      requestedAt: Date.now(),
    });
    // Refused before any budget or Cloudflare hold; the strict object enforces the same rule
    // as the HTTP route, so a direct RPC cannot mint the account-wide set either.
    expect(result).toEqual({ status: 'refused', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('refuses a direct mint of a reserved script tag outside its owner, and mints for the owner', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const request = {
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    } as const;
    // The scripted grant maps SCRIPT_TAG to bouncer; reserving that tag for sts's dedicated
    // workload must refuse this mint before any manager or Cloudflare call, past the loader.
    DeployTokenDO.cloudflareDeployPins = {
      ...TEST_PINS,
      reservedScriptTags: {
        [SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
      },
    };
    try {
      expect(await getDeployTokenStub(env, config).mint(request)).toEqual({
        status: 'refused',
        reason: 'script_not_allowed',
      });
      expect(cloudflare.calls).toEqual([]);
      expect(cloudflare.manager.reads).toEqual([]);
      // The owner workload under a wrong script name is refused too: this workload owns the
      // tag only as `sts`, never as the `bouncer` this mint names.
      DeployTokenDO.cloudflareDeployPins = {
        ...TEST_PINS,
        reservedScriptTags: {
          [SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-scripted' },
        },
      };
      expect(await getDeployTokenStub(env, config).mint(request)).toEqual({
        status: 'refused',
        reason: 'script_not_allowed',
      });
      expect(cloudflare.calls).toEqual([]);
      expect(cloudflare.manager.reads).toEqual([]);
      // The same tag reserved for this workload under this script name mints cleanly.
      DeployTokenDO.cloudflareDeployPins = {
        ...TEST_PINS,
        reservedScriptTags: {
          [SCRIPT_TAG]: { script: 'bouncer', ownerWorkload: 'ci-deploy-scripted' },
        },
      };
      expect(await getDeployTokenStub(env, config).mint(request)).toMatchObject({
        status: 'minted',
      });
      expect(cloudflare.creates()).toHaveLength(1);
      // A reserved script name outside its owner is refused even when its tag is not reserved.
      DeployTokenDO.cloudflareDeployPins = {
        ...TEST_PINS,
        reservedScriptTags: {
          [OTHER_SCRIPT_TAG]: { script: 'bouncer', ownerWorkload: 'ci-deploy-sts' },
        },
      };
      expect(await getDeployTokenStub(env, config).mint(request)).toEqual({
        status: 'refused',
        reason: 'script_not_allowed',
      });
      expect(cloudflare.creates()).toHaveLength(1);
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
  });

  it('refuses a non-allowlisted account-wide Scripts Write mint with no scriptTags, and still mints for an allowlisted workload', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The loader refuses this grant (`Workers Scripts Write requires scriptTags`); the object
    // must fail closed on it too, past a stale or direct compiled grant, because with no tags
    // selected `deployTokenPolicies` mints that group on resource `*` — every reserved Worker.
    const accountWide: CloudflareDeployGrant = {
      ...bouncerGrant(),
      permissionGroups: [
        ...bouncerGrant().permissionGroups,
        { id: SCRIPTS_GROUP, name: 'Workers Scripts Write', scope: 'account' },
      ],
    };
    expect(accountWide.scriptTags).toBeUndefined();
    DeployTokenDO.policyIndexOverride = grantIndex(accountWide);
    try {
      expect(
        await getDeployTokenStub(env, config).mint({
          environment: 'development',
          caller: { ...CALLER },
          grant: accountWide,
          requestedAt: Date.now(),
        })
      ).toEqual({ status: 'refused', reason: 'script_not_allowed' });
      expect(cloudflare.calls).toEqual([]);
      expect(cloudflare.manager.reads).toEqual([]);
      // No workload is exempt: even formerly allowlisted workloads fail closed without scriptTags.
      const bouncer = authority.policies.get('development', 'ci-deploy-bouncer');
      if (bouncer === null) throw new Error('no bouncer policy');
      DeployTokenDO.policyIndexOverride = {
        ...authority.policies,
        get: (environment, workload) =>
          workload === 'ci-deploy-kilo-bench' && environment === 'development'
            ? { ...bouncer, workload: 'ci-deploy-kilo-bench', dynamic: [accountWide] }
            : authority.policies.get(environment, workload),
      };
      expect(
        await getDeployTokenStub(env, config).mint({
          environment: 'development',
          caller: { ...CALLER, workload: 'ci-deploy-kilo-bench' },
          grant: accountWide,
          requestedAt: Date.now(),
        })
      ).toEqual({ status: 'refused', reason: 'script_not_allowed' });
      expect(cloudflare.creates()).toHaveLength(0);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('refuses a workload with no compiled deploy grant, never falling back to the request grant', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      caller: {
        workload: 'ci-deploy-unknown',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
      },
      grant: bouncerGrant(),
      requestedAt: Date.now(),
    });
    expect(result).toEqual({ status: 'refused', reason: 'grant_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('ignores a stale grant for a bundled workload and refuses an unmapped Worker', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // An older HTTP isolate still carries a script tag from before the Worker left the policy.
    // The object's own compiled ci-deploy-cloud policy maps no tag for `bouncer`, so the stale
    // grant can never widen the mint back to a Worker the policy no longer names.
    const staleGrant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      intendedScripts: ['bouncer'],
      scriptTags: { bouncer: SCRIPT_TAG },
    };
    // This test reads the shipped production policies, not the synthetic development index.
    DeployTokenDO.policyIndexOverride = null;
    try {
      const result = await runInDurableObject(
        getDeployTokenStub(env, config),
        async (_instance, state) =>
          mintWithProductionPolicy(state, {
            environment: 'production',
            policyIdentityDigest: await fixtureIdentityDigest(
              policyIndex,
              'production',
              'ci-deploy-cloud'
            ),
            caller: {
              workload: 'ci-deploy-cloud',
              identity: 'github',
              channel: 'http',
              run: {
                jobWorkflowRef:
                  'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
                runId: '1',
              },
            },
            grant: staleGrant,
            script: 'bouncer',
            requestedAt: Date.now(),
          })
      );
      expect(result).toEqual({ status: 'refused', reason: 'script_not_allowed' });
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.calls).toEqual([]);
  });

  it('refuses a scoped mint for sts, uts or uts-feed outside their dedicated identities', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The shipped pins and policies stay for this test only: every other mint here runs with
    // TEST_PINS and the synthetic development index.
    DeployTokenDO.cloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS;
    DeployTokenDO.policyIndexOverride = null;
    try {
      const mint = (workload: string, script?: string) =>
        runInDurableObject(getDeployTokenStub(env, config), async (_instance, state) =>
          mintWithProductionPolicy(state, {
            environment: 'production',
            policyIdentityDigest: await fixtureIdentityDigest(policyIndex, 'production', workload),
            caller: {
              workload,
              identity: 'github',
              channel: 'http',
              run: {
                jobWorkflowRef:
                  'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
                runId: '1',
              },
            },
            grant: shippedGrant(workload),
            ...(script === undefined ? {} : { script }),
            requestedAt: Date.now(),
          })
        );
      for (const workload of [
        'ci-deploy-cloud',
        'ci-deploy-sts',
        'ci-deploy-uts',
        'ci-deploy-uts-feed',
      ]) {
        expect(await mint(workload), workload).toEqual({
          status: 'refused',
          reason: 'script_not_allowed',
        });
      }

      // The shared deploy identity maps none of the dedicated Workers, so naming one fails
      // closed instead of falling back to the account-wide Workers Scripts Write set.
      for (const script of ['sts', 'uts', 'uts-feed']) {
        expect(await mint('ci-deploy-cloud', script)).toEqual({
          status: 'refused',
          reason: 'script_not_allowed',
        });
      }
      // Each dedicated identity mints only for the one Worker its policy maps.
      for (const [workload, mine] of [
        ['ci-deploy-sts', 'sts'],
        ['ci-deploy-uts', 'uts'],
        ['ci-deploy-uts-feed', 'uts-feed'],
      ]) {
        for (const script of ['sts', 'uts', 'uts-feed'].filter(other => other !== mine)) {
          expect(await mint(workload, script), `${workload} ${script}`).toEqual({
            status: 'refused',
            reason: 'script_not_allowed',
          });
        }
      }
      expect(cloudflare.calls).toEqual([]);
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('refuses an inherited object key as a Worker name, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { status, result } = await mint(scriptedClaims(), '{"script":"constructor"}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('answers a permanent script refusal before a Cloudflare rate hold', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(429);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    const calls = cloudflare.calls.length;
    cloudflare.setCreateStatus(200);
    const { status, result } = await mint(JOB_CLAIMS, '{"script":"bouncer"}');
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'script_not_allowed' });
    expect(cloudflare.calls).toHaveLength(calls);
  });

  it('stores only the named Worker as a scoped window intent, and the full list unscoped', async () => {
    installFakes(github);
    const scoped = issued((await mint(scriptedClaims(), '{"script":"bouncer"}')).result);
    expect(await intendedScriptsOf(scoped.tokenId)).toEqual(['bouncer']);
    // The unscoped mint rides the policy without script tags; both of its Workers are covered.
    const unscoped = issued((await mint(JOB_CLAIMS, '{}')).result);
    expect(await intendedScriptsOf(unscoped.tokenId)).toEqual(['bouncer', 'bouncer-watch']);
  });

  it('keeps the YAML permission-group order in an unscoped mint audit row', async () => {
    installFakes(github);
    expect((await mint(JOB_CLAIMS, '{}')).status).toBe(200);
    const [minted] = await deployTokenEvents('minted');
    expect(minted.data.attributes.permissionGroups).toEqual([
      D1_GROUP,
      CONTAINERS_GROUP,
      ROUTES_GROUP,
    ]);
  });

  it('refuses another workflow, a pull_request job and another GitHub environment, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusals = [
      {
        ...JOB_CLAIMS,
        job_workflow_ref: 'acme/bouncer/.github/workflows/evil.yml@refs/heads/main',
      },
      { ...JOB_CLAIMS, event_name: 'pull_request' },
      {
        ...JOB_CLAIMS,
        environment: 'development',
        sub: 'repo:acme@654/bouncer@321:environment:development',
      },
      { ...JOB_CLAIMS, ref: 'refs/heads/feature' },
    ];
    for (const claims of refusals) {
      const { status, result } = await mint(claims);
      expect(status, JSON.stringify(claims)).toBe(401);
      expect(result).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
    expect(cloudflare.calls).toEqual([]);
    const denials = (await flushedDenials()).map(event => event.data);
    expect(denials.every(denial => denial.outcomeDetail === 'identity_rejected')).toBe(true);
    expect(denials.map(denial => denial.attributes.provider)).toContain('cloudflare');
  });

  it('denies a GitHub policy without the grant, and audits the reason', async () => {
    const cloudflare = installFakes(github);
    const { status, result } = await mint({
      ...JOB_CLAIMS,
      job_workflow_ref: PLAIN_WORKFLOW,
    });
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
    expect(cloudflare.calls).toEqual([]);
    const [denial] = await flushedDenials();
    expect(denial.type).toBe('ai.kilo.sts.deploy_token.denied');
    expect(denial.data.attributes).toMatchObject({
      reason: 'grant_not_allowed',
      workload: 'ci-bouncer-lint',
      channel: 'http',
    });
  });

  it('refuses a token beyond maxActive and beyond the hourly cap, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    const first = issued((await mint()).result);
    issued((await mint()).result);
    const third = await mint();
    expect(third.status).toBe(429);
    expect(third.result).toMatchObject({ status: 'limited', reason: 'too_many_active' });
    expect(Number(third.response.headers.get('retry-after'))).toBeGreaterThan(3000);
    expect(cloudflare.creates()).toHaveLength(2);

    // A revoked token frees its slot, but every creation counts against the hour (4 here).
    expect((await revoke(first.tokenId)).status).toBe(200);
    const third2 = issued((await mint()).result);
    expect((await revoke(third2.tokenId)).status).toBe(200);
    const fourth = issued((await mint()).result);
    expect((await revoke(fourth.tokenId)).status).toBe(200);
    const capped = await mint();
    expect(capped.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    expect(cloudflare.creates()).toHaveLength(4);
    const reasons = (await flushedDenials()).map(event => event.data.attributes.reason);
    expect(reasons).toEqual(expect.arrayContaining(['too_many_active', 'rate_limited']));
  });

  it('counts maxActive and maxPerHour in run attempts under maxPerRun, and caps each attempt', async () => {
    const cloudflare = installFakes(github);
    // Three parallel jobs of one run each get a token, though maxActive is 1.
    const tokens = [];
    for (let job = 0; job < 3; job += 1)
      tokens.push(issued((await mint(runsClaims('500'))).result));
    const fourth = await mint(runsClaims('500'));
    expect(fourth.status).toBe(429);
    expect(fourth.result).toMatchObject({ status: 'limited', reason: 'run_limit' });
    expect(Number(fourth.response.headers.get('retry-after'))).toBeGreaterThan(3000);

    // Another run waits while the first holds an unexpired token, and gets its own once all are
    // revoked.
    const other = await mint(runsClaims('501'));
    expect(other.result).toMatchObject({ status: 'limited', reason: 'too_many_active' });
    for (const token of tokens) {
      expect((await revoke(token.tokenId, runsClaims('500'))).status).toBe(200);
    }
    const second = issued((await mint(runsClaims('501'))).result);
    expect((await revoke(second.tokenId, runsClaims('501'))).status).toBe(200);

    // Two run attempts made tokens this hour: a third waits, a re-run attempt counts as a new one,
    // and a further job of a counted attempt still gets its token.
    const third = await mint(runsClaims('502'));
    expect(third.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    const rerun = await mint(runsClaims('500', '2'));
    expect(rerun.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    const sameRun = issued((await mint(runsClaims('501'))).result);
    expect((await revoke(sameRun.tokenId, runsClaims('501'))).status).toBe(200);
    expect(cloudflare.creates()).toHaveLength(5);

    // An hour later the first two attempts left the hour: the re-run attempt gets its token.
    advanceClock(3600_000 + 1000);
    issued((await mint(runsClaims('500', '2'))).result);
    const reasons = (await flushedDenials()).map(event => event.data.attributes.reason);
    expect(reasons).toEqual(
      expect.arrayContaining(['run_limit', 'too_many_active', 'rate_limited'])
    );
  });

  it('does not replay a lost manager assertion response in the original deploy mint', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { namespace, attempts, signedAssertions } = failManagerSigning(
      Object.assign(new Error('signer reply lost'), { retryable: true }),
      { failures: 1, timing: 'after-signing' }
    );
    const result = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        new DeployTokenDO(state, { ...env, STS_SIGNER_DO: namespace }).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: bouncerGrant(),
          requestedAt: Date.now(),
        })
    );

    // One application attempt: the runtime owns retrying, so the lost reply fails the mint closed.
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(attempts).toHaveLength(1);
    expect(signedAssertions).toHaveLength(1);
    expect(cloudflare.creates()).toHaveLength(0);
    expect(await tokenEvents()).toEqual([]);
  });

  it('gives back a run slot when the signer fails before create', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Two of this run attempt's three tokens are already made: one slot is left.
    issued((await mint(runsClaims('700'))).result);
    issued((await mint(runsClaims('700'))).result);
    expect(cloudflare.creates()).toHaveLength(2);
    const grant = authority.policies.get('development', 'ci-deploy-runs')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no run grant');
    const { namespace, attempts, signedAssertions } = failManagerSigning(
      Object.assign(new Error('signer failed'), { retryable: true, overloaded: true }),
      { failures: 1, timing: 'before-dispatch' }
    );
    // Use a cold client so the existing minting-credential and login caches cannot mask the fault.
    const failed = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        new DeployTokenDO(state, { ...env, STS_SIGNER_DO: namespace }).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            'ci-deploy-runs'
          ),
          caller: {
            ...CALLER,
            workload: 'ci-deploy-runs',
            run: { jobWorkflowRef: RUNS_WORKFLOW, runId: '700', runAttempt: '1' },
          },
          grant,
          requestedAt: Date.now(),
        })
    );
    // One application attempt, failed closed: an overloaded object is never retried.
    expect(failed).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(attempts).toHaveLength(1);
    expect(signedAssertions).toHaveLength(0);
    expect(cloudflare.creates()).toHaveLength(2);
    // The reservation was given back: the failed attempt left no row for the run.
    expect(
      await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ count: number }>(
              "SELECT count(*) AS count FROM deploy_token WHERE run_id = '700'"
            )
            .toArray()[0]?.count
      )
    ).toBe(2);
    // The next request can use the freed slot to mint the last token exactly once.
    expect((await mint(runsClaims('700'))).result).toMatchObject({ status: 'ok' });
    expect(cloudflare.creates()).toHaveLength(3);
    // The freed slot was not an extra allowance: the run now holds maxPerRun tokens.
    expect((await mint(runsClaims('700'))).result).toMatchObject({
      status: 'limited',
      reason: 'run_limit',
    });
    expect(cloudflare.creates()).toHaveLength(3);
  });

  it('uses a fresh active slot when a later job resumes after revoking its earlier token', async () => {
    installFakes(github);
    // An ordered path: the first job's token is revoked before the next job of the run starts.
    const first = issued((await mint(runsClaims('600'))).result);
    expect((await revoke(first.tokenId, runsClaims('600'))).status).toBe(200);
    issued((await mint(runsClaims('601'))).result);
    expect((await mint(runsClaims('600'))).result).toMatchObject({
      status: 'limited',
      reason: 'too_many_active',
    });
    // A run attempt that made no token this hour still waits.
    expect((await mint(runsClaims('602'))).result).toMatchObject({
      status: 'limited',
      reason: 'too_many_active',
    });
  });

  it('answers unavailable without the minting credential, and makes no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.manager.removeCredential();
    expect((await mint()).result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
  });

  it('mints nothing in an environment without CF_DEPLOY_ACCOUNT_ID', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        new DeployTokenDO(state, { ...env, CF_DEPLOY_ACCOUNT_ID: '' }).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            'ci-deploy-bouncer'
          ),
          caller: {
            workload: 'ci-deploy-bouncer',
            identity: 'github',
            channel: 'http',
            run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
          },
          grant: {
            grant: 'cloudflare-deploy',
            permissionSet: 'x',
            permissionGroups: [
              { id: SCRIPTS_GROUP, name: 'Workers Scripts Write', scope: 'account' },
            ],
            zones: [],
            intendedScripts: ['bouncer'],
            intendedRoutes: [],
            ttlSeconds: 3600,
            maxActive: 1,
            maxPerHour: 1,
          },
          requestedAt: Date.now(),
        })
    );
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
  });

  it.each<[string, CloudflareDeployPins]>([
    ['the forbidden-id pin is empty', { ...TEST_PINS, forbiddenGroupIds: [] }],
    ['the allowed-group pin is empty', { ...TEST_PINS, allowedGroups: [] }],
    ['the reserved-script-tag pin is empty', { ...TEST_PINS, reservedScriptTags: {} }],
  ])('refuses every mint while CF_DEPLOY_ACCOUNT_ID is set and %s', async (_name, pins) => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    DeployTokenDO.cloudflareDeployPins = pins;
    try {
      const { status, result, response } = await mint();
      expect(status).toBe(403);
      expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
      expect(response.headers.get('retry-after')).toBeNull();
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
    expect(cloudflare.calls).toEqual([]);
    expect(cloudflare.manager.reads).toEqual([]);
    const [denial] = await flushedDenials();
    expect(denial.data.attributes).toMatchObject({
      reason: 'not_configured',
      workload: 'ci-deploy-bouncer',
    });
  });

  it('makes no token for a request that reached the object after its budget', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const policy = authority.policies.get('development', 'ci-deploy-bouncer');
    const grant = policy?.dynamic[0];
    if (grant === undefined || grant.grant !== 'cloudflare-deploy') throw new Error('no grant');
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-bouncer'
      ),
      caller: {
        workload: 'ci-deploy-bouncer',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: DEPLOY_WORKFLOW, runId: '1' },
      },
      grant,
      requestedAt: Date.now() - DEPLOY_TOKEN_MINT_BUDGET_MS - 1000,
    });
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.calls).toEqual([]);
  });

  it('deletes a token Cloudflare made with a group it was not asked for, or one that administers tokens', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.addGroup({ id: '9'.repeat(32), name: 'Account API Tokens Write' });
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
    expect(events[0].data.attributes.result).toBe('deleted');
  });

  it('deletes a token whose expiry is not the one asked for', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setExpirySkewMs(24 * 60 * 60 * 1000);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect((await tokenEvents()).map(event => event.data.attributes.cause)).toEqual([
      'expiry_mismatch',
    ]);
  });

  it('deletes a token whose expiry is later than asked for, even inside the tolerance', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setExpirySkewMs(60_000);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => event.data.attributes.cause)).toEqual([
      'expiry_mismatch',
    ]);
  });

  it('deletes at once a token whose create answer names it but leaves out its expiry', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setOmitExpiry(true);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it('refuses a mint while the environment holds its share of the account tokens, with no Cloudflare call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Owed deletions of other workloads count: each token still holds a place at Cloudflare.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const now = Date.now();
      for (let index = 0; index < DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, delete_cause, delete_retry_at, intended_scripts, intended_routes, zones) VALUES ('${index.toString(16).padStart(32, '9')}', 'ci-deploy-other', '${JSON.stringify({ ...CALLER, workload: 'ci-deploy-other' })}', '1', 'bouncer-deploy', 'failed', ${now - 7200_000}, ${now - 3600_000}, 'expired', ${now + 3600_000}, '[]', '[]', '[]')`
        );
      }
    });
    const { status, result } = await mint();
    expect(status).toBe(429);
    expect(result).toEqual({
      status: 'limited',
      reason: 'account_limit',
      retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.creates()).toEqual([]);
    // One deletion confirmed: a place frees up.
    await sqlInObject(
      `UPDATE deploy_token SET state = 'deleted', delete_cause = NULL WHERE token_id = '${'0'.padStart(32, '9')}'`
    );
    issued((await mint()).result);
  });

  it('counts a failed creation against the account share only while its outcome is unknown, and a token the sweep could not delete', async () => {
    installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Creations Cloudflare refused, or that never reached it, made no token.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const now = Date.now();
      for (let index = 0; index < DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO deploy_token (workload, caller, run_id, permission_set, state, created_at, expires_at, ended_at, intended_scripts, intended_routes, zones) VALUES ('ci-deploy-other', '${JSON.stringify({ ...CALLER, workload: 'ci-deploy-other' })}', '1', 'bouncer-deploy', 'failed', ${now - 60_000}, ${now - 30_000}, ${now - 30_000}, '[]', '[]', '[]')`
        );
      }
    });
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    // All but one lost their answer, so a token may exist for each; with one the sweep could not
    // delete, the environment holds its share.
    await sqlInObject(
      'UPDATE deploy_token SET outcome_unknown = 1 WHERE token_id IS NULL AND slot > (SELECT min(slot) FROM deploy_token)'
    );
    await sqlInObject(
      `INSERT INTO deploy_token_sweep_retry (token_id, token_name, expires_at, retry_at) VALUES ('${'1'.repeat(32)}', 'sts-development-ci-deploy-bouncer-1-9', 0, ${Date.now() + 3600_000})`
    );
    expect((await mint()).result).toMatchObject({ status: 'limited', reason: 'account_limit' });
    await sqlInObject('DELETE FROM deploy_token_sweep_retry');
    issued((await mint()).result);
  });

  it.each<[string, (policies: FakePolicy[]) => void]>([
    [
      'leaves out a group name',
      policies => {
        delete policies[0].permission_groups[0].name;
      },
    ],
    [
      'names a group otherwise than the policy declares its id',
      policies => {
        policies[0].permission_groups[0].name = 'Workers KV Storage Write';
      },
    ],
    [
      // A policy listing the id of a token-administering group under a harmless name.
      'names a declared id as a token-administering group',
      policies => {
        policies[0].permission_groups[0].name = 'Account API Tokens Write';
      },
    ],
    [
      'returns another account',
      policies => {
        policies[0].resources = { [`com.cloudflare.api.account.${'9'.repeat(32)}`]: '*' };
      },
    ],
    [
      'returns another zone',
      policies => {
        policies[1].resources = { [`com.cloudflare.api.account.zone.${'8'.repeat(32)}`]: '*' };
      },
    ],
    [
      'returns a deny policy',
      policies => {
        policies[0].effect = 'deny';
      },
    ],
    [
      'moves a group onto the zone policy',
      policies => {
        const [moved] = policies[0].permission_groups.splice(1, 1);
        policies[1].permission_groups.push(moved);
      },
    ],
  ])('deletes a token whose returned grant %s', async (_name, edit) => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.editPolicies(edit);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(0);
    expect((await tokenEvents()).map(event => [event.type, event.data.attributes.cause])).toEqual([
      ['ai.kilo.sts.deploy_token.revoked', 'grant_mismatch'],
    ]);
  });

  it.each<[string, CloudflareDeployPins]>([
    ['a pinned forbidden group', { ...TEST_PINS, forbiddenGroupIds: [CONTAINERS_GROUP] }],
    [
      'a permission group outside the allowed ones',
      { ...TEST_PINS, allowedGroups: TEST_PINS.allowedGroups.slice(1) },
    ],
    [
      'an allowed group under another scope',
      {
        ...TEST_PINS,
        allowedGroups: TEST_PINS.allowedGroups.map(group => ({ ...group, scope: 'zone' as const })),
      },
    ],
    [
      'an allowed group under another name',
      {
        ...TEST_PINS,
        allowedGroups: TEST_PINS.allowedGroups.map(group =>
          group.id === D1_GROUP ? { ...group, name: 'Workers Routes Write' } : group
        ),
      },
    ],
    [
      'a zone outside its environment',
      { ...TEST_PINS, allowedZones: { ...TEST_PINS.allowedZones, development: MORE_ZONES } },
    ],
  ])('refuses to mint a grant that lists %s, with no Cloudflare call', async (_name, pins) => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    class PinnedDeployTokenDO extends DeployTokenDO {
      static override cloudflareDeployPins = pins;
    }
    const result = await runInDurableObject(
      getDeployTokenStub(env, config),
      async (_instance, state) =>
        await new PinnedDeployTokenDO(state, env).mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: bouncerGrant(),
          requestedAt: Date.now(),
        })
    );
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.calls).toEqual([]);
  });

  it('advertises when a slot opens under an hourly cap lowered below the creations in the hour', async () => {
    installFakes(github);
    const now = Date.now();
    for (const minutesAgo of [50, 40, 30, 20]) {
      const createdAt = now - minutesAgo * 60_000;
      await sqlInObject(
        `INSERT INTO deploy_token (workload, caller, run_id, permission_set, state, created_at, expires_at, ended_at, intended_scripts, intended_routes, zones) VALUES ('ci-deploy-bouncer', '${JSON.stringify(CALLER)}', '1', 'bouncer-deploy', 'failed', ${createdAt}, ${createdAt + 30_000}, ${createdAt + 30_000}, '[]', '[]', '[]')`
      );
    }
    const capped = { ...bouncerGrant(), maxActive: 1, maxPerHour: 2 };
    DeployTokenDO.policyIndexOverride = grantIndex(capped);
    const result = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      ),
      caller: CALLER,
      grant: capped,
      requestedAt: Date.now(),
    });
    DeployTokenDO.policyIndexOverride = authority.policies;
    // Two of the four must leave the hour: the one made 30 minutes ago is the second to leave.
    if (result.status !== 'limited') throw new Error(`expected a refusal, got ${result.status}`);
    expect(result.reason).toBe('rate_limited');
    expect(result.retryAfterSeconds).toBeGreaterThan(29 * 60);
    expect(result.retryAfterSeconds).toBeLessThanOrEqual(30 * 60);
  });

  it('drops a credential Cloudflare refused with 401, holds the alarm, audits the refusal, and reads the manager again on the next mint', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(401);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    const [failed] = await tokenEvents();
    expect(failed.type).toBe('ai.kilo.sts.deploy_token.mint_failed');
    expect(failed.data.outcomeDetail).toBe('refused');
    expect(failed.data.attributes).toMatchObject({
      workload: 'ci-deploy-bouncer',
      outcome: 'refused',
      httpStatus: 401,
      runId: '9001',
    });
    expect(failed.data.attributes.tokenName).toMatch(
      /^sts-development-ci-deploy-bouncer-9001-\d+$/
    );
    expect((await credentialHold())?.hold_ms).toBe(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS);
    cloudflare.setCreateStatus(200);
    issued((await mint()).result);
    expect(cloudflare.manager.reads).toHaveLength(2);
    // Cloudflare took the credential again: the hold ended.
    expect(await credentialHold()).toBeUndefined();
  });

  it('keeps the credential and starts no hold after a 403 on token creation', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(403);
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect((await deployTokenEvents('mint_failed'))[0].data.attributes.httpStatus).toBe(403);
    expect(await credentialHold()).toBeUndefined();
    cloudflare.setCreateStatus(200);
    issued((await mint()).result);
    expect(cloudflare.manager.reads).toHaveLength(1);
  });

  it('waits out a 429 from Cloudflare without another call', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(429);
    expect((await mint()).result).toEqual({ status: 'unavailable', retryAfterSeconds: 90 });
    cloudflare.setCreateStatus(200);
    const held = await mint();
    expect(held.result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(1);
  });

  it('audits a creation whose outcome is unknown, retries a 5xx once, and brings the sweep forward', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.setCreateStatus(502);
    const before = Date.now();
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(2);
    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeLessThan(before + 2 * 3600_000);
    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.outcome])).toEqual([
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
    ]);
    expect(events[0].data.attributes.slot).toEqual(expect.any(Number));
    expect(events[1].data.attributes.slot).not.toBe(events[0].data.attributes.slot);
    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ outcome_unknown: number }>('SELECT outcome_unknown FROM deploy_token ORDER BY slot')
        .toArray()
    );
    // Both failed attempts count against the account share until such tokens would have been swept.
    expect(rows.map(row => row.outcome_unknown)).toEqual([1, 1]);
    expect(events[0].data.attributes).not.toHaveProperty('httpStatus');
    expect(JSON.stringify(events)).not.toContain('cfat_');
  });

  it('retries a transient Cloudflare 500 in a fresh slot while preserving the first slot for sweep and audit', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => new Response('upstream error', { status: 500 }));
    const before = Date.now();
    const minted = await mint();
    expect(minted.status).toBe(200);
    const token = issued(minted.result);
    expect(cloudflare.creates()).toHaveLength(2);

    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeLessThan(before + 2 * 3600_000);

    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ slot: number; state: string; outcome_unknown: number; token_id: string | null }>(
          'SELECT slot, state, outcome_unknown, token_id FROM deploy_token ORDER BY slot'
        )
        .toArray()
    );
    expect(rows).toEqual([
      { slot: expect.any(Number), state: 'failed', outcome_unknown: 1, token_id: null },
      { slot: expect.any(Number), state: 'active', outcome_unknown: 0, token_id: token.tokenId },
    ]);
    expect(rows[1].slot).not.toBe(rows[0].slot);

    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.outcome ?? null])).toEqual([
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
      ['ai.kilo.sts.deploy_token.minted', null],
    ]);
  });

  it('does not retry a non-5xx unknown creation outcome such as an unreadable 200 body', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => Response.json({ success: true, result: {} }));
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(1);
  });

  it('retries a transient Cloudflare create timeout in a fresh slot while preserving the first slot for sweep and audit', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => {
      throw new DOMException('request timed out', 'TimeoutError');
    });
    const before = Date.now();
    const minted = await mint();
    expect(minted.status).toBe(200);
    const token = issued(minted.result);
    expect(cloudflare.creates()).toHaveLength(2);

    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeLessThan(before + 2 * 3600_000);

    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ slot: number; state: string; outcome_unknown: number; token_id: string | null }>(
          'SELECT slot, state, outcome_unknown, token_id FROM deploy_token ORDER BY slot'
        )
        .toArray()
    );
    expect(rows).toEqual([
      { slot: expect.any(Number), state: 'failed', outcome_unknown: 1, token_id: null },
      { slot: expect.any(Number), state: 'active', outcome_unknown: 0, token_id: token.tokenId },
    ]);
    expect(rows[1].slot).not.toBe(rows[0].slot);

    const events = await tokenEvents();
    expect(events.map(event => [event.type, event.data.attributes.outcome ?? null])).toEqual([
      ['ai.kilo.sts.deploy_token.mint_failed', 'unknown'],
      ['ai.kilo.sts.deploy_token.minted', null],
    ]);
  });

  it('retries a Cloudflare create transport error at most once and fails closed when the retry also fails', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.queueCreateResponse(() => {
      throw new TypeError('network reset');
    });
    cloudflare.queueCreateResponse(() => {
      throw new DOMException('request timed out', 'TimeoutError');
    });
    expect((await mint()).result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(2);

    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ outcome_unknown: number }>('SELECT outcome_unknown FROM deploy_token ORDER BY slot')
        .toArray()
    );
    expect(rows.map(row => row.outcome_unknown)).toEqual([1, 1]);
  });

  it('does not exceed workload rate limits when retrying a Cloudflare 5xx and preserves its Retry-After', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // ci-deploy-bouncer allows maxActive: 2 and maxPerHour: 4. Spend 3 slots cleanly first.
    for (let i = 0; i < 3; i += 1) {
      const ok = issued((await mint()).result);
      expect((await revoke(ok.tokenId)).status).toBe(200);
    }
    // The 4th slot hits a Cloudflare 503 with Retry-After: 1 (within budget): no 5th slot may be
    // allocated inside the hour, and the caller keeps the 1-second hint from attempt 1.
    cloudflare.queueCreateResponse(
      () => new Response('upstream error', { status: 503, headers: { 'retry-after': '1' } })
    );
    const fourth = await mint();
    expect(fourth.status).toBe(503);
    expect(fourth.result).toMatchObject({ status: 'unavailable', retryAfterSeconds: 1 });
    expect(cloudflare.creates()).toHaveLength(4);
  });

  it('does not retry a Cloudflare 503 when Retry-After exceeds remaining mint budget, holds subsequent mints, and still allows revoke', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const existing = issued((await mint()).result);
    cloudflare.queueCreateResponse(
      () => new Response('overloaded', { status: 503, headers: { 'retry-after': '45' } })
    );
    const res = await mint();
    expect(res.status).toBe(503);
    expect(res.result).toMatchObject({ status: 'unavailable', retryAfterSeconds: 45 });
    expect(cloudflare.creates()).toHaveLength(2);
    // Subsequent mints honour the create-only 503 hold without calling POST /tokens again.
    const held = await mint();
    expect(held.status).toBe(503);
    expect(held.result).toMatchObject({ status: 'unavailable' });
    expect(cloudflare.creates()).toHaveLength(2);
    // Revocation of already-issued tokens is never blocked by a create-only 503 hold.
    expect(await revoke(existing.tokenId)).toEqual({
      status: 200,
      body: { status: 'revoked', tokenId: existing.tokenId },
    });
    expect(cloudflare.deletes()).toHaveLength(1);
  });
});

describe('revoke', () => {
  it('lets the owner job revoke, and refuses another workload and another run', async () => {
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);

    const crossed = await revoke(token.tokenId, OTHER_CLAIMS);
    expect(crossed).toEqual({ status: 404, body: { status: 'not_found' } });
    const otherRun = await revoke(token.tokenId, { ...JOB_CLAIMS, run_id: '9002' });
    expect(otherRun.status).toBe(404);
    const unknown = await revoke('1'.repeat(32));
    expect(unknown.status).toBe(404);
    expect(cloudflare.deletes()).toEqual([]);

    // A re-run attempt of the same run may revoke it.
    const own = await revoke(token.tokenId, { ...JOB_CLAIMS, run_attempt: '2' });
    expect(own).toEqual({ status: 200, body: { status: 'revoked', tokenId: token.tokenId } });
    expect(cloudflare.deletes().map(call => call.path)).toEqual([
      `/accounts/${ACCOUNT_ID}/tokens/${token.tokenId}`,
    ]);
    expect(cloudflare.deletes()[0].authorization).toBe(`Bearer ${MINTING_CREDENTIAL}`);
    // Already deleted: no second Cloudflare call.
    expect((await revoke(token.tokenId)).status).toBe(200);
    expect(cloudflare.deletes()).toHaveLength(1);

    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({ cause: 'caller', result: 'deleted', runId: '9001' }),
    ]);
    const denials = (await flushedDenials()).map(event => [
      event.data.attributes.workload,
      event.data.attributes.reason,
      event.data.attributes.tokenId,
    ]);
    // Revoke probes count as per-actor overflow: the caller-chosen token id never
    // reaches the row, but the probing workload and reason still do.
    expect(denials).toEqual(
      expect.arrayContaining([
        ['ci-deploy-other', 'not_owner', undefined],
        ['ci-deploy-bouncer', 'other_run', undefined],
        ['ci-deploy-bouncer', 'unknown_token', undefined],
      ])
    );
  });

  it('does not replay a lost revoke reply and leaves the one deletion in place', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);
    let loseFirstReply = true;
    const getByName = vi.fn((name: string) => {
      const stub = env.STS_DEPLOY_TOKEN_DO.getByName(name);
      if (!loseFirstReply) return stub;
      loseFirstReply = false;
      return new Proxy(stub, {
        get(target, property) {
          if (property !== 'revoke') return Reflect.get(target, property);
          return async (input: DeployTokenRevokeRequest) => {
            const result: DeployTokenRevokeOutcome & Partial<Disposable> =
              await target.revoke(input);
            result[Symbol.dispose]?.();
            throw Object.assign(new Error('reply lost after commit'), { retryable: true });
          };
        },
      });
    });
    const namespace = new Proxy(env.STS_DEPLOY_TOKEN_DO, {
      get(target, property) {
        return property === 'getByName' ? getByName : Reflect.get(target, property);
      },
    });
    const sendRevoke = async () => {
      const response = await post(
        '/v1/ci/cloudflare-deploy-token/revoke',
        JSON.stringify({ tokenId: token.tokenId }),
        await signToken(github, JOB_CLAIMS),
        { ...env, STS_DEPLOY_TOKEN_DO: namespace }
      );
      return { status: response.status, body: await response.json() };
    };

    // One application attempt: the ambiguous failure is reported, never replayed.
    expect(await sendRevoke()).toEqual({
      status: 503,
      body: { status: 'unavailable', retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS },
    });
    expect(getByName.mock.calls.map(([name]) => name)).toEqual([config.environment]);
    expect(cloudflare.deletes()).toHaveLength(1);

    // The caller's own next revoke finds the token already gone: no second deletion or event.
    expect(await sendRevoke()).toEqual({
      status: 200,
      body: { status: 'revoked', tokenId: token.tokenId },
    });
    expect(cloudflare.deletes()).toHaveLength(1);
    expect(
      (await tokenEvents()).filter(event => event.type === 'ai.kilo.sts.deploy_token.revoked')
    ).toHaveLength(1);
  });

  it('audits a failed revoke once, retries it from the alarm, and audits the success', async () => {
    const cloudflare = installFakes(github);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    cloudflare.setDeleteStatus(503);
    expect((await revoke(token.tokenId)).body).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    // Before its retry time a second revoke makes no Cloudflare call and says how long to wait.
    const again = await revoke(token.tokenId);
    expect(again.status).toBe(503);
    expect(again.body).toEqual({
      status: 'unavailable',
      retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
    });
    expect(cloudflare.deletes()).toHaveLength(1);
    const failures = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(failures.map(event => [event.data.outcome, event.data.attributes.result])).toEqual([
      ['failure', 'delete_failed'],
    ]);

    cloudflare.setDeleteStatus(200);
    await sqlInObject('UPDATE deploy_token SET delete_retry_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.size).toBe(0);
    const results = (await tokenEvents())
      .filter(event => event.type === 'ai.kilo.sts.deploy_token.revoked')
      .map(event => event.data.attributes.result);
    expect(results).toEqual(['delete_failed', 'deleted']);
    expect(consoleText([errors])).not.toContain(MINTING_CREDENTIAL);
  });

  it('joins a deletion of the token the alarm has in flight and answers revoked', async () => {
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    const release = cloudflare.holdDeletes();
    const alarm = alarmNow();
    await vi.waitFor(() => {
      expect(cloudflare.deletes()).toHaveLength(1);
    });
    // The alarm's attempt set the row's retry time before its call; the revoke waits for it.
    const revoking = revoke(token.tokenId);
    await scheduler.wait(200);
    release();
    await alarm;
    expect(await revoking).toEqual({
      status: 200,
      body: { status: 'revoked', tokenId: token.tokenId },
    });
    expect(cloudflare.deletes()).toHaveLength(1);
  });
});

describe('reaper', () => {
  it('deletes a token past its expiry and audits it as reaped', async () => {
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.deletes().map(call => call.path)).toEqual([
      `/accounts/${ACCOUNT_ID}/tokens/${token.tokenId}`,
    ]);
    const reaped = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.reaped'
    );
    expect(reaped.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        source: 'ledger',
        tokenId: token.tokenId,
        workload: 'ci-deploy-bouncer',
        result: 'deleted',
        runId: '9001',
      }),
    ]);
    // The reaped token no longer counts against maxActive.
    issued((await mint()).result);
    issued((await mint()).result);
  });

  it('deletes an outstanding token on the next alarm when its grant is narrowed', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    DeployTokenDO.policyIndexOverride = grantIndex({
      ...bouncerGrant(),
      permissionSet: 'narrowed-set',
    });
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('deletes an outstanding token when privileges narrow under the same permission-set name', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    // The unchanged grant revokes nothing.
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    // A row minted before the SQLite column reads its fingerprint from the legacy KV sidecar.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number; grant_fingerprint: string | null }>(
          `SELECT slot, grant_fingerprint FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET grant_fingerprint = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, row.grant_fingerprint);
    });
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    // Same permission-set name, narrower compiled coverage: no zones left.
    DeployTokenDO.policyIndexOverride = grantIndex({ ...bouncerGrant(), zones: [] });
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('deletes an outstanding token on the next alarm when policy identity is narrowed', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('hashes a shared grant fingerprint once per sweep, not once per active token', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      maxActive: 4,
      maxPerHour: 16,
    };
    const stub = getDeployTokenStub(env, config);
    DeployTokenDO.policyIndexOverride = grantIndex(grant);
    let fingerprintSources: unknown[] = [];
    try {
      for (let index = 0; index < 4; index += 1) {
        const minted = await stub.mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      }
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        await runDurableObjectAlarm(stub);
        fingerprintSources = stringify.mock.calls.filter(
          ([value]) =>
            Array.isArray(value) &&
            value.length === 4 &&
            value[1] === ACCOUNT_ID &&
            Array.isArray(value[3])
        );
      } finally {
        stringify.mockRestore();
      }
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    // The four active rows share one grant and one selection: one fingerprint source.
    expect(fingerprintSources).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(4);
  });

  it('revokes a token whose legacy identity-digest sidecar is unusable instead of grandfathering it', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number }>(`SELECT slot FROM deploy_token WHERE token_id = '${token.tokenId}'`)
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, '');
    });
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const row = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ policy_identity_digest: string | null }>(
          `SELECT policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one()
    );
    expect(row.policy_identity_digest).not.toBeNull();
  });

  it('reads the legacy KV identity digest when the SQLite column is null', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number; policy_identity_digest: string | null }>(
          `SELECT slot, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, row.policy_identity_digest);
    });
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
  });

  it('grandfathers a token fingerprinted in the pre-fix resource-key order', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const multiZone: CloudflareDeployGrant = {
      ...bouncerGrant(),
      zones: [ZONE_ID, MORE_ZONES[0]],
    };
    DeployTokenDO.policyIndexOverride = grantIndex(multiZone);
    try {
      const minted = await getDeployTokenStub(env, config).mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          CALLER.workload
        ),
        caller: CALLER,
        grant: multiZone,
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      const legacyFingerprint = await sha256Base64Url(
        deployGrantFingerprintSource(multiZone, ACCOUNT_ID, TEST_PINS, undefined, undefined, {
          legacyResourceKeyOrder: true,
        })
      );
      const canonicalFingerprint = await sha256Base64Url(
        deployGrantFingerprintSource(multiZone, ACCOUNT_ID, TEST_PINS, undefined)
      );
      expect(legacyFingerprint).not.toBe(canonicalFingerprint);
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
        const row = state.storage.sql
          .exec<{ slot: number; grant_fingerprint: string | null }>(
            `SELECT slot, grant_fingerprint FROM deploy_token WHERE token_id = '${minted.tokenId}'`
          )
          .one();
        // Mint stores only the canonical hash in SQLite and writes no legacy KV sidecar.
        expect(row.grant_fingerprint).toBe(canonicalFingerprint);
        expect(state.storage.kv.get(`slot_grant_fingerprint:${row.slot}`)).toBeUndefined();
        // A row minted before the resource-key sort fix holds the legacy-order hash in SQLite;
        // a stale sidecar must not overwrite that canonical column with the current hash.
        state.storage.sql.exec(
          `UPDATE deploy_token SET grant_fingerprint = '${legacyFingerprint}' WHERE token_id = '${minted.tokenId}'`
        );
        state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, canonicalFingerprint);
      });
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
        const row = state.storage.sql
          .exec<{ slot: number; grant_fingerprint: string | null }>(
            `SELECT slot, grant_fingerprint FROM deploy_token WHERE token_id = '${minted.tokenId}'`
          )
          .one();
        expect(row.grant_fingerprint).toBe(legacyFingerprint);
        expect(state.storage.kv.get(`slot_grant_fingerprint:${row.slot}`)).toBeUndefined();
      });
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('grandfathers a token with no stored identity digest when policy identity narrows', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    // Simulate a row minted before identity digests were stored: no SQLite column and no
    // legacy KV sidecar written by the old version.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number }>(`SELECT slot FROM deploy_token WHERE token_id = '${token.tokenId}'`)
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.delete(`slot_identity_digest:${row.slot}`);
    });
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked).toEqual([]);
  });

  it('schedules a periodic revocation-check alarm while active tokens exist and not after', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await alarmNow();
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    const whileActive = await currentAlarm();
    expect(whileActive).not.toBeNull();
    expect(whileActive as number).toBeLessThanOrEqual(Date.now() + DEPLOY_TOKEN_REVOKE_CHECK_MS);
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await alarmNow();
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    // The revocation wrote an audit event, whose relay legitimately re-arms the alarm at
    // RELAY_DELAY_MS; run one more alarm to relay it, then no periodic revocation check
    // remains scheduled within DEPLOY_TOKEN_REVOKE_CHECK_MS.
    await alarmNow();
    const afterGone = await currentAlarm();
    expect(afterGone === null || afterGone > Date.now() + DEPLOY_TOKEN_REVOKE_CHECK_MS).toBe(true);
  });

  it('serializes one byte-stable coverage tail shared by token and policy fingerprints', () => {
    const tag = 'a'.repeat(32);
    const grant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      scriptTags: { web: tag },
      allowAllScripts: true,
      intendedRoutesByScript: { web: ['example.com/*'] },
      permissionGroupsByScript: { web: [D1_GROUP] },
      zonesByScript: { web: [ZONE_ID] },
    };
    const coverage = normalizeDeployGrantCoverage(grant);
    const tail = deployGrantCoverageTail(coverage);
    expect(tail).toBe(
      `:tags:[["web","${tag}"]]:allScripts:routesByScript:[["web",["example.com/*"]]]:groupsByScript:[["web",["${D1_GROUP}"]]]:zonesByScript:[["web",["${ZONE_ID}"]]]`
    );
    expect(deployGrantCoverageSource(grant)).toBe(
      `${JSON.stringify(coverage.permissionGroups)}:${JSON.stringify(coverage.zones)}:${JSON.stringify(coverage.intendedScripts)}:${JSON.stringify(coverage.intendedRoutes)}${tail}`
    );
  });

  it('derives policy snapshot keys from the shared coverage serializer and keeps them byte-stable', () => {
    const tag = 'a'.repeat(32);
    const base: CloudflareDeployGrant = {
      grant: 'cloudflare-deploy',
      permissionSet: 'x-deploy',
      permissionGroups: [
        { id: ROUTES_GROUP, scope: 'zone', name: 'Routes Write' },
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      zones: [MORE_ZONES[0], ZONE_ID],
      intendedScripts: ['web', 'o11y'],
      intendedRoutes: ['example.org/*', 'example.com/*'],
      ttlSeconds: 3600,
      maxActive: 1,
      maxPerHour: 2,
    };
    const expectedBase = `cloudflare-deploy:x-deploy:3600:1:2:${D1_GROUP}:account:D1 Write+${ROUTES_GROUP}:zone:Routes Write:${MORE_ZONES[0]}+${ZONE_ID}:["o11y","web"]:["example.com/*","example.org/*"]`;
    const full: CloudflareDeployGrant = {
      ...base,
      maxPerRun: 7,
      scriptTags: { web: tag },
      allowAllScripts: true,
      intendedRoutesByScript: { web: ['example.com/*'] },
      permissionGroupsByScript: { web: [D1_GROUP] },
      zonesByScript: { web: [ZONE_ID] },
    };
    const expectedTail = `:tags:[["web","${tag}"]]:allScripts:routesByScript:[["web",["example.com/*"]]]:groupsByScript:[["web",["${D1_GROUP}"]]]:zonesByScript:[["web",["${ZONE_ID}"]]]`;
    expect(deployGrantSnapshotKey(base)).toBe(expectedBase);
    expect(deployGrantSnapshotKey(full)).toBe(`${expectedBase}:run7${expectedTail}`);

    const source = deployGrantCoverageSource(base);
    const snapshotKey = deployGrantSnapshotKey(base);
    const privilegeVariants: CloudflareDeployGrant[] = [
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, id: 'f'.repeat(32) } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, scope: group.scope === 'account' ? 'zone' : 'account' } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, name: `${group.name} (narrowed)` } : group
        ),
      },
      { ...base, zones: [ZONE_ID] },
      { ...base, intendedScripts: [...base.intendedScripts, 'extra-worker'] },
      { ...base, intendedRoutes: [...base.intendedRoutes, 'example.net/*'] },
      { ...base, scriptTags: { web: tag } },
      { ...base, allowAllScripts: true },
      { ...base, intendedRoutesByScript: { web: ['example.com/*'] } },
      { ...base, permissionGroupsByScript: { web: [D1_GROUP] } },
      { ...base, zonesByScript: { web: [ZONE_ID] } },
    ];
    for (const variant of privilegeVariants) {
      expect(deployGrantCoverageSource(variant)).not.toBe(source);
      expect(deployGrantSnapshotKey(variant)).not.toBe(snapshotKey);
    }
    // Limits, lifetime and the permission-set name carry no privilege a minted token holds, so
    // they leave the coverage fingerprint fixed while moving the policy snapshot key.
    const fullKey = deployGrantSnapshotKey(full);
    const nonPrivilegeVariants: CloudflareDeployGrant[] = [
      { ...full, permissionSet: 'renamed-set' },
      { ...full, ttlSeconds: full.ttlSeconds + 60 },
      { ...full, maxActive: full.maxActive + 1 },
      { ...full, maxPerHour: full.maxPerHour + 1 },
      { ...full, maxPerRun: 8 },
    ];
    for (const variant of nonPrivilegeVariants) {
      expect(deployGrantCoverageSource(variant)).toBe(deployGrantCoverageSource(full));
      expect(deployGrantSnapshotKey(variant)).not.toBe(fullKey);
    }
    // Declaration order of lists and maps changes neither canonical key.
    const reordered: CloudflareDeployGrant = {
      ...base,
      permissionGroups: [...base.permissionGroups].reverse(),
      zones: [...base.zones].reverse(),
      intendedScripts: [...base.intendedScripts].reverse(),
      intendedRoutes: [...base.intendedRoutes].reverse(),
    };
    expect(deployGrantCoverageSource(reordered)).toBe(source);
    expect(deployGrantSnapshotKey(reordered)).toBe(snapshotKey);
    const mapped: CloudflareDeployGrant = {
      ...base,
      scriptTags: { web: tag, o11y: OTHER_SCRIPT_TAG },
      intendedRoutesByScript: { web: ['example.com/*'], o11y: ['example.org/*'] },
      permissionGroupsByScript: { web: [D1_GROUP], o11y: [ROUTES_GROUP] },
      zonesByScript: { web: [ZONE_ID], o11y: [MORE_ZONES[0]] },
    };
    const mappedReordered: CloudflareDeployGrant = {
      ...mapped,
      scriptTags: { o11y: OTHER_SCRIPT_TAG, web: tag },
      intendedRoutesByScript: { o11y: ['example.org/*'], web: ['example.com/*'] },
      permissionGroupsByScript: { o11y: [ROUTES_GROUP], web: [D1_GROUP] },
      zonesByScript: { o11y: [MORE_ZONES[0]], web: [ZONE_ID] },
    };
    expect(deployGrantCoverageSource(mappedReordered)).toBe(deployGrantCoverageSource(mapped));
    expect(deployGrantSnapshotKey(mappedReordered)).toBe(deployGrantSnapshotKey(mapped));
  });

  it('encodes permission groups as JSON tuples so an embedding name cannot alias two groups', () => {
    const base = bouncerGrant();
    const one: CloudflareDeployGrant = {
      ...base,
      permissionGroups: [{ id: D1_GROUP, scope: 'account', name: `x+${ROUTES_GROUP}:zone:y` }],
    };
    const two: CloudflareDeployGrant = {
      ...base,
      permissionGroups: [
        { id: D1_GROUP, scope: 'account', name: 'x' },
        { id: ROUTES_GROUP, scope: 'zone', name: 'y' },
      ],
    };
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(two));
  });

  it('fingerprints compiled coverage by privilege fields only, stably under reordering', () => {
    const base = bouncerGrant();
    const source = deployGrantCoverageSource(base);
    const firstGroup = base.permissionGroups[0];
    if (firstGroup === undefined) throw new Error('no permission group');
    const variants: CloudflareDeployGrant[] = [
      // Each privilege-carrying field moves the fingerprint on its own.
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, id: 'f'.repeat(32) } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, scope: group.scope === 'account' ? 'zone' : 'account' } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, name: `${group.name} (narrowed)` } : group
        ),
      },
      { ...base, zones: base.zones.length === 0 ? ['0'.repeat(32)] : base.zones.slice(1) },
      {
        ...base,
        intendedScripts: [...base.intendedScripts, 'extra-worker'],
      },
      { ...base, intendedRoutes: [...base.intendedRoutes, 'example.com/*'] },
      {
        ...base,
        scriptTags: { ...(base.scriptTags ?? {}), web: 'a'.repeat(32) },
      },
      {
        ...base,
        intendedRoutesByScript: {
          ...(base.intendedRoutesByScript ?? {}),
          web: ['example.com/*'],
        },
      },
      { ...base, allowAllScripts: true },
    ];
    for (const variant of variants) {
      expect(deployGrantCoverageSource(variant)).not.toBe(source);
    }
    // Limits, lifetime and the permission-set name carry no privilege a minted token holds,
    // so none of them moves the coverage fingerprint (the policy hash still moves; see
    // policy.test.ts).
    expect(
      deployGrantCoverageSource({
        ...base,
        permissionSet: 'renamed-set',
        ttlSeconds: base.ttlSeconds + 60,
        maxActive: base.maxActive + 1,
        maxPerHour: base.maxPerHour + 1,
      })
    ).toBe(source);
    // Declaration order is not coverage: reversed lists fingerprint identically.
    expect(
      deployGrantCoverageSource({
        ...base,
        permissionGroups: [...base.permissionGroups].reverse(),
        zones: [...base.zones].reverse(),
        intendedScripts: [...base.intendedScripts].reverse(),
        intendedRoutes: [...base.intendedRoutes].reverse(),
      })
    ).toBe(source);
  });

  it('omits a base group a script does not list in permissionGroupsByScript, and keeps base otherwise', () => {
    const grant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      permissionGroups: [
        { id: QUEUES_GROUP, scope: 'account', name: 'Queues Write' },
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      zones: [],
      permissionGroupsByScript: { bouncer: [D1_GROUP] },
    };
    const idsOf = (policies: CloudflareTokenPolicy[]) =>
      policies.flatMap(policy => policy.permission_groups.map(group => group.id));
    // The named script lists no Queues Write: its token omits the group entirely.
    expect(
      idsOf(deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS, script: 'bouncer' }))
    ).toEqual([D1_GROUP]);
    // An unlisted script, and a mint naming no script, keep the base set unchanged.
    expect(
      idsOf(deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS, script: 'bouncer-watch' }))
    ).toEqual(expect.arrayContaining([QUEUES_GROUP, D1_GROUP]));
    expect(idsOf(deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS }))).toEqual(
      expect.arrayContaining([QUEUES_GROUP, D1_GROUP])
    );
  });

  it('fingerprints permissionGroupsByScript into the grant coverage and fingerprint', () => {
    const base = bouncerGrant();
    const one: CloudflareDeployGrant = {
      ...base,
      permissionGroupsByScript: { bouncer: [D1_GROUP] },
    };
    const two: CloudflareDeployGrant = {
      ...base,
      permissionGroupsByScript: { bouncer: [CONTAINERS_GROUP] },
    };
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(base));
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(two));
    expect(deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, undefined)).not.toBe(
      deployGrantFingerprintSource(two, ACCOUNT_ID, TEST_PINS, undefined)
    );
    // A scoped fingerprint carries the minted script's narrowed policies.
    expect(
      deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG], 'bouncer')
    ).not.toBe(deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG]));
  });

  it('canonicalizes multi-zone resource keys by full key for order-independent fingerprints', () => {
    const base = bouncerGrant();
    const reversed: CloudflareDeployGrant = {
      ...base,
      zones: [MORE_ZONES[0], ZONE_ID],
    };
    const forward: CloudflareDeployGrant = { ...base, zones: [ZONE_ID, MORE_ZONES[0]] };
    expect(deployGrantFingerprintSource(reversed, ACCOUNT_ID, TEST_PINS, undefined)).toBe(
      deployGrantFingerprintSource(forward, ACCOUNT_ID, TEST_PINS, undefined)
    );
  });

  it('mints a named script without the base groups permissionGroupsByScript omits for it', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const narrowed: CloudflareDeployGrant = {
      ...grant,
      permissionGroups: [
        ...grant.permissionGroups,
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      permissionGroupsByScript: { bouncer: [D1_GROUP] },
    };
    const scripted = authority.policies.get('development', 'ci-deploy-scripted');
    if (scripted === null) throw new Error('no scripted policy');
    DeployTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) =>
        workload === 'ci-deploy-scripted' && environment === 'development'
          ? { ...scripted, dynamic: [narrowed] }
          : authority.policies.get(environment, workload),
    };
    try {
      const minted = await getDeployTokenStub(env, config).mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          'ci-deploy-scripted'
        ),
        caller: {
          workload: 'ci-deploy-scripted',
          identity: 'github',
          channel: 'http',
          run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
        },
        grant: narrowed,
        script: 'bouncer',
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      const [create] = cloudflare.creates();
      const body = create.body as { policies: CloudflareTokenPolicy[] };
      const sentIds = body.policies.flatMap(policy =>
        policy.permission_groups.map(group => group.id)
      );
      // Only D1 survives the narrowing: Containers, Workers Routes and the account-wide
      // Workers Scripts Write group are all absent; the per-Worker editor still applies.
      expect(sentIds).toEqual(expect.arrayContaining([D1_GROUP, PER_WORKER_GROUP]));
      expect(sentIds).not.toContain(CONTAINERS_GROUP);
      expect(sentIds).not.toContain(ROUTES_GROUP);
      expect(sentIds).not.toContain(SCRIPTS_GROUP);
      // The unchanged narrowed grant revokes nothing on the next alarm: the stored
      // fingerprint recomputes with the row's script and matches.
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
      const deleteCauses = await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ delete_cause: string | null }>('SELECT delete_cause FROM deploy_token')
            .toArray()
            .map(row => row.delete_cause)
      );
      expect(deleteCauses).toEqual([null]);
      const storedZones = await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ zones: string }>(
              `SELECT zones FROM deploy_token WHERE token_id = '${minted.tokenId}'`
            )
            .one().zones
      );
      expect(JSON.parse(storedZones)).toEqual([]);
      const [mintedEvent] = await deployTokenEvents('minted');
      expect(mintedEvent?.data.attributes.zones).toEqual([]);
      // Changing that script's narrowed group list moves the fingerprint: the next alarm
      // marks the token grant_withdrawn and deletes it.
      const changed: CloudflareDeployGrant = {
        ...narrowed,
        permissionGroupsByScript: { bouncer: [CONTAINERS_GROUP] },
      };
      DeployTokenDO.policyIndexOverride = {
        ...authority.policies,
        get: (environment, workload) =>
          workload === 'ci-deploy-scripted' && environment === 'development'
            ? { ...scripted, dynamic: [changed] }
            : authority.policies.get(environment, workload),
      };
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(minted.tokenId)).toBe(false);
      const revoked = (await tokenEvents()).filter(
        event => event.type === 'ai.kilo.sts.deploy_token.revoked'
      );
      expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('narrows zone resources, stored row, audit and fingerprint with zonesByScript', async () => {
    const cloudflare = installFakes(github);
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const secondZone = MORE_ZONES[0];
    const base: CloudflareDeployGrant = { ...grant, zones: [ZONE_ID, secondZone] };
    const one: CloudflareDeployGrant = {
      ...base,
      zonesByScript: { bouncer: [ZONE_ID], 'bouncer-watch': [secondZone] },
    };
    const two: CloudflareDeployGrant = {
      ...base,
      zonesByScript: { bouncer: [secondZone], 'bouncer-watch': [ZONE_ID] },
    };
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(base));
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(two));
    expect(
      deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG], 'bouncer')
    ).not.toBe(deployGrantFingerprintSource(two, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG], 'bouncer'));
    expect(
      deployTokenPolicies(ACCOUNT_ID, one, {
        scriptTags: [SCRIPT_TAG],
        pins: TEST_PINS,
        script: 'bouncer',
      })
    ).toContainEqual({
      effect: 'allow',
      permission_groups: [{ id: ROUTES_GROUP }],
      resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
    });

    const scripted = authority.policies.get('development', 'ci-deploy-scripted');
    if (scripted === null) throw new Error('no scripted policy');
    DeployTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) =>
        workload === 'ci-deploy-scripted' && environment === 'development'
          ? { ...scripted, dynamic: [one] }
          : authority.policies.get(environment, workload),
    };
    try {
      const minted = await getDeployTokenStub(env, config).mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          'ci-deploy-scripted'
        ),
        caller: {
          workload: 'ci-deploy-scripted',
          identity: 'github',
          channel: 'http',
          run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
        },
        grant: one,
        script: 'bouncer',
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      const [create] = cloudflare.creates();
      const body = create.body as { policies: CloudflareTokenPolicy[] };
      const zonePolicy = body.policies.find(policy =>
        policy.permission_groups.some(group => group.id === ROUTES_GROUP)
      );
      expect(zonePolicy?.resources).toEqual({
        [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*',
      });
      const storedZones = await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ zones: string }>(
              `SELECT zones FROM deploy_token WHERE token_id = '${minted.tokenId}'`
            )
            .one().zones
      );
      expect(JSON.parse(storedZones)).toEqual([ZONE_ID]);
      const [mintedEvent] = await deployTokenEvents('minted');
      expect(mintedEvent?.data.attributes.zones).toEqual([ZONE_ID]);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('deletes a scoped token when the per-worker pin narrows, and not before', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const minted = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    });
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    // Unchanged pins: the recomputed fingerprint matches and nothing is owed.
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
    DeployTokenDO.cloudflareDeployPins = {
      ...TEST_PINS,
      perWorkerScriptsGroup: { id: 'f'.repeat(32), name: PER_WORKER_NAME },
    };
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toContain('grant_withdrawn');
  });

  it('withdraws a live token on the next alarm when its tag is then reserved for another workload', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const minted = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    });
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    // Unchanged pins: nothing is owed.
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
    // Pin change only: the grant and its mint fingerprint are untouched, but the tag this
    // token was scoped to is now reserved for sts's dedicated workload. The reaper must
    // withdraw the live token instead of leaving it to run to expiry.
    DeployTokenDO.cloudflareDeployPins = {
      ...TEST_PINS,
      reservedScriptTags: {
        [SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
      },
    };
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('keeps retrying an expired token Cloudflare will not delete, at most a bounded number per alarm', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    cloudflare.setDeleteStatus(500);
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.deletes().length).toBeLessThanOrEqual(DEPLOY_TOKEN_DELETES_PER_ALARM);
    expect(cloudflare.deletes()).toHaveLength(2);
    // Expired, but still owed: an expired Cloudflare token counts against the account cap.
    cloudflare.setDeleteStatus(200);
    await sqlInObject('UPDATE deploy_token SET delete_retry_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.size).toBe(0);
    const reaped = (await tokenEvents())
      .filter(event => event.type === 'ai.kilo.sts.deploy_token.reaped')
      .map(event => event.data.attributes.result);
    expect(reaped).toEqual(['delete_failed', 'delete_failed', 'deleted', 'deleted']);
  });

  it('sweeps expired tokens of this environment that STS holds no row for, and nothing else', async () => {
    const cloudflare = installFakes(github);
    const live = issued((await mint()).result);
    const past = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const future = new Date(Date.now() + 600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    cloudflare.tokens.set('1'.repeat(32), {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    cloudflare.tokens.set('2'.repeat(32), {
      name: 'sts-production-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    cloudflare.tokens.set('3'.repeat(32), {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: future,
    });
    cloudflare.tokens.set('4'.repeat(32), { name: 'someone-elses-token', expiresOn: past });
    // A token of this environment's prefix without an expiry is never one STS handed over.
    cloudflare.tokens.set('5'.repeat(32), {
      name: 'sts-development-ci-deploy-bouncer-3-9',
      expiresOn: '',
    });
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.deletes().map(call => call.path.split('/').pop())).toEqual([
      '1'.repeat(32),
      '5'.repeat(32),
    ]);
    expect([...cloudflare.tokens.keys()].sort()).toEqual(
      [live.tokenId, '2'.repeat(32), '3'.repeat(32), '4'.repeat(32)].sort()
    );
    const swept = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.reaped'
    );
    expect(swept.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        source: 'sweep',
        tokenId: '1'.repeat(32),
        tokenName: 'sts-development-ci-deploy-bouncer-1-9',
        result: 'deleted',
      }),
      expect.objectContaining({ source: 'sweep', tokenId: '5'.repeat(32), result: 'deleted' }),
    ]);
    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number; page: number | null }>(
          'SELECT next_sweep_at, page FROM deploy_token_sweep'
        )
        .one()
    );
    expect(next.page).toBeNull();
    expect(next.next_sweep_at).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it('retries the sweep later when Cloudflare cannot list tokens', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    cloudflare.setListStatus(503);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeGreaterThan(Date.now());
    expect(next.next_sweep_at).toBeLessThan(Date.now() + 5 * 60_000);
  });

  it('holds every Cloudflare call of the alarm after a refused credential, the sweep included, doubling the hold', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    cloudflare.setDeleteStatus(401);
    const readsBefore = cloudflare.manager.reads.length;
    const holdState = async () =>
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => ({
        sweep: state.storage.sql
          .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
          .one(),
        hold: state.storage.sql
          .exec<{ until: number; hold_ms: number }>(
            'SELECT until, hold_ms FROM deploy_token_credential_hold'
          )
          .toArray()
          .at(0),
      }));
    await alarmNow();
    // Both owed deletions run concurrently on the cached credential and are refused;
    // the episode sets one hold, and no new read and no sweep call follow it.
    expect(cloudflare.deletes()).toHaveLength(2);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(0);
    expect(cloudflare.calls.filter(call => call.method === 'GET')).toEqual([]);
    const first = await holdState();
    expect(first.hold?.hold_ms).toBe(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS);
    // The skipped sweep waits for the hold, not one second.
    expect(first.sweep.next_sweep_at).toBeGreaterThanOrEqual(
      Date.now() + DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS - 1000
    );
    // The relay alarm a few seconds later reads nothing and calls nothing either.
    await alarmNow();
    expect(cloudflare.deletes()).toHaveLength(2);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(0);

    // After the hold, one fresh read and the deletes run again; refused again, the hold doubles.
    advanceClock(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS + 1000);
    await alarmNow();
    expect(cloudflare.deletes()).toHaveLength(4);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(1);
    expect(cloudflare.calls.filter(call => call.method === 'GET')).toEqual([]);
    const second = await holdState();
    expect(second.hold?.hold_ms).toBe(2 * DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS);
    expect(second.sweep.next_sweep_at).toBeGreaterThanOrEqual(
      Date.now() + 2 * DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS - 1000
    );

    // Cloudflare takes the credential again: the hold ends and the deletes and the sweep resume.
    cloudflare.setDeleteStatus(200);
    advanceClock(2 * DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS + 1000);
    await alarmNow();
    expect(cloudflare.tokens.size).toBe(0);
    expect((await holdState()).hold).toBeUndefined();
    expect(
      cloudflare.calls.filter(call => call.method === 'GET' && call.path.includes('/tokens?'))
    ).toHaveLength(1);
  });

  it('fails only that deletion on a 403, with no hold, and goes on with the next one', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    // A token an earlier minting token created may refuse deletion by this one alone.
    cloudflare.setDeleteStatus(403);
    const readsBefore = cloudflare.manager.reads.length;
    await alarmNow();
    expect(cloudflare.deletes()).toHaveLength(2);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(0);
    expect(await credentialHold()).toBeUndefined();
    const reaped = (await deployTokenEvents('reaped')).map(event => event.data.attributes.result);
    expect(reaped).toEqual(['delete_failed', 'delete_failed']);
    expect(cloudflare.tokens.size).toBe(2);
  });

  it('runs one alarm owed deletions concurrently', async () => {
    const cloudflare = installFakes(github);
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    const release = cloudflare.holdDeletes();
    const alarm = alarmNow();
    // Both deletes are in flight together behind the gate; a sequential alarm would
    // show only the first until the gate opens.
    await vi.waitFor(() => {
      expect(cloudflare.deletes()).toHaveLength(2);
    });
    release();
    await alarm;
    expect(cloudflare.tokens.size).toBe(0);
    const reaped = (await deployTokenEvents('reaped')).map(event => event.data.attributes.result);
    expect(reaped).toEqual(['deleted', 'deleted']);
  });

  it('coalesces row-expiry pruning onto the prune cadence', async () => {
    const interval = DEPLOY_TOKEN_PRUNE_INTERVAL_MS;
    const boundary = 1_800_000_000_000 - (1_800_000_000_000 % interval);
    expect(coalescedRowPruneAt(boundary)).toBe(boundary);
    expect(coalescedRowPruneAt(boundary + 1)).toBe(boundary + interval);
    expect(coalescedRowPruneAt(boundary + interval - 1)).toBe(boundary + interval);
    expect(coalescedRowPruneAt(boundary - 1)).toBe(boundary);
  });

  it('passes over an orphan Cloudflare refuses with 403, sweeps a deletable one on a later page, and ends the sweep', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const live = issued((await mint()).result);
    const past = cloudflareIso(Date.now() - 60_000);
    const stuck = '1'.repeat(32);
    const later = '2'.repeat(32);
    cloudflare.tokens.set(stuck, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    // The rest of the first page: tokens the sweep leaves alone.
    for (let index = 0; cloudflare.tokens.size < DEPLOY_TOKEN_SWEEP_PAGE_SIZE; index += 1) {
      cloudflare.tokens.set(index.toString(16).padStart(32, 'c'), {
        name: `someone-elses-token-${index}`,
        expiresOn: past,
      });
    }
    cloudflare.tokens.set(later, {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: past,
    });
    // A token an earlier minting token created, which this one may not delete.
    cloudflare.deleteStatusFor.set(stuck, 403);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    advanceClock(DEPLOY_TOKEN_DELETE_RETRY_MS + 1000);
    await alarmNow();
    expect(cloudflare.tokens.has(later)).toBe(false);
    expect(cloudflare.tokens.has(stuck)).toBe(true);
    expect(cloudflare.tokens.has(live.tokenId)).toBe(true);
    const sweep = await sweepState();
    expect(sweep.page).toBeNull();
    expect(sweep.next_sweep_at).toBeGreaterThan(Date.now() + 23 * 3600_000);
    // The stuck orphan was tried again by id after its wait, and audited once.
    expect(cloudflare.deletes().filter(call => call.path.endsWith(`/${stuck}`))).toHaveLength(2);
    const swept = (await deployTokenEvents('reaped')).map(event => [
      event.data.attributes.tokenId,
      event.data.attributes.result,
    ]);
    expect(swept).toEqual([
      [stuck, 'delete_failed'],
      [later, 'deleted'],
    ]);
  });

  it('tries a stuck orphan again by id after a wait that doubles up to a day, and audits its failure once', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const stuck = '1'.repeat(32);
    cloudflare.tokens.set(stuck, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: cloudflareIso(Date.now() - 60_000),
    });
    // A 5xx that never clears.
    cloudflare.deleteStatusFor.set(stuck, 503);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    const stuckDeletes = () =>
      cloudflare.deletes().filter(call => call.path.endsWith(`/${stuck}`)).length;
    const waits: number[] = [];
    for (let failures = 1; failures <= 14; failures += 1) {
      const [retry] = await sweepRetries();
      expect(retry).toMatchObject({ token_id: stuck, attempts: failures, failure_audited: 1 });
      waits.push(retry.retry_at - Date.now());
      expect(await currentAlarm()).toBeLessThanOrEqual(retry.retry_at);
      // Not before its retry time, and the daily sweeps pass it over.
      advanceClock(retry.retry_at - Date.now() - 1000);
      await alarmNow();
      expect(stuckDeletes()).toBe(failures);
      advanceClock(1000);
      await alarmNow();
      expect(stuckDeletes()).toBe(failures + 1);
    }
    expect(waits).toEqual(
      Array.from({ length: 14 }, (_, index) =>
        Math.min(DEPLOY_TOKEN_SWEEP_INTERVAL_MS, DEPLOY_TOKEN_DELETE_RETRY_MS * 2 ** index)
      )
    );
    const stuckResults = async () =>
      (await deployTokenEvents('reaped'))
        .filter(event => event.data.attributes.tokenId === stuck)
        .map(event => event.data.attributes.result);
    expect(await stuckResults()).toEqual(['delete_failed']);

    // Cloudflare takes it at last: one more row, and it leaves the retry table.
    cloudflare.deleteStatusFor.delete(stuck);
    const [last] = await sweepRetries();
    advanceClock(last.retry_at - Date.now());
    await alarmNow();
    expect(cloudflare.tokens.has(stuck)).toBe(false);
    expect(await sweepRetries()).toEqual([]);
    expect(await stuckResults()).toEqual(['delete_failed', 'deleted']);
  });

  it('stops the sweep after a 429 or a 401 on an orphan, as before, and adds no wait of the token’s own', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const past = cloudflareIso(Date.now() - 60_000);
    const first = '1'.repeat(32);
    const second = '2'.repeat(32);
    cloudflare.tokens.set(first, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    cloudflare.tokens.set(second, {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: past,
    });
    // A 429 without Retry-After still asks STS to wait.
    cloudflare.deleteStatusFor.set(first, 429);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    const deleted = () => cloudflare.deletes().map(call => call.path.split('/').pop());
    expect(deleted()).toEqual([first]);
    expect(await sweepRetries()).toEqual([
      expect.objectContaining({ token_id: first, attempts: 0 }),
    ]);
    const waiting = await sweepState();
    expect(waiting.page).toBe(1);
    expect(waiting.next_sweep_at).toBeGreaterThanOrEqual(Date.now() + 60_000);

    // After the wait, a 401 on the retry starts the credential hold and stops the alarm's calls.
    cloudflare.deleteStatusFor.set(first, 401);
    advanceClock(61_000);
    await alarmNow();
    expect(deleted()).toEqual([first, first]);
    expect(await credentialHold()).toBeDefined();
    expect(await sweepRetries()).toEqual([
      expect.objectContaining({ token_id: first, attempts: 0 }),
    ]);
    expect(cloudflare.tokens.has(second)).toBe(true);
    expect((await deployTokenEvents('reaped')).map(event => event.data.attributes.result)).toEqual([
      'delete_failed',
    ]);
  });

  it('ends a creation an earlier instance left pending, audits it, and brings the sweep forward', async () => {
    installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const deadline = Date.now() - 1000;
    await sqlInObject(
      `INSERT INTO deploy_token (slot, workload, caller, run_id, permission_set, state, created_at, expires_at, intended_scripts, intended_routes, zones) VALUES (41, 'ci-deploy-bouncer', '${JSON.stringify(CALLER)}', '1', 'bouncer-deploy', 'pending', ${deadline - 30_000}, ${deadline}, '["bouncer"]', '[]', '[]')`
    );
    await alarmNow();
    const state = await runInDurableObject(
      getDeployTokenStub(env, config),
      (_instance, storage) => ({
        row: storage.storage.sql
          .exec<{ state: string; outcome_unknown: number }>(
            'SELECT state, outcome_unknown FROM deploy_token WHERE slot = 41'
          )
          .one(),
        sweep: storage.storage.sql
          .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
          .one(),
      })
    );
    expect(state.row).toEqual({ state: 'failed', outcome_unknown: 1 });
    // Such a token expires at most 1 hour after the budget ended; the sweep comes 2 minutes later.
    expect(state.sweep.next_sweep_at).toBe(deadline + 3600_000 + 120_000);
    const failed = await deployTokenEvents('mint_failed');
    expect(failed.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        outcome: 'unknown',
        slot: 41,
        tokenName: 'sts-development-ci-deploy-bouncer-1-41',
        workload: 'ci-deploy-bouncer',
      }),
    ]);
  });
});

describe('window check', () => {
  it('runs about 2 minutes after a revoke and audits a Worker its intendedScripts does not name, once', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = Date.now();
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    const revokedAt = Date.now();
    cloudflare.scripts.push(
      { id: 'bouncer', modified_on: cloudflareIso(revokedAt) },
      { id: 'evil-worker', modified_on: cloudflareIso(revokedAt) },
      { id: 'old-worker', modified_on: cloudflareIso(before - 10 * 60_000) }
    );
    // The window has not closed yet; the alarm comes back when it has, not a day later.
    await alarmNow();
    expect(cloudflare.scriptLists()).toEqual([]);
    expect(await currentAlarm()).toBeLessThanOrEqual(revokedAt + 2 * 60_000 + 1000);

    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);
    expect(cloudflare.scriptLists()[0].authorization).toBe(`Bearer ${MINTING_CREDENTIAL}`);
    expect(cloudflare.routeLists().map(call => [call.path, call.authorization])).toEqual([
      [`/zones/${ZONE_ID}/workers/routes`, `Bearer ${MINTING_CREDENTIAL}`],
    ]);
    const flagged = await deployTokenEvents('unexpected_script');
    expect(flagged.map(event => event.data.attributes)).toEqual([
      {
        environment: 'development',
        provider: 'cloudflare',
        script: 'evil-worker',
        modifiedAt: expect.any(String),
        tokenIds: [token.tokenId],
        workloads: ['ci-deploy-bouncer'],
        runIds: ['9001'],
        intendedScripts: ['bouncer', 'bouncer-watch'],
        unexpectedInCheck: 1,
      },
    ]);
    // The window is checked: later alarms list nothing and write no second row.
    advanceClock(60 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(1);
  });

  it('checks no window still open, and writes a bounded number of rows per check', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    for (let index = 0; index < 25; index += 1) {
      cloudflare.scripts.push({ id: `stray-${index}`, modified_on: cloudflareIso(Date.now()) });
    }
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toEqual([]);

    expect((await revoke(token.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = await deployTokenEvents('unexpected_script');
    expect(flagged).toHaveLength(DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK);
    expect(flagged.every(event => event.data.attributes.unexpectedInCheck === 25)).toBe(true);
  });

  it('reports a change inside two windows once, at the check of the first window to close', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = issued((await mint()).result);
    const second = issued((await mint()).result);
    cloudflare.scripts.push({ id: 'evil-worker', modified_on: cloudflareIso(Date.now()) });
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = await deployTokenEvents('unexpected_script');
    expect(flagged.map(event => [...(event.data.attributes.tokenIds as string[])].sort())).toEqual([
      [first.tokenId, second.tokenId].sort(),
    ]);

    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(2);
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(1);
  });

  it('leaves the window unchecked when the script list drops unreadable scripts', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    cloudflare.scripts.push(
      { id: 'no-time' },
      { modified_on: cloudflareIso(Date.now()) },
      { id: 'bouncer', modified_on: cloudflareIso(Date.now()) }
    );
    advanceClock(3 * 60_000);
    await alarmNow();
    // An incomplete list is no check: the window stays open for a later complete list.
    expect(await windowCheckOf(token.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 1,
    });
    cloudflare.scripts.length = 0;
    cloudflare.scripts.push({ id: 'bouncer', modified_on: cloudflareIso(Date.now()) });
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1000);
    await alarmNow();
    expect((await windowCheckOf(token.tokenId))?.window_check).toBe('checked');
  });

  it('audits a route that points at a script no token of its zone intended, against the previous list', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-site', pattern: 'www.example.invalid/*', script: 'site-worker' },
      { id: 'route-off', pattern: 'off.example.invalid/*' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    // No earlier list of the zone: every route outside the intended scripts counts, once —
    // including the route that runs no Worker, which no token intended either.
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes)
    ).toEqual([
      expect.objectContaining({
        routeId: 'route-off',
        removed: false,
        firstListOfZone: true,
        tokenIds: [first.tokenId],
      }),
      expect.objectContaining({
        routeId: 'route-site',
        script: 'site-worker',
        firstListOfZone: true,
        tokenIds: [first.tokenId],
      }),
    ]);

    // The next deploy repoints a route it does not own and adds one it intends.
    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'evil-worker' },
      { id: 'route-site', pattern: 'www.example.invalid/*', script: 'site-worker' },
      { id: 'route-watch', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    // The repointed route and the removed `route-off` both count in this check.
    expect(flagged).toHaveLength(4);
    expect(flagged[2]).toEqual(
      expect.objectContaining({
        routeId: 'route-off',
        removed: true,
        firstListOfZone: false,
        tokenIds: [second.tokenId],
        unexpectedInCheck: 2,
      })
    );
    expect(flagged[3]).toEqual({
      environment: 'development',
      provider: 'cloudflare',
      zone: ZONE_ID,
      routeId: 'route-own',
      pattern: 'bouncer.example.invalid/*',
      script: 'evil-worker',
      previousScript: 'bouncer',
      firstListOfZone: false,
      tokenIds: [second.tokenId],
      workloads: ['ci-deploy-bouncer'],
      runIds: ['9001'],
      intendedScripts: ['bouncer', 'bouncer-watch'],
      unexpectedInCheck: 2,
    });
  });

  it('audits a route whose pattern changed or appeared outside intendedRoutes, even to an intended Worker', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_route')).toEqual([]);

    // The next deploy widens its own route and adds one for another host, both to `bouncer`.
    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: '*.example.invalid/*', script: 'bouncer' },
      { id: 'route-new', pattern: 'admin.example.invalid/*', script: 'bouncer' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    expect(flagged.map(route => [route.routeId, route.pattern, route.script]).sort()).toEqual([
      ['route-new', 'admin.example.invalid/*', 'bouncer'],
      ['route-own', '*.example.invalid/*', 'bouncer'],
    ]);
  });

  it('audits a route that sends one token’s intended pattern to another token’s intended Worker', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = bouncerGrant();
    const stub = getDeployTokenStub(env, config);
    const tokenIds = await runInDurableObject(stub, async instance => {
      const ids: string[] = [];
      for (const name of ['alpha', 'beta']) {
        const tweaked = {
          ...grant,
          intendedScripts: [name],
          intendedRoutes: [`${name}.example.invalid/*`],
          intendedRoutesByScript: { [name]: [`${name}.example.invalid/*`] },
        };
        DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
        const minted = await instance.mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: tweaked,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
        ids.push(minted.tokenId);
      }
      DeployTokenDO.policyIndexOverride = authority.policies;
      return ids;
    });
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-beta', pattern: 'beta.example.invalid/*', script: 'beta' },
      { id: 'route-crossed', pattern: 'alpha.example.invalid/*', script: 'beta' },
    ]);
    await runInDurableObject(stub, async instance => {
      for (const tokenId of tokenIds) {
        await instance.revoke({ environment: 'development', caller: CALLER, tokenId });
      }
    });
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-crossed']);
  });

  it('audits taking over another service’s or a scriptless route to an intended pair, but not an intended pair-to-pair move or a new intended route', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-other', pattern: 'www.example.invalid/*', script: 'site-worker' },
      { id: 'route-off', pattern: 'off.example.invalid/*' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-off', 'route-other']);

    // The next deploy points two routes it does not own at intended (script, pattern) pairs,
    // moves its own route between two intended pairs, and adds a new intended route.
    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
      { id: 'route-other', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-off', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
      { id: 'route-new', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    expect(flagged.slice(2)).toEqual([
      expect.objectContaining({
        routeId: 'route-off',
        pattern: 'watch.example.invalid/*',
        script: 'bouncer-watch',
        tokenIds: [second.tokenId],
      }),
      expect.objectContaining({
        routeId: 'route-other',
        pattern: 'bouncer.example.invalid/*',
        script: 'bouncer',
        previousScript: 'site-worker',
        tokenIds: [second.tokenId],
      }),
    ]);
  });

  it('audits crossing two live tokens’ grants to update a route to an intended pair', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-alpha', pattern: 'alpha.example.invalid/*', script: 'alpha' },
      { id: 'route-beta', pattern: 'beta.example.invalid/*', script: 'beta' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();

    const grant = bouncerGrant();
    const stub = getDeployTokenStub(env, config);
    const tokenIds = await runInDurableObject(stub, async instance => {
      const ids: string[] = [];
      for (const name of ['alpha', 'beta']) {
        const tweaked = {
          ...grant,
          intendedScripts: [name],
          intendedRoutes: [`${name}.example.invalid/*`],
          intendedRoutesByScript: { [name]: [`${name}.example.invalid/*`] },
        };
        DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
        const minted = await instance.mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: tweaked,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
        ids.push(minted.tokenId);
      }
      DeployTokenDO.policyIndexOverride = authority.policies;
      return ids;
    });
    // Alpha intends the new pair and beta the prior one, but no single token intends both.
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-alpha', pattern: 'alpha.example.invalid/*', script: 'alpha' },
      { id: 'route-beta', pattern: 'alpha.example.invalid/*', script: 'alpha' },
    ]);
    await runInDurableObject(stub, async instance => {
      for (const tokenId of tokenIds) {
        await instance.revoke({ environment: 'development', caller: CALLER, tokenId });
      }
    });
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    expect(flagged.slice(2)).toEqual([
      expect.objectContaining({
        routeId: 'route-beta',
        pattern: 'alpha.example.invalid/*',
        script: 'alpha',
        previousScript: 'beta',
      }),
    ]);
  });

  it('audits clearing a route’s script to null while changing its pattern, but not at the same pattern', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-watch', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_route')).toEqual([]);

    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'www.example.invalid/*' },
      // Clearing script at the same pattern is a legitimate teardown of the token's own route.
      { id: 'route-watch', pattern: 'watch.example.invalid/*' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes)
    ).toEqual([
      expect.objectContaining({
        routeId: 'route-own',
        pattern: 'www.example.invalid/*',
        previousScript: 'bouncer',
        tokenIds: [second.tokenId],
      }),
    ]);
  });

  it('writes a bounded number of route rows per check, and fails a check on a zone with too many routes', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strays = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }));
    cloudflare.routes.set(ZONE_ID, strays(25));
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = await deployTokenEvents('unexpected_route');
    expect(flagged).toHaveLength(DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK);
    expect(flagged.every(event => event.data.attributes.unexpectedInCheck === 25)).toBe(true);
    // The remaining evidence is paged on the retry instead of dropped with the baseline.
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_route')).toHaveLength(25);
    expect((await windowCheckOf(first.tokenId))?.window_check).toBe('checked');

    cloudflare.routes.set(ZONE_ID, strays(DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX + 1));
    const second = issued((await mint()).result);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(second.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 1,
    });
    expect(await deployTokenEvents('unexpected_route')).toHaveLength(25);
  });

  it('pages route evidence past the failure bound without failing the window or backing off', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // 85 unexpected routes = 5 pages at 20 rows: more than 3 attempts x 20 rows, so counting
    // paging as failure would mark the window failed before the evidence ran out.
    const total = 4 * DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK + 5;
    cloudflare.routes.set(
      ZONE_ID,
      Array.from({ length: total }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }))
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });
    // Each follow-up is prompt (1s), never the exponential failure retry.
    for (let page = 1; page < 5; page += 1) {
      advanceClock(1_000);
      await alarmNow();
      expect((await deployTokenEvents('unexpected_route')).length).toBeLessThanOrEqual(total);
    }
    expect(await deployTokenEvents('unexpected_route')).toHaveLength(total);
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: 'checked',
      window_check_attempts: 0,
    });
    expect(await deployTokenEvents('script_check_failed')).toEqual([]);
  });

  it('stores a fixed-length route-evidence hash that changes when a tuple pattern changes', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strays = (pattern: string) =>
      Array.from({ length: 25 }, (_, index) => ({
        id: `stray-${index}`,
        pattern: index === 24 ? pattern : `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }));
    cloudflare.routes.set(ZONE_ID, strays('first.example.invalid/*'));
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const before = await routeEvidenceCursor();
    expect(before?.offset).toBe(DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK);
    // A 43-char base64url SHA-256, never the raw joined route list.
    expect(before?.signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(before?.signature).not.toContain('stray-');
    cloudflare.routes.set(ZONE_ID, strays('second.example.invalid/*'));
    advanceClock(1_000);
    await alarmNow();
    const after = await routeEvidenceCursor();
    expect(after?.signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(after?.signature).not.toBe(before?.signature);
    expect(after?.resets).toBe(1);
    expect(after?.offset).toBe(DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK);
  });

  it('pages excess unexpected script and custom-domain evidence across retries without dropping entries', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = issued((await mint()).result);
    const modifiedAt = new Date(Date.now() + 1_000).toISOString();
    const totalScripts = DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK + 4;
    for (let index = 0; index < totalScripts; index += 1) {
      cloudflare.scripts.push({
        id: `stray-script-${String(index).padStart(2, '0')}`,
        modified_on: modifiedAt,
      });
    }
    const totalDomains = DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK + 3;
    for (let index = 0; index < totalDomains; index += 1) {
      cloudflare.domains.push({
        id: `dom-${index}`,
        hostname: `stray-${String(index).padStart(2, '0')}.example.invalid`,
        service: `stray-svc-${index}`,
      });
    }
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);

    // Page 1: scripts page 1 (incomplete) -> window stays unchecked, no domain events yet.
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(
      DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK
    );
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });

    // Page 2: remaining scripts finish, domains page 1 runs (incomplete).
    advanceClock(1_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(totalScripts);
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(
      DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK
    );
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });

    // Page 3: remaining domains finish without duplicating script rows, window marks checked.
    advanceClock(1_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(totalScripts);
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(totalDomains);
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: 'checked',
      window_check_attempts: 0,
    });
  });

  it('coalesces concurrent alarm calls and does not start a global credential hold on a zone route 403', async () => {
    installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    let routeFetches = 0;
    const gate = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(`/zones/${ZONE_ID}/workers/routes`)) {
        routeFetches += 1;
        await gate.promise;
        return Response.json({ success: false }, { status: 403 });
      }
      return await originalFetch(input, init);
    });
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    const stub = getDeployTokenStub(env, config);
    const concurrent = runInDurableObject(stub, async instance => {
      const a = instance.alarm();
      const b = instance.alarm();
      gate.resolve();
      await Promise.all([a, b]);
    });
    await concurrent;
    expect(routeFetches).toBe(1);
    expect(await credentialHold()).toBeUndefined();
  });

  it('serializes each route-evidence tuple once when sorting and hashing the cursor', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const total = 60;
    cloudflare.routes.set(
      ZONE_ID,
      Array.from({ length: total }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }))
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    let tupleSerializations = 0;
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      await alarmNow();
      tupleSerializations = stringify.mock.calls.filter(
        ([value]) =>
          Array.isArray(value) &&
          value.length === 12 &&
          value[0] === ZONE_ID &&
          typeof value[1] === 'string' &&
          value[1].startsWith('stray-')
      ).length;
    } finally {
      stringify.mockRestore();
    }
    expect(await routeEvidenceCursor()).toMatchObject({
      offset: DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
    });
    expect(tupleSerializations).toBe(total);
  });

  it('clears the route-evidence cursor when a window check fails terminally', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(
      ZONE_ID,
      Array.from({ length: 25 }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }))
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await routeEvidenceCursor()).toBeDefined();
    cloudflare.setRoutesStatus(403);
    advanceClock(1_000);
    await alarmNow();
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    advanceClock(2 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    expect((await deployTokenEvents('script_check_failed')).length).toBeGreaterThanOrEqual(1);
    expect(await routeEvidenceCursor()).toBeUndefined();
  });

  it('bounds route-evidence churn resets instead of livelocking on 1s retries', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strays = (pattern: string) =>
      Array.from({ length: 25 }, (_, index) => ({
        id: `stray-${index}`,
        pattern: index === 24 ? pattern : `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }));
    cloudflare.routes.set(ZONE_ID, strays('churn-0.example.invalid/*'));
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await routeEvidenceCursor()).toBeDefined();
    for (let churn = 1; churn <= DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS; churn += 1) {
      cloudflare.routes.set(ZONE_ID, strays(`churn-${churn}.example.invalid/*`));
      advanceClock(1_000);
      await alarmNow();
    }
    // The churn spent a window-check attempt and cleared the cursor; the backoff retry,
    // not a 1s paging retry, is now the only way forward, so the batch cannot spin.
    expect(await routeEvidenceCursor()).toBeUndefined();
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 1,
    });
    const flagged = (await deployTokenEvents('unexpected_route')).length;
    advanceClock(1_000);
    await alarmNow();
    expect((await deployTokenEvents('unexpected_route')).length).toBe(flagged);
    expect((await windowCheckOf(first.tokenId))?.window_check_attempts).toBe(1);
  });

  it('lists at most 8 zones per check and leaves the windows with further zones for the next alarm', async () => {
    const cloudflare = installFakes(github);
    const zoneIds = MORE_ZONES;
    const stub = getDeployTokenStub(env, config);
    const tokenIds: string[] = [];
    for (const zones of [zoneIds.slice(0, 4), zoneIds.slice(4, 8), zoneIds.slice(8)]) {
      const zoned = { ...bouncerGrant(), zones, maxActive: 3, maxPerHour: 12 };
      DeployTokenDO.policyIndexOverride = grantIndex(zoned);
      const minted = await stub.mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          CALLER.workload
        ),
        caller: CALLER,
        grant: zoned,
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      tokenIds.push(minted.tokenId);
    }
    DeployTokenDO.policyIndexOverride = authority.policies;
    for (const tokenId of tokenIds) {
      expect(await stub.revoke({ environment: 'development', caller: CALLER, tokenId })).toEqual({
        status: 'revoked',
      });
    }
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.routeLists()).toHaveLength(DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK);
    expect(await windowCheckOf(tokenIds[2])).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });
    await alarmNow();
    expect(cloudflare.routeLists()).toHaveLength(9);
    expect(cloudflare.scriptLists()).toHaveLength(2);
    expect(await windowCheckOf(tokenIds[2])).toMatchObject({ window_check: 'checked' });
  });

  it('tries a failed check again later, gives up after 3 failures with script_check_failed, and stops holding the row', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    cloudflare.setScriptsStatus(503);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);
    // Not again before its retry time.
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);

    // A day later the row is past retention, but an owed check keeps it.
    advanceClock(DEPLOY_TOKEN_ROW_RETENTION_MS);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(2);
    expect(await windowCheckOf(token.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 2,
    });
    expect(await deployTokenEvents('script_check_failed')).toEqual([]);

    advanceClock(2 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(3);
    const failed = await deployTokenEvents('script_check_failed');
    expect(failed.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        workload: 'ci-deploy-bouncer',
        provider: 'cloudflare',
        permissionSet: 'bouncer-deploy',
        tokenId: token.tokenId,
        attempts: 3,
        reason: 'cloudflare script list failed with status 503',
        runId: '9001',
      }),
    ]);
    // Given up: the prune of that alarm removed the row, and no further list follows.
    expect(await windowCheckOf(token.tokenId)).toBeUndefined();
    advanceClock(4 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(3);
  });

  it('names the refused zone in a failed route list', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    cloudflare.setRoutesStatus(403);
    advanceClock(3 * 60_000);
    await alarmNow();
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    advanceClock(2 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    const failed = await deployTokenEvents('script_check_failed');
    expect(failed.map(event => event.data.attributes.reason)).toEqual([
      `cloudflare route list for zone ${ZONE_ID} failed with status 403`,
    ]);
  });

  it('audits every unexpected Worker of the account alike, with no environment label', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    const modifiedAt = Date.now();
    cloudflare.scripts.push(
      { id: 'notifications-preview', modified_on: cloudflareIso(modifiedAt) },
      { id: 'notifications', modified_on: cloudflareIso(modifiedAt) }
    );
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_script'))
      .map(event => event.data.attributes)
      .sort((left, right) => String(left.script).localeCompare(String(right.script)));
    expect(flagged.map(attributes => attributes.script)).toEqual([
      'notifications',
      'notifications-preview',
    ]);
    for (const attributes of flagged) expect(attributes).not.toHaveProperty('scriptEnvironment');
  });

  it('hashes which script a route belongs to, not the order of the mapping', async () => {
    const name = 'ci-deploy-bouncer';
    const source = deployPolicy(name, 'acme/bouncer', DEPLOY_WORKFLOW, ['321', '654']);
    const hash = (yaml: string) =>
      loadPolicies({ [`${name}.yaml`]: yaml }, { cloudflareDeployPins: TEST_PINS }).hash(
        'development'
      );
    const bouncer = "      bouncer: ['bouncer.example.invalid/*']";
    const watch = "      bouncer-watch: ['watch.example.invalid/*']";
    expect(await hash(source.replace(`${bouncer}\n${watch}`, `${watch}\n${bouncer}`))).toBe(
      await hash(source)
    );
    expect(
      await hash(
        source.replace(
          `${bouncer}\n${watch}`,
          `${bouncer.replace('bouncer.example', 'watch.example')}\n${watch.replace('watch.example', 'bouncer.example')}`
        )
      )
    ).not.toBe(await hash(source));
  });

  it('audits Custom Domains added, repointed or removed since the previous list, and only warns when the list is refused', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    cloudflare.domains.push(
      { id: 'domain-own', hostname: 'bouncer.example.invalid', service: 'bouncer' },
      { id: 'domain-site', hostname: 'www.example.invalid', service: 'site-worker' },
      { id: 'domain-movable', hostname: 'movable.example.invalid', service: 'bouncer' },
      { id: 'domain-old', hostname: 'old.example.invalid', service: 'old-worker' }
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    // No earlier list: every domain outside the intended Workers counts, once.
    expect(
      (await deployTokenEvents('unexpected_domain')).map(event => event.data.attributes)
    ).toEqual([
      expect.objectContaining({ hostname: 'old.example.invalid', firstListOfDomains: true }),
      expect.objectContaining({ hostname: 'www.example.invalid', firstListOfDomains: true }),
    ]);

    // The next deploy repoints a domain, removes one, and adds one to an intended Worker.
    const second = issued((await mint()).result);
    cloudflare.domains.splice(
      0,
      cloudflare.domains.length,
      { id: 'domain-own', hostname: 'bouncer.example.invalid', service: 'evil-worker' },
      { id: 'domain-site', hostname: 'www.example.invalid', service: 'site-worker' },
      { id: 'domain-movable', hostname: 'movable.example.invalid', service: 'bouncer-watch' },
      { id: 'domain-watch', hostname: 'watch.example.invalid', service: 'bouncer-watch' }
    );
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_domain')).map(
      event => event.data.attributes
    );
    expect(flagged.slice(2)).toEqual([
      expect.objectContaining({
        hostname: 'bouncer.example.invalid',
        service: 'evil-worker',
        previousService: 'bouncer',
        firstListOfDomains: false,
        // Only the token live since the previous list, not the one checked before it.
        tokenIds: [second.tokenId],
      }),
      expect.objectContaining({
        hostname: 'old.example.invalid',
        removed: true,
        previousService: 'old-worker',
        tokenIds: [second.tokenId],
      }),
    ]);
    expect(flagged[3]).not.toHaveProperty('service');

    // A refused domain list leaves the script and route check whole: the window is checked, no
    // credential hold starts, and the next list still compares against the last good one.
    const third = issued((await mint()).result);
    cloudflare.setDomainsStatus(403);
    expect((await revoke(third.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(third.tokenId)).toMatchObject({ window_check: 'checked' });
    expect(await credentialHold()).toBeUndefined();
    expect(await deployTokenEvents('script_check_failed')).toEqual([]);
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(4);
    expect(warn).toHaveBeenCalledWith(
      'sts: deploy token window check skipped Custom Domains',
      expect.anything()
    );

    // Once Custom Domains recovers, the next list still compares against the last good snapshot
    // (not treated as a first list).
    cloudflare.setDomainsStatus(200);
    const target = cloudflare.domains.find(d => d.hostname === 'bouncer.example.invalid');
    if (target === undefined) throw new Error('missing domain fixture');
    target.service = 'bouncer';
    const fourth = issued((await mint()).result);
    expect((await revoke(fourth.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const recovered = (await deployTokenEvents('unexpected_domain')).map(
      event => event.data.attributes
    );
    expect(recovered).toHaveLength(5);
    expect(recovered[4]).toMatchObject({
      hostname: 'bouncer.example.invalid',
      service: 'bouncer',
      previousService: 'evil-worker',
      firstListOfDomains: false,
      tokenIds: [third.tokenId, fourth.tokenId],
    });

    // An unchanged domain list stays quiet and keeps comparing against the same snapshot.
    advanceClock(3600_000 + 1000);
    const fifth = issued((await mint()).result);
    expect((await revoke(fifth.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(5);
  });

  it('builds the live-window service index only when a Custom Domain changed', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const intended = Array.from({ length: 64 }, (_, index) => `svc-${String(index)}`);
    const grant: CloudflareDeployGrant = { ...bouncerGrant(), intendedScripts: intended };
    DeployTokenDO.policyIndexOverride = grantIndex(grant);
    const stub = getDeployTokenStub(env, config);
    try {
      const policyIdentityDigest = await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      );
      cloudflare.domains.push({
        id: 'domain-own',
        hostname: 'bouncer.example.invalid',
        service: intended[0],
      });
      const mintToken = async () => {
        const minted = await stub.mint({
          environment: 'development',
          policyIdentityDigest,
          caller: CALLER,
          grant,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
        return minted;
      };
      const first = await mintToken();
      expect(
        await stub.revoke({ environment: 'development', caller: CALLER, tokenId: first.tokenId })
      ).toEqual({ status: 'revoked' });
      advanceClock(3 * 60_000);
      // The first list stores the snapshot every later list compares against.
      await alarmNow();
      expect(await deployTokenEvents('unexpected_domain')).toEqual([]);

      const second = await mintToken();
      expect(
        await stub.revoke({ environment: 'development', caller: CALLER, tokenId: second.tokenId })
      ).toEqual({ status: 'revoked' });
      advanceClock(3 * 60_000);
      const setAdd = vi.spyOn(Set.prototype, 'add');
      try {
        await alarmNow();
        // The unchanged list scans no window: only each live window's own intended, route and
        // zone sets are built, not the k² co-intended pairs an eager index would add.
        expect(setAdd.mock.calls.length).toBeLessThan(1000);
      } finally {
        setAdd.mockRestore();
      }
      expect(await deployTokenEvents('unexpected_domain')).toEqual([]);
      expect(await windowCheckOf(second.tokenId)).toMatchObject({ window_check: 'checked' });
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('audits a Worker deleted since the previous complete script list, but not from a list that dropped scripts', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const old = cloudflareIso(Date.now() - 10 * 60_000);
    cloudflare.scripts.push(
      { id: 'bouncer', modified_on: old },
      { id: 'bouncer-watch', modified_on: old },
      { id: 'stale-worker', modified_on: old }
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toEqual([]);

    // Two Workers are gone, but the list dropped an unreadable script: no deletion is reported,
    // and the complete list before it stays the baseline.
    const second = issued((await mint()).result);
    cloudflare.scripts.splice(
      0,
      cloudflare.scripts.length,
      { id: 'bouncer', modified_on: old },
      { modified_on: old }
    );
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toEqual([]);

    // A complete list: the deleted Worker no token intended counts; the intended one does not.
    const third = issued((await mint()).result);
    cloudflare.scripts.splice(0, cloudflare.scripts.length, { id: 'bouncer', modified_on: old });
    expect((await revoke(third.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_script')).map(
      event => event.data.attributes
    );
    expect(flagged).toEqual([
      expect.objectContaining({
        script: 'stale-worker',
        // The tokens live since the baseline list, not the one checked before it.
        tokenIds: [second.tokenId, third.tokenId],
        unexpectedInCheck: 1,
      }),
    ]);
  });

  it('expects a route only for its own (script, pattern) tuple, reads a Worker named like an Object member safely, and drops the tuples with the row', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tweaked: CloudflareDeployGrant = {
      ...bouncerGrant(),
      intendedScripts: ['constructor', 'beta'],
      intendedRoutes: ['alpha.example.invalid/*', 'beta.example.invalid/*'],
      intendedRoutesByScript: {
        constructor: ['alpha.example.invalid/*'],
        beta: ['beta.example.invalid/*'],
      },
    };
    const stub = getDeployTokenStub(env, config);
    DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
    const minted = await stub.mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      ),
      caller: CALLER,
      grant: tweaked,
      requestedAt: Date.now(),
    });
    DeployTokenDO.policyIndexOverride = authority.policies;
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    const legacySidecars = async () =>
      await runInDurableObject(stub, (_instance, state) => {
        const entries = [
          'slot_routes_by_script:',
          'slot_grant_fingerprint:',
          'slot_identity_digest:',
        ].flatMap(prefix => [...state.storage.kv.list({ prefix })]);
        return Object.fromEntries(entries);
      });
    const metadata = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          slot: number;
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT slot, intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${minted.tokenId}'`
        )
        .one();
      return row;
    });
    expect(metadata.intended_routes_by_script).toBe(
      JSON.stringify({
        constructor: ['alpha.example.invalid/*'],
        beta: ['beta.example.invalid/*'],
      })
    );
    expect(metadata.grant_fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(metadata.policy_identity_digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Mint writes no legacy KV sidecars: the SQLite row is the sole source of truth.
    expect(await legacySidecars()).toEqual({});
    // A row minted before the SQLite columns reads its tuples from the legacy KV sidecar, which
    // the alarm migrates into the row and drains before the window check.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL WHERE token_id = '${minted.tokenId}'`
      );
      state.storage.kv.put(
        `slot_routes_by_script:${metadata.slot}`,
        JSON.parse(metadata.intended_routes_by_script ?? '{}')
      );
    });

    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-beta', pattern: 'beta.example.invalid/*', script: 'beta' },
      { id: 'route-constructor', pattern: 'alpha.example.invalid/*', script: 'constructor' },
      // Both halves are intended, but not as one tuple.
      { id: 'route-crossed', pattern: 'alpha.example.invalid/*', script: 'beta' },
      { id: 'route-proto', pattern: 'proto.example.invalid/*', script: '__proto__' },
    ]);
    expect(
      await stub.revoke({ environment: 'development', caller: CALLER, tokenId: minted.tokenId })
    ).toEqual({ status: 'revoked' });
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(minted.tokenId)).toMatchObject({ window_check: 'checked' });
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-crossed', 'route-proto']);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ intended_routes_by_script: string | null }>(
            `SELECT intended_routes_by_script FROM deploy_token WHERE token_id = '${minted.tokenId}'`
          )
          .one()
      )
    ).toEqual({ intended_routes_by_script: metadata.intended_routes_by_script });
    expect(await legacySidecars()).toEqual({});

    // The retention prune removes the row, and its tuples with it.
    advanceClock(DEPLOY_TOKEN_ROW_RETENTION_MS + 60_000);
    await alarmNow();
    expect(await windowCheckOf(minted.tokenId)).toBeUndefined();
    expect(await legacySidecars()).toEqual({});
  });

  it('migrates NULL metadata from legacy KV sidecars and drains migrated, redundant, orphaned, and invalid keys', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = getDeployTokenStub(env, config);
    const token = issued((await mint()).result);
    const legacy = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          slot: number;
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT slot, intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL, grant_fingerprint = NULL, policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_routes_by_script:${row.slot}`, {
        bouncer: ['bouncer.example.invalid/*'],
      });
      state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, row.grant_fingerprint);
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, row.policy_identity_digest);
      // Orphaned rows, malformed keys, and non-string values are drained without migrating.
      state.storage.kv.put('slot_grant_fingerprint:999999', 'orphan');
      state.storage.kv.put('slot_grant_fingerprint:not-a-slot', 'invalid-key');
      state.storage.kv.put('slot_identity_digest:999999', 42);
      state.storage.kv.put('slot_routes_by_script:999999', { not: 'valid-routes' });
      return row;
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      expect(row).toEqual({
        intended_routes_by_script: JSON.stringify({ bouncer: ['bouncer.example.invalid/*'] }),
        grant_fingerprint: legacy.grant_fingerprint,
        policy_identity_digest: legacy.policy_identity_digest,
      });
      const entries = [
        'slot_routes_by_script:',
        'slot_grant_fingerprint:',
        'slot_identity_digest:',
      ].flatMap(prefix => [...state.storage.kv.list({ prefix })]);
      expect(entries).toEqual([]);
    });
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);

    // An unusable value for a NULL column fails closed: the row is not grandfathered, so the
    // mismatching sentinel revokes its token.
    await runInDurableObject(stub, (_instance, state) => {
      const { slot } = state.storage.sql
        .exec<{ slot: number }>(`SELECT slot FROM deploy_token WHERE token_id = '${token.tokenId}'`)
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET grant_fingerprint = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_grant_fingerprint:${slot}`, 42);
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      const { grant_fingerprint } = state.storage.sql
        .exec<{ grant_fingerprint: string | null }>(
          `SELECT grant_fingerprint FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      expect(grant_fingerprint).not.toBeNull();
      expect([...state.storage.kv.list({ prefix: 'slot_grant_fingerprint:' })]).toEqual([]);
    });
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
  });

  it('fails closed on a malformed legacy routes sidecar instead of widening route expectations', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tweaked: CloudflareDeployGrant = {
      ...bouncerGrant(),
      intendedScripts: ['alpha', 'beta'],
      intendedRoutes: ['alpha.example.invalid/*', 'beta.example.invalid/*'],
      intendedRoutesByScript: {
        alpha: ['alpha.example.invalid/*'],
        beta: ['beta.example.invalid/*'],
      },
    };
    const stub = getDeployTokenStub(env, config);
    DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
    const minted = await stub.mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      ),
      caller: CALLER,
      grant: tweaked,
      requestedAt: Date.now(),
    });
    DeployTokenDO.policyIndexOverride = authority.policies;
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    await runInDurableObject(stub, (_instance, state) => {
      const { slot } = state.storage.sql
        .exec<{ slot: number }>(
          `SELECT slot FROM deploy_token WHERE token_id = '${minted.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL WHERE token_id = '${minted.tokenId}'`
      );
      state.storage.kv.put(`slot_routes_by_script:${slot}`, '{not json');
    });
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-intended', pattern: 'alpha.example.invalid/*', script: 'alpha' },
    ]);
    expect(
      await stub.revoke({ environment: 'development', caller: CALLER, tokenId: minted.tokenId })
    ).toEqual({ status: 'revoked' });
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-intended']);
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{ intended_routes_by_script: string | null }>(
          `SELECT intended_routes_by_script FROM deploy_token WHERE token_id = '${minted.tokenId}'`
        )
        .one();
      expect(row.intended_routes_by_script).not.toBeNull();
      expect([...state.storage.kv.list({ prefix: 'slot_routes_by_script:' })]).toEqual([]);
    });
  });

  it('drains legacy sidecar keys past the first kv.list page for every prefix', async () => {
    const cloudflare = installFakes(github);
    const stub = getDeployTokenStub(env, config);
    const token = issued((await mint()).result);
    const legacy = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          slot: number;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT slot, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL, grant_fingerprint = NULL, policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      // Leading-zero suffixes sort before the real positive slot and are invalid slots, so an
      // unpaginated scan stops among them and never reaches the real keys.
      for (let index = 0; index < 1005; index += 1) {
        const suffix = `0${String(index).padStart(4, '0')}`;
        state.storage.kv.put(`slot_routes_by_script:${suffix}`, 'filler');
        state.storage.kv.put(`slot_grant_fingerprint:${suffix}`, 'filler');
        state.storage.kv.put(`slot_identity_digest:${suffix}`, 'filler');
      }
      state.storage.kv.put(`slot_routes_by_script:${row.slot}`, {
        bouncer: ['bouncer.example.invalid/*'],
      });
      state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, row.grant_fingerprint);
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, row.policy_identity_digest);
      return row;
    });
    const listCalls: Array<{ prefix?: string; limit?: number; startAfter?: string }> = [];
    const originalList = await runInDurableObject(stub, (_instance, state) => {
      const orig = state.storage.kv.list.bind(state.storage.kv);
      // Mirror Cloudflare's 1000-entry default page cap when `limit` is omitted.
      (state.storage.kv as { list: typeof orig }).list = ((options?: {
        prefix?: string;
        limit?: number;
        startAfter?: string;
      }) => {
        listCalls.push({
          prefix: options?.prefix,
          limit: options?.limit,
          startAfter: options?.startAfter,
        });
        return orig({ ...options, limit: Math.min(options?.limit ?? 1000, 1000) });
      }) as typeof orig;
      return orig;
    });
    try {
      await runDurableObjectAlarm(stub);
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        (state.storage.kv as { list: typeof originalList }).list = originalList;
      });
    }
    for (const prefix of [
      'slot_routes_by_script:',
      'slot_grant_fingerprint:',
      'slot_identity_digest:',
    ]) {
      const calls = listCalls.filter(call => call.prefix === prefix);
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.every(call => call.limit === 1000)).toBe(true);
      expect(calls[1]?.startAfter).toBeDefined();
    }
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      expect(row).toEqual({
        intended_routes_by_script: JSON.stringify({ bouncer: ['bouncer.example.invalid/*'] }),
        grant_fingerprint: legacy.grant_fingerprint,
        policy_identity_digest: legacy.policy_identity_digest,
      });
      const entries = [
        'slot_routes_by_script:',
        'slot_grant_fingerprint:',
        'slot_identity_digest:',
      ].flatMap(prefix => [...state.storage.kv.list({ prefix })]);
      expect(entries).toEqual([]);
    });
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
  });
});

describe('returned grant check', () => {
  const grant = bouncerGrant();
  const sent = deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS });
  const returned = () =>
    sent.map(policy => ({
      effect: policy.effect,
      permissionGroups: policy.permission_groups.map(group => ({
        id: group.id,
        name: GROUP_NAMES[group.id],
      })),
      resources: { ...policy.resources },
    }));

  it('accepts exactly the grant sent, and refuses an unreadable list', () => {
    expect(returnedGrantProblem(returned(), sent, grant.permissionGroups)).toBeNull();
    expect(returnedGrantProblem(null, sent, grant.permissionGroups)).toMatch('unreadable');
  });

  it('accepts the nested per-Worker resource and refuses the same group widened to the account', () => {
    const scoped = deployTokenPolicies(ACCOUNT_ID, grant, {
      scriptTags: [SCRIPT_TAG],
      pins: TEST_PINS,
    });
    const named = [...grant.permissionGroups, TEST_PINS.perWorkerScriptsGroup];
    const scopedReturned = scoped.map(policy => ({
      effect: policy.effect,
      permissionGroups: policy.permission_groups.map(group => ({
        id: group.id,
        name: GROUP_NAMES[group.id],
      })),
      resources: structuredClone(policy.resources) as Record<
        string,
        string | Record<string, string>
      >,
    }));
    expect(returnedGrantProblem(scopedReturned, scoped, named)).toBeNull();
    const widened = structuredClone(scopedReturned);
    widened[1].resources = { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' };
    expect(returnedGrantProblem(widened, scoped, named)).toMatch('differ');
  });
});

describe('policy', () => {
  const base = {
    workload: 'ci-deploy-x',
    environments: ['production'],
    identity: `
  kind: github-oidc
  repository: acme/x
  repositoryId: '1'
  repositoryOwnerId: '2'
  environment: production
  jobWorkflowRefs: [acme/x/.github/workflows/deploy.yml@refs/heads/main]
  events: [push]`,
    grant: `
  - grant: cloudflare-deploy
    permissionSet: x-deploy
    permissionGroups:
      - { id: '${D1_GROUP}', name: D1 Write, scope: account }
    intendedScripts: [x]
    maxActive: 1
    maxPerHour: 2`,
  };

  function policyFile(overrides: Partial<typeof base> & { secrets?: string } = {}): string {
    const value = { ...base, ...overrides };
    return `
workload: ${value.workload}
environments: [${value.environments.join(', ')}]
identity:${value.identity}
secrets: ${overrides.secrets ?? '[]'}
dynamic:${value.grant}
`;
  }

  function load(source: string) {
    return loadPolicies({ 'ci-deploy-x.yaml': source }, { cloudflareDeployPins: TEST_PINS });
  }

  it('loads a grant, defaults the lifetime to 1 hour, and snapshots it', () => {
    const index = load(policyFile());
    const grant = index.get('production', 'ci-deploy-x')?.dynamic[0];
    expect(grant).toMatchObject({ grant: 'cloudflare-deploy', ttlSeconds: 3600, zones: [] });
    expect(index.snapshot('production')[0].dynamic).toEqual([
      `cloudflare-deploy:x-deploy:3600:1:2:${D1_GROUP}:account:D1 Write::["x"]:[]`,
    ]);
  });

  it('snapshots maxPerRun, and accepts a grant with no intended script', () => {
    const index = load(
      policyFile({
        grant: base.grant
          .replace('    intendedScripts: [x]\n', '')
          .replace('maxPerHour: 2', 'maxPerHour: 2\n    maxPerRun: 40'),
      })
    );
    expect(index.get('production', 'ci-deploy-x')?.dynamic[0]).toMatchObject({
      maxPerRun: 40,
      intendedScripts: [],
    });
    expect(index.snapshot('production')[0].dynamic).toEqual([
      `cloudflare-deploy:x-deploy:3600:1:2:${D1_GROUP}:account:D1 Write::[]:[]:run40`,
    ]);
  });

  it('snapshots the script tag mapping and refuses a Worker outside intendedScripts', () => {
    const mapped = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x]\n    scriptTags:\n      x: '${SCRIPT_TAG}'`
    );
    const index = load(policyFile({ grant: mapped }));
    expect(index.snapshot('production')[0].dynamic).toEqual([
      `cloudflare-deploy:x-deploy:3600:1:2:${D1_GROUP}:account:D1 Write::["x"]:[]:tags:[["x","${SCRIPT_TAG}"]]`,
    ]);
    expect(() => load(policyFile({ grant: mapped.replace("      x: '", "      y: '") }))).toThrow(
      'which intendedScripts does not list'
    );
  });

  it('refuses two Workers mapped to one script tag', () => {
    const mapped = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    scriptTags:
      x: '${SCRIPT_TAG}'
      y: '${SCRIPT_TAG}'`
    );
    expect(() => load(policyFile({ grant: mapped }))).toThrow('maps two Workers to one script tag');
  });

  it('refuses a malformed script tag', () => {
    expect(() =>
      load(
        policyFile({
          grant: base.grant.replace(
            '    intendedScripts: [x]',
            `    intendedScripts: [x]\n    scriptTags:\n      x: 'not-a-tag'`
          ),
        })
      )
    ).toThrow();
  });

  it('refuses an empty tag map for a Worker deploy', () => {
    expect(() => load(policyFile({ grant: `${base.grant}\n    scriptTags: {}` }))).toThrow(
      'scriptTags must map every Worker in intendedScripts'
    );
  });

  it.each([
    ['no tag map', base.grant.replace('intendedScripts: [x]', 'intendedScripts: [x, y]')],
    ['only one intended Worker', `${base.grant}\n    scriptTags: { x: '${SCRIPT_TAG}' }`],
  ])('refuses allowAllScripts with %s', (_name, grant) => {
    expect(() => load(policyFile({ grant: `${grant}\n    allowAllScripts: true` }))).toThrow(
      'allowAllScripts requires scriptTags for at least two Workers'
    );
  });

  it('refuses allowAllScripts when an intended Worker has no tag', () => {
    const partial = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    scriptTags: { x: '${SCRIPT_TAG}' }
    allowAllScripts: true`
    );
    expect(() => load(policyFile({ grant: partial }))).toThrow(
      'scriptTags must map every Worker in intendedScripts'
    );
  });

  it('changes the policy hash when the caller can omit the script', async () => {
    const mapped = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    scriptTags: { x: '${SCRIPT_TAG}', y: '${OTHER_SCRIPT_TAG}' }`
    );
    const named = load(policyFile({ grant: mapped }));
    const all = load(policyFile({ grant: `${mapped}\n    allowAllScripts: true` }));
    expect(await all.hash('production')).not.toBe(await named.hash('production'));
  });

  it.each([
    [
      'a worker-binding policy',
      { identity: '\n  kind: worker-binding' },
      'only for a github-oidc policy',
    ],
    [
      // A development-only policy, so the production rule cannot be the one that refuses it.
      'a GitHub policy without an environment',
      {
        environments: ['development'],
        identity: base.identity.replace('  environment: production\n', ''),
      },
      'with dynamic cloudflare-deploy must bind identity.environment',
    ],
    [
      'a production policy on another ref',
      {
        identity: base.identity
          .replace('refs/heads/main]', 'refs/heads/release]')
          .replace('events: [push]', 'events: [push]\n  refs: [refs/heads/release]'),
      },
      'accepts only refs/heads/main',
    ],
    [
      // Development only, so the production rule cannot be the one that refuses it.
      'a non-production policy that accepts another ref',
      {
        environments: ['development'],
        identity: base.identity.replace(
          'events: [push]',
          'events: [push]\n  refs: [refs/heads/main, refs/heads/feature-x]'
        ),
      },
      'accepts only refs/heads/main',
    ],
    ['a lifetime above 1 hour', { grant: `${base.grant}\n    ttlSeconds: 7200` }, 'ttlSeconds'],
    [
      'maxActive above 3',
      { grant: base.grant.replace('maxActive: 1', 'maxActive: 4') },
      'maxActive is above 3',
    ],
    [
      'maxPerHour above 30',
      { grant: base.grant.replace('maxPerHour: 2', 'maxPerHour: 31') },
      'maxPerHour is above 30',
    ],
    [
      'maxPerRun above 64',
      { grant: base.grant.replace('maxPerHour: 2', 'maxPerHour: 2\n    maxPerRun: 65') },
      'does not match the policy schema',
    ],
    [
      'maxActive times maxPerRun above the environment share of 110 tokens',
      {
        grant: base.grant
          .replace('maxActive: 1', 'maxActive: 2')
          .replace('maxPerHour: 2', 'maxPerHour: 2\n    maxPerRun: 56'),
      },
      'maxActive times maxPerRun is above 110',
    ],
    [
      'more than 64 intended scripts',
      {
        grant: base.grant.replace(
          'intendedScripts: [x]',
          `intendedScripts: [${Array.from({ length: 65 }, (_, index) => `w${String(index)}`).join(', ')}]`
        ),
      },
      'does not match the policy schema',
    ],
    [
      'a group that creates API tokens',
      { grant: base.grant.replace('D1 Write', 'Account API Tokens Write') },
      'administers tokens or members',
    ],
    [
      'a group that manages members',
      { grant: base.grant.replace('D1 Write', 'Memberships Write') },
      'administers tokens or members',
    ],
    [
      'a zone group without zones',
      { grant: base.grant.replace('scope: account', 'scope: zone') },
      'needs zones',
    ],
    [
      'zones without a zone group',
      { grant: `${base.grant}\n    zones: ['${ZONE_ID}']` },
      'zones without a zone-scoped permission group',
    ],
    [
      'a group listed twice',
      {
        grant: base.grant.replace(
          'scope: account }',
          `scope: account }\n      - { id: '${D1_GROUP}', name: Again, scope: account }`
        ),
      },
      'lists a group twice',
    ],
    ['the grant listed twice', { grant: `${base.grant}${base.grant}` }, 'lists a grant twice'],
    [
      'a permission group by name only',
      { grant: base.grant.replace(`id: '${D1_GROUP}', `, '') },
      'does not match',
    ],
  ])('refuses %s', (_name, overrides, message) => {
    expect(() => load(policyFile(overrides))).toThrow(message);
  });

  it('refuses any policy that names a minting credential, whatever its identity', () => {
    expect(() => load(policyFile({ secrets: `[${CLOUDFLARE_MINTING_TOKEN_SECRET}]` }))).toThrow(
      'is a minting credential'
    );
    expect(() =>
      loadPolicies({
        'web.yaml': `
workload: web
environments: [production]
identity:
  kind: worker-binding
secrets: [${CLOUDFLARE_MINTING_TOKEN_SECRET}]
`,
      })
    ).toThrow('is a minting credential');
  });

  it('refuses a group whose id is pinned as forbidden, whatever its name', () => {
    expect(() =>
      loadPolicies(
        { 'ci-deploy-x.yaml': policyFile() },
        { cloudflareDeployPins: { ...TEST_PINS, forbiddenGroupIds: [D1_GROUP] } }
      )
    ).toThrow('is a forbidden group');
    // Filled at setup step 3; every pinned value is a permission-group or zone id.
    const pinned = [
      ...CLOUDFLARE_DEPLOY_PINS.forbiddenGroupIds,
      ...CLOUDFLARE_DEPLOY_PINS.allowedGroups.map(group => group.id),
      ...Object.values(CLOUDFLARE_DEPLOY_PINS.allowedZones).flat(),
      CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId,
      CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id,
    ];
    expect(pinned.every(id => /^[0-9a-f]{32}$/.test(id))).toBe(true);
    expect(CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.name).toBe('Individual Workers Editor');
  });

  it.each<[string, CloudflareDeployPins, string]>([
    [
      'a group outside the allowed ones',
      { ...TEST_PINS, allowedGroups: [] },
      'is not an allowed deploy group',
    ],
    [
      'an allowed group under another scope',
      { ...TEST_PINS, allowedGroups: [{ id: D1_GROUP, name: 'D1 Write', scope: 'zone' }] },
      'is not an allowed deploy group',
    ],
  ])('refuses %s', (_name, pins, message) => {
    expect(() =>
      loadPolicies({ 'ci-deploy-x.yaml': policyFile() }, { cloudflareDeployPins: pins })
    ).toThrow(message);
  });

  it('refuses a zone that is not allowed in every environment the policy grants', () => {
    const zoned = policyFile({
      environments: ['production', 'development'],
      grant: `${base.grant.replace('scope: account', 'scope: zone')}\n    zones: ['${ZONE_ID}']`,
    });
    const pins: CloudflareDeployPins = {
      ...TEST_PINS,
      allowedGroups: [{ id: D1_GROUP, name: 'D1 Write', scope: 'zone' }],
      allowedZones: { development: [], production: [ZONE_ID] },
    };
    expect(() =>
      loadPolicies({ 'ci-deploy-x.yaml': zoned }, { cloudflareDeployPins: pins })
    ).toThrow(`zone ${ZONE_ID} is not an allowed development zone`);
    expect(() =>
      loadPolicies(
        { 'ci-deploy-x.yaml': zoned },
        {
          cloudflareDeployPins: {
            ...pins,
            allowedZones: { ...pins.allowedZones, development: [ZONE_ID] },
          },
        }
      )
    ).not.toThrow();
  });
});

describe('minting folder', () => {
  it('never returns a /ci/minting secret from the /ci read, and reads it alone non-recursively', async () => {
    const reads: URL[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'manager-access-token', expiresIn: 600 });
      }
      reads.push(url);
      const entry = (path: string, name: string, value: string, hidden = false) => ({
        id: `${path}/${name}`,
        secretKey: name,
        secretValue: value,
        version: 1,
        type: 'shared',
        secretPath: path,
        secretValueHidden: hidden,
      });
      return Response.json({
        secrets: [
          entry('/ci/ci-deploy-bouncer', 'BOUNCER_KEY', 'synthetic-bundle-value'),
          entry(MINTING_FOLDER, CLOUDFLARE_MINTING_TOKEN_SECRET, MINTING_CREDENTIAL),
          entry(`${MINTING_FOLDER}/old`, 'OLD', 'synthetic-old-minting-value'),
          entry(MINTING_FOLDER, 'HIDDEN', '', true),
        ],
      });
    });
    const client = new InfisicalClient(config.manager, () => signManagerAssertion(env, config));
    const folder = await client.readFolder('/ci', null);
    expect(folder).toMatchObject({ status: 'fresh', hidden: 0 });
    if (folder.status !== 'fresh') throw new Error('expected a read');
    expect(folder.entries.map(entry => `${entry.path}/${entry.name}`)).toEqual([
      '/ci/ci-deploy-bouncer/BOUNCER_KEY',
    ]);
    expect(JSON.stringify(folder)).not.toContain('minting');

    expect(await client.readMintingSecret(CLOUDFLARE_MINTING_TOKEN_SECRET)).toEqual({
      status: 'ok',
      value: MINTING_CREDENTIAL,
    });
    expect(reads[1].searchParams.get('secretPath')).toBe(MINTING_FOLDER);
    expect(reads[1].searchParams.get('recursive')).toBe('false');
    expect(await client.readMintingSecret('OLD')).toEqual({ status: 'missing' });
  });
});
