import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  CloudflareDeployTokenResultSchema,
  CloudflareDeployTokenRevokeResultSchema,
  type CloudflareDeployTokenResult,
} from '@kilocode/sts-contracts';
import { afterAll, afterEach, beforeAll, beforeEach, vi, type MockInstance } from 'vitest';
import { clearDenialBuffers } from '../../../src/audit/denials';
import {
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_MINTING_TOKEN_SECRET,
  MINTING_FOLDER,
  type CloudflareDeployPins,
} from '../../../src/constants';
import { mintDoCapability } from '../../../src/dos/capability-auth';
import { DeployTokenDO, type DeployTokenMintRequest } from '../../../src/dos/DeployTokenDO';
import { getDenialStub, getDeployTokenStub } from '../../../src/dos/stubs';
import { handleRequest } from '../../../src/http';
import { loadPolicies, type PolicyIndex } from '../../../src/policy/load';
import { policyIndex } from '../../../src/policy';
import type { CloudflareDeployGrant } from '../../../src/policy/schema';
import type { MintAuthority } from '../../../src/tokens/mint';
import { stubOfflineNetwork } from '../manager';
import { resetDenialObject, resetDeployTokenObject } from '../reset';
import { createProvider, providerFetch, signToken, type TestProvider } from '../support';
import { config, env } from '../test-env';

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
  /**
   * Token list calls wait until their returned function is called. Each call to `holdLists`
   * queues one gate for the next list call, so several pages can be held in order.
   */
  holdLists: () => () => void;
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
  type ListGate = { promise: Promise<void>; resolve: () => void; released: boolean };
  const listGates: ListGate[] = [];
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
      const gate = listGates.shift();
      if (gate !== undefined) await gate.promise;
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
    holdLists: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const gate: ListGate = { promise, resolve, released: false };
      listGates.push(gate);
      return () => {
        if (gate.released) return;
        gate.released = true;
        const index = listGates.indexOf(gate);
        if (index >= 0) listGates.splice(index, 1);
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

export let pending: Promise<unknown>[] = [];
export let github: TestProvider;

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

async function sweepState(): Promise<{
  next_sweep_at: number;
  page: number | null;
  pending_sweep_at: number | null;
}> {
  return await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ next_sweep_at: number; page: number | null; pending_sweep_at: number | null }>(
        'SELECT next_sweep_at, page, pending_sweep_at FROM deploy_token_sweep'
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

export {
  DEPLOY_WORKFLOW,
  OTHER_WORKFLOW,
  PLAIN_WORKFLOW,
  RUNS_WORKFLOW,
  SCRIPTED_WORKFLOW,
  PAIRED_WORKFLOW,
  PRODUCTION_FIXTURE_ENV,
  mintWithProductionPolicy,
  ACCOUNT_ID,
  D1_GROUP,
  SCRIPTS_GROUP,
  CONTAINERS_GROUP,
  ROUTES_GROUP,
  PER_WORKER_GROUP,
  PER_WORKER_NAME,
  QUEUES_GROUP,
  SCRIPT_TAG,
  RESERVED_SCRIPT_TAG,
  OTHER_SCRIPT_TAG,
  PAIRED_TAG,
  OTHER_PAIRED_TAG,
  ZONE_ID,
  MORE_ZONES,
  MINTING_CREDENTIAL,
  PINNED_GROUP,
  TEST_PINS,
  GROUP_NAMES,
  deployPolicy,
  authority,
  CALLER,
  bouncerGrant,
  shippedGrant,
  installFakes,
  JOB_CLAIMS,
  OTHER_CLAIMS,
  runsClaims,
  scriptedClaims,
  pairedClaims,
  post,
  mint,
  issued,
  revoke,
  tokenEvents,
  storedText,
  flushedDenials,
  sqlInObject,
  alarmNow,
  currentAlarm,
  advanceClock,
  windowCheckOf,
  routeEvidenceCursor,
  intendedScriptsOf,
  credentialHold,
  sweepRetries,
  sweepState,
  deployTokenEvents,
  cloudflareIso,
  consoleText,
  identityNarrowedIndex,
  grantIndex,
};

export type { Recorded, FakePolicy, FakeScript, FakeRoute, FakeCloudflare, SweepRetryRow };
