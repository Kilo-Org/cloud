import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  GITHUB_APP_PERMISSION_NAMES,
  GITHUB_APP_TOKEN_MAX_PERMISSIONS,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  GITHUB_REPOSITORY_OWNER_MAX_LENGTH,
  GithubAppTokenResultSchema,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
  githubAppTokenResultHttpStatus,
  type GithubAppTokenResult,
} from '@kilocode/sts-contracts';
import { createLocalJWKSet, decodeJwt, exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { appTokenAuditCaller } from '../../src/ci-serve';
import {
  GITHUB_APP_PRIVATE_KEY_SECRET,
  GITHUB_APP_TOKEN_MINT_BUDGET_MS,
  GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES,
  GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  GITHUB_APP_TOKEN_ROW_RETENTION_MS,
  KILO_INFRA_GITHUB_APP_PRIVATE_KEY_SECRET,
  KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY_SECRET,
  KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET,
  KWF_READONLY_APP_PRIVATE_KEY_SECRET,
  MINTING_FOLDER,
} from '../../src/constants';
import migrations from '../../drizzle.github-app-token/migrations';
import {
  GithubAppTokenDO,
  MAX_REVOKES_PER_ALARM,
  MAX_REVOKE_PAGES_PER_ALARM,
  MAX_VERIFIED_REVOCATION_CACHE_ENTRIES,
  VERIFIED_REVOCATION_CACHE_TTL_MS,
  type GithubAppTokenMintRequest,
} from '../../src/dos/GithubAppTokenDO';
import { getDenialStub, getGithubAppTokenStub, getTokenKeySetStub } from '../../src/dos/stubs';
import { GithubAppTokens, RELAY_AUTHORIZATION_HEADER } from '../../src/github/app-tokens';
import {
  isGithubAppTokenGrantCovered,
  prepareGithubAppTokenGrants,
  selectGithubAppTokenGrant,
} from '../../src/github-app-tokens/grants';
import { serveGithubAppToken } from '../../src/github-app-tokens/serve';
import { handleRequest } from '../../src/http';
import { policyIndex } from '../../src/policy';
import { loadPolicies, type PolicyIndex } from '../../src/policy/load';
import {
  githubAppTokenGrant,
  githubAppTokenGrants,
  policyFileProblems,
  type GithubAppTokenGrant,
} from '../../src/policy/schema';
import type { MintAuthority } from '../../src/tokens/mint';
import { stubOfflineNetwork } from './manager';
import { resetDenialObject, resetGithubAppTokenObject } from './reset';
import { createProvider, providerFetch, signToken, type TestProvider } from './support';
import { config, env, fixtureIdentityDigest, fixtureSweepIdentityDigest } from './test-env';

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const WORKFLOWS = 'acme/maintainer/.github/workflows';
const WORKFLOW = `${WORKFLOWS}/publish.yml@refs/heads/main`;
const CLIENT_ID = 'Iv23liaoCOSZgYYc58tR';
const INSTALLATION_ID = 77;
const KWF_CLIENT_ID = 'Iv23liMlEYSrUC604QEa';
const KWF_INSTALLATION_ID = 192631215;
const KWF_SLUG = 'kilo-kwf-readonly';
const PUB_CLIENT_ID = 'Iv23lijtA0k2aHGkvemj';
const PUB_INSTALLATION_ID = 193195957;
const PUB_SLUG = 'kilo-kwf-publisher';
const RUNNER_CLIENT_ID = 'Iv23li0082Ov52Kq90Dt';
const RUNNER_INSTALLATION_ID = 196514838;
const RUNNER_SLUG = 'kilo-kwf-gh-runner';
const INFRA_CLIENT_ID = 'Iv23liaFaTAPuzCEENG1';
const INFRA_INSTALLATION_ID = 197822711;
/** The installation's owner: every repository in the grant must belong to it. */
const OWNER = 'Kilo-Org';
const TOKEN_PATH = '/v1/ci/github-app-token';
const VERCEL_ISSUER = 'https://oidc.vercel.com/kilocode';
const VERCEL_TEAM_ID = 'team_ItxRShuUkJaEd9GmXMEEgunb';
const VERCEL_PROJECT_ID = 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR';
const VERCEL_CUSTOM_ENV = 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b';

function appPolicy(workload: string, limits: string): string {
  return `
workload: ${workload}
environments: [development]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets, Kilo-Org/docs]
    permissions:
      contents: write
      pull_requests: write
      issues: read
${limits}
`;
}

const PLAIN_WORKFLOW = `${WORKFLOWS}/lint.yml@refs/heads/main`;
const RUN_WORKFLOW = `${WORKFLOWS}/publish-run.yml@refs/heads/main`;
const SPLIT_WORKFLOW = `${WORKFLOWS}/split.yml@refs/heads/main`;

const authority: MintAuthority = {
  scopes: {},
  policies: loadPolicies({
    'ci-app-token.yaml': appPolicy('ci-app-token', '    maxPerHour: 4'),
    'ci-app-token-run.yaml': appPolicy(
      'ci-app-token-run',
      '    maxPerHour: 3\n    maxPerRun: 2'
    ).replace(WORKFLOW, RUN_WORKFLOW),
    // Two disjoint github-app-token entries: write on kilocode, metadata:read only on cloud.
    'ci-app-token-split.yaml': `
workload: ci-app-token-split
environments: [development]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${SPLIT_WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/kilocode]
    permissions:
      contents: write
      metadata: read
      pull_requests: write
    maxPerHour: 6
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud]
    permissions:
      metadata: read
    maxPerHour: 6
`,
    // The same identity without the grant: a verified caller that holds nothing.
    'ci-app-token-none.yaml': `
workload: ci-app-token-none
environments: [development]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${PLAIN_WORKFLOW}]
  events: [push]
secrets: []
`,
  }),
};

const JOB_CLAIMS = {
  sub: 'repo:acme@902/maintainer@900:environment:production',
  repository: 'acme/maintainer',
  repository_id: '900',
  repository_owner_id: '902',
  environment: 'production',
  ref: 'refs/heads/main',
  event_name: 'push',
  job_workflow_ref: WORKFLOW,
  workflow_ref: WORKFLOW,
  run_id: '5000',
  run_attempt: '1',
};

type Recorded = {
  method: string;
  origin: string;
  path: string;
  authorization: string | null;
  relayAuthorization: string | null;
  userAgent: string | null;
  body: unknown;
};

/** One scripted `DELETE /installation/token` answer, or a transport failure before any response. */
type DeleteResponse =
  | {
      status: number;
      headers?: Record<string, string>;
      body?: string;
      /** How long this revocation stays in flight before answering, overriding `deleteDelayMs`. */
      delayMs?: number;
    }
  | { transportError: true };

type Faults = {
  installationStatus: number;
  installationMessage: string | null;
  installationHeaders: Record<string, string>;
  installationBody: unknown;
  createStatus: number;
  createMessage: string | null;
  createHeaders: Record<string, string>;
  /** Edits the answer a created token carries; `null` leaves it as the request made it. */
  editAnswer: ((answer: Record<string, unknown>) => void) | null;
  /** Moves the expiry GitHub returns from the one-hour default. */
  expirySkewMs: number;
  /** Removes a permission from the answer instead of returning it. */
  dropPermission: string | null;
  omitKey: boolean;
  deleteStatus: number;
  /** Headers added to token revocation responses, such as `retry-after`. */
  deleteHeaders: Record<string, string>;
  /** How long a token revocation stays in flight, so concurrent calls overlap. */
  deleteDelayMs: number;
  /** Statuses consumed by successive token revocations before falling back to `deleteStatus`. */
  deleteStatuses: number[];
  /** Full responses consumed by successive token revocations, ahead of `deleteStatuses`. */
  deleteResponses: DeleteResponse[];
  omitRelayUpstreamHeader: boolean;
  rawInstallationBody: unknown;
};

type FakeGithub = {
  calls: Recorded[];
  faults: Faults;
  manager: { reads: URL[] };
  deleteInFlight: { current: number; max: number };
};

/**
 * Stands in for GitHub's App endpoints, Infisical's login and `/ci/minting`, and the GitHub OIDC
 * issuer. Every authorization header is checked: the installation calls must carry an RS256 App
 * JWT signed by the minting key, with the App client id as `iss`.
 */
function installFakes(
  github: TestProvider,
  app: { publicKey: CryptoKey; pem: string }
): FakeGithub {
  const calls: Recorded[] = [];
  const reads: URL[] = [];
  const deleteInFlight = { current: 0, max: 0 };
  const { publicKey, pem } = app;
  let serial = 0;
  const faults: Faults = {
    installationStatus: 200,
    installationMessage: null,
    installationHeaders: {},
    installationBody: null,
    createStatus: 200,
    createMessage: null,
    createHeaders: {},
    editAnswer: null,
    expirySkewMs: 0,
    dropPermission: null,
    omitKey: false,
    deleteStatus: 204,
    deleteHeaders: {},
    deleteDelayMs: 0,
    deleteStatuses: [],
    deleteResponses: [],
    omitRelayUpstreamHeader: false,
    rawInstallationBody: null,
  };
  const issuer = providerFetch([github, vercel]).fetch;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    if (url.origin === 'https://manager.sts-test.invalid') {
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'manager-access-token', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        reads.push(url);
        const secrets =
          url.searchParams.get('secretPath') === MINTING_FOLDER &&
          url.searchParams.get('recursive') === 'false' &&
          !faults.omitKey
            ? [
                {
                  id: 'app-key-id',
                  secretKey: GITHUB_APP_PRIVATE_KEY_SECRET,
                  secretValue: pem,
                  version: 3,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
                {
                  id: 'kwf-key-id',
                  secretKey: KWF_READONLY_APP_PRIVATE_KEY_SECRET,
                  secretValue: kwfKey.pem,
                  version: 3,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
                {
                  id: 'kwf-publisher-key-id',
                  secretKey: KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET,
                  secretValue: pubKey.pem,
                  version: 3,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
                {
                  id: 'inventory-key-id',
                  secretKey: KILO_INFRA_GITHUB_APP_PRIVATE_KEY_SECRET,
                  secretValue: infraKey.pem,
                  version: 1,
                  type: 'shared',
                  secretPath: MINTING_FOLDER,
                  secretValueHidden: false,
                },
                {
                  id: 'kilo-kwf-gh-runner-key-id',
                  secretKey: KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY_SECRET,
                  secretValue: runnerKey.pem,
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
    const isGithubDirect = url.origin === 'https://api.github.com';
    const isGithubRelay =
      url.origin === 'https://github-app-relay.sts-test.invalid' &&
      url.pathname.startsWith('/sts-github-app/');
    if (!isGithubDirect && !isGithubRelay) return await issuer(input, init);
    const method = init?.method ?? 'GET';
    const raw = init?.body;
    const body: unknown = typeof raw === 'string' ? JSON.parse(raw) : null;
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization');
    const relayAuthorization = headers.get(RELAY_AUTHORIZATION_HEADER);
    const userAgent = headers.get('user-agent');
    const path = isGithubRelay ? url.pathname.slice('/sts-github-app'.length) : url.pathname;
    calls.push({
      method,
      origin: url.origin,
      path,
      authorization,
      relayAuthorization,
      userAgent,
      body,
    });

    const relayUpstreamHeaders: Record<string, string> =
      isGithubRelay && !faults.omitRelayUpstreamHeader
        ? { [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE }
        : {};

    // The App a JWT names by `iss`: each App's key verifies only its own assertions, so a mint
    // signed with the other App's key fails closed here exactly as GitHub would refuse it.
    const appFor = (iss: unknown) =>
      iss === KWF_CLIENT_ID
        ? {
            publicKey: kwfKey.publicKey,
            clientId: KWF_CLIENT_ID,
            slug: KWF_SLUG,
            installationId: KWF_INSTALLATION_ID,
          }
        : iss === PUB_CLIENT_ID
          ? {
              publicKey: pubKey.publicKey,
              clientId: PUB_CLIENT_ID,
              slug: PUB_SLUG,
              installationId: PUB_INSTALLATION_ID,
            }
          : iss === INFRA_CLIENT_ID
            ? {
                publicKey: infraKey.publicKey,
                clientId: INFRA_CLIENT_ID,
                slug: 'kilo-infra-github',
                installationId: INFRA_INSTALLATION_ID,
              }
            : iss === RUNNER_CLIENT_ID
              ? {
                  publicKey: runnerKey.publicKey,
                  clientId: RUNNER_CLIENT_ID,
                  slug: RUNNER_SLUG,
                  installationId: RUNNER_INSTALLATION_ID,
                }
              : {
                  publicKey,
                  clientId: CLIENT_ID,
                  slug: 'kilo-maintainer',
                  installationId: INSTALLATION_ID,
                };
    const jwtIss = (value: string | null): unknown => {
      if (value === null) return null;
      try {
        const payload = value
          .slice('Bearer '.length)
          .split('.')[1]
          .replace(/-/g, '+')
          .replace(/_/g, '/');
        const claims: unknown = JSON.parse(atob(payload));
        return typeof claims === 'object' && claims !== null && 'iss' in claims
          ? Reflect.get(claims, 'iss')
          : null;
      } catch {
        return null;
      }
    };
    const app = appFor(jwtIss(authorization));

    if (path === '/orgs/Kilo-Org/installation' && method === 'GET') {
      if (faults.installationStatus !== 200) {
        const responseHeaders = {
          ...relayUpstreamHeaders,
          ...faults.installationHeaders,
        };
        if (faults.rawInstallationBody !== null) {
          return Response.json(faults.rawInstallationBody, {
            status: faults.installationStatus,
            headers: responseHeaders,
          });
        }
        return faults.installationMessage !== null
          ? Response.json(
              { message: faults.installationMessage },
              { status: faults.installationStatus, headers: responseHeaders }
            )
          : new Response('refused', {
              status: faults.installationStatus,
              headers: responseHeaders,
            });
      }
      if (authorization === null || app.publicKey === null) {
        return new Response('unauthorized', { status: 401, headers: relayUpstreamHeaders });
      }
      try {
        await jwtVerify(authorization.slice('Bearer '.length), app.publicKey, {
          issuer: app.clientId,
          algorithms: ['RS256'],
        });
      } catch {
        return new Response('unauthorized', { status: 401, headers: relayUpstreamHeaders });
      }
      return Response.json(
        faults.installationBody ?? {
          id: app.installationId,
          app_slug: app.slug,
          account: { login: 'Kilo-Org' },
        },
        { headers: relayUpstreamHeaders }
      );
    }
    if (
      (path === `/app/installations/${INSTALLATION_ID}/access_tokens` ||
        path === `/app/installations/${KWF_INSTALLATION_ID}/access_tokens` ||
        path === `/app/installations/${PUB_INSTALLATION_ID}/access_tokens` ||
        path === `/app/installations/${INFRA_INSTALLATION_ID}/access_tokens` ||
        path === `/app/installations/${RUNNER_INSTALLATION_ID}/access_tokens`) &&
      method === 'POST'
    ) {
      if (faults.createStatus !== 200) {
        const responseHeaders = {
          ...relayUpstreamHeaders,
          ...(faults.createStatus === 429 ? { 'retry-after': '90' } : {}),
          ...faults.createHeaders,
        };
        return faults.createMessage !== null
          ? Response.json(
              { message: faults.createMessage },
              { status: faults.createStatus, headers: responseHeaders }
            )
          : new Response('refused', {
              status: faults.createStatus,
              headers: responseHeaders,
            });
      }
      if (authorization === null || app.publicKey === null) {
        return new Response('unauthorized', { status: 401, headers: relayUpstreamHeaders });
      }
      // The mint path pins its installation: a JWT for the other App is refused here.
      if (path !== `/app/installations/${app.installationId}/access_tokens`) {
        return new Response('unauthorized', { status: 401, headers: relayUpstreamHeaders });
      }
      try {
        await jwtVerify(authorization.slice('Bearer '.length), app.publicKey, {
          issuer: app.clientId,
          algorithms: ['RS256'],
        });
      } catch {
        return new Response('unauthorized', { status: 401, headers: relayUpstreamHeaders });
      }
      const request = body as {
        repositories: string[];
        permissions: Record<string, string>;
      };
      // As GitHub: the body names bare repository names; an owner prefix is not accessible.
      if (request.repositories.some(name => name.includes('/'))) {
        return new Response('not accessible to the installation', {
          status: 422,
          headers: relayUpstreamHeaders,
        });
      }
      serial += 1;
      const permissions: Record<string, string> = { ...request.permissions };
      if (faults.dropPermission !== null) delete permissions[faults.dropPermission];
      if (permissions.metadata === undefined) permissions.metadata = 'read';
      const answer: Record<string, unknown> = {
        token: `ghs_synthetic-app-token-${serial}`,
        expires_at: new Date(Date.now() + 3600_000 + faults.expirySkewMs)
          .toISOString()
          .replace(/\.\d{3}Z$/, 'Z'),
        permissions,
        repositories: request.repositories.map((name, index) => ({
          id: serial * 10 + index,
          full_name: `${OWNER}/${name}`,
        })),
        repository_selection: 'selected',
      };
      faults.editAnswer?.(answer);
      return Response.json(answer, { headers: relayUpstreamHeaders });
    }
    if (path === '/installation/token' && method === 'DELETE') {
      deleteInFlight.current += 1;
      deleteInFlight.max = Math.max(deleteInFlight.max, deleteInFlight.current);
      try {
        const scripted = faults.deleteResponses.shift();
        const delayMs =
          scripted !== undefined &&
          !('transportError' in scripted) &&
          scripted.delayMs !== undefined
            ? scripted.delayMs
            : faults.deleteDelayMs;
        if (delayMs > 0) await scheduler.wait(delayMs);
        if (scripted !== undefined && 'transportError' in scripted) {
          throw new TypeError('simulated transport failure');
        }
        return new Response(scripted?.body ?? null, {
          status: scripted?.status ?? faults.deleteStatuses.shift() ?? faults.deleteStatus,
          headers: {
            ...relayUpstreamHeaders,
            ...faults.deleteHeaders,
            ...scripted?.headers,
          },
        });
      } finally {
        deleteInFlight.current -= 1;
      }
    }
    return new Response('not found', { status: 404 });
  };
  vi.stubGlobal('fetch', fetchImpl);
  return { calls, faults, manager: { reads }, deleteInFlight };
}

let pending: Promise<unknown>[] = [];
let github: TestProvider;
let vercel: TestProvider;
let key: { publicKey: CryptoKey; pem: string };
let kwfKey: { publicKey: CryptoKey; pem: string };
let pubKey: { publicKey: CryptoKey; pem: string };
let runnerKey: { publicKey: CryptoKey; pem: string };
let infraKey: { publicKey: CryptoKey; pem: string };

beforeAll(async () => {
  github = await createProvider(GITHUB_ISSUER, config.issuer);
  vercel = await createProvider(VERCEL_ISSUER, config.issuer);
  const pair = await generateKeyPair('RS256', { extractable: true });
  key = { publicKey: pair.publicKey, pem: await exportPKCS8(pair.privateKey) };
  const kwfPair = await generateKeyPair('RS256', { extractable: true });
  kwfKey = { publicKey: kwfPair.publicKey, pem: await exportPKCS8(kwfPair.privateKey) };
  const pubPair = await generateKeyPair('RS256', { extractable: true });
  pubKey = { publicKey: pubPair.publicKey, pem: await exportPKCS8(pubPair.privateKey) };
  const runnerPair = await generateKeyPair('RS256', { extractable: true });
  runnerKey = { publicKey: runnerPair.publicKey, pem: await exportPKCS8(runnerPair.privateKey) };
  const infraPair = await generateKeyPair('RS256', { extractable: true });
  infraKey = { publicKey: infraPair.publicKey, pem: await exportPKCS8(infraPair.privateKey) };
  GithubAppTokenDO.policyIndexOverride = authority.policies;
});

/** A policy index whose grant for `workload` is `grant`, for direct-object tests. */
function grantIndex(
  workload: string,
  grant: GithubAppTokenGrant,
  base = authority.policies
): PolicyIndex {
  return {
    ...base,
    get: (environment, name) => {
      const policy = base.get(
        workload === 'web' || workload === 'kwf-scanner' ? 'production' : environment,
        name
      );
      return policy !== null && name === workload ? { ...policy, dynamic: [grant] } : policy;
    },
  };
}

/** The fixture policy index with the `ci-app-token` grant withdrawn. */
function withdrawnGrantIndex(): PolicyIndex {
  return {
    ...authority.policies,
    get: (environment, workload) => {
      const policy = authority.policies.get(environment, workload);
      return policy !== null && workload === 'ci-app-token' ? { ...policy, dynamic: [] } : policy;
    },
  };
}

beforeEach(async () => {
  pending = [];
  clearDenialBuffers();
  stubOfflineNetwork();
  await resetGithubAppTokenObject(getGithubAppTokenStub(env, config));
  await resetDenialObject(getDenialStub(env, config));
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
  vi.useRealTimers();
  GithubAppTokenDO.policyIndexOverride = authority.policies;
});

function fake(): FakeGithub {
  return installFakes(github, key);
}

async function post(
  body: string,
  token: string,
  path = TOKEN_PATH,
  bindings = env
): Promise<Response> {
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
      headers: { authorization: `Bearer ${token}` },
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
): Promise<{ status: number; result: GithubAppTokenResult; response: Response }> {
  const response = await post(body, await signToken(github, claims));
  const result = GithubAppTokenResultSchema.parse(await response.clone().json());
  return { status: response.status, result, response };
}

function issued(result: GithubAppTokenResult): Extract<GithubAppTokenResult, { status: 'ok' }> {
  if (result.status !== 'ok') throw new Error(`expected a token, got ${JSON.stringify(result)}`);
  return result;
}

function maxContractRequestBody(): {
  repositories: string[];
  permissions: Record<string, 'write'>;
} {
  const owner = 'a'.repeat(GITHUB_REPOSITORY_OWNER_MAX_LENGTH);
  const repositories = Array.from(
    { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES },
    (_, index) => `${owner}/${`${index}`.padStart(GITHUB_REPOSITORY_NAME_MAX_LENGTH, 'a')}`
  );
  const permissions = Object.fromEntries(
    [...GITHUB_APP_PERMISSION_NAMES]
      .sort((left, right) => right.length - left.length)
      .slice(0, GITHUB_APP_TOKEN_MAX_PERMISSIONS)
      .map(name => [name, 'write'] as const)
  );
  return { repositories, permissions };
}

type Event = {
  type: string;
  data: { outcome: string; attributes: Record<string, unknown> };
};

async function objectEvents(): Promise<Event[]> {
  return await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event) as Event)
  );
}

async function storedText(): Promise<string> {
  return await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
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

function sealedCount(state: DurableObjectState): number {
  const sql = state.storage.sql
    .exec<{ count: number }>(
      'SELECT count(*) AS count FROM github_app_token WHERE sealed_token IS NOT NULL'
    )
    .one().count;
  const legacy = [...state.storage.kv.list({ prefix: 'github-token-revoke:' })].length;
  return sql + legacy;
}

/** Replaces the canonical sealed revocation rows with `count` ordered copies (slots 1..count). */
async function replicateSealedRevocation(count: number): Promise<void> {
  await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
    const row = state.storage.sql
      .exec<Record<string, string | number | null>>(
        'SELECT workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL LIMIT 1'
      )
      .toArray()[0];
    if (row === undefined) throw new Error('no sealed entry');
    state.storage.sql.exec('DELETE FROM github_app_token');
    for (let index = 0; index < count; index += 1) {
      state.storage.sql.exec(
        `INSERT INTO github_app_token (slot, workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        index + 1,
        row.workload ?? null,
        row.run_id ?? null,
        row.run_attempt ?? null,
        row.installation ?? null,
        row.repositories ?? null,
        row.permissions ?? null,
        row.state ?? null,
        row.created_at ?? null,
        row.expires_at ?? null,
        row.policy_identity_digest ?? null,
        row.sealed_token ?? null
      );
    }
  });
}

/**
 * Moves the minted sealed token into a legacy `github-token-revoke:<slot>` KV sidecar and clears
 * the canonical column, modelling a pre-deploy object for fallback tests.
 */
async function moveSealedToLegacyKv(key = 'github-token-revoke:1'): Promise<{
  sealed: { iv: string; ciphertext: string };
  workload: string;
  policyIdentityDigest: string | null;
  installation: string;
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
  expiresAt: number;
}> {
  return await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
    const row = state.storage.sql
      .exec<Record<string, string | number | null>>(
        'SELECT workload, policy_identity_digest, installation, repositories, permissions, expires_at, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL LIMIT 1'
      )
      .toArray()[0];
    if (row === undefined) throw new Error('no sealed row');
    const legacy = {
      sealed: JSON.parse(String(row.sealed_token)) as { iv: string; ciphertext: string },
      workload: String(row.workload),
      policyIdentityDigest: row.policy_identity_digest as string | null,
      installation: String(row.installation),
      repositories: JSON.parse(String(row.repositories)) as string[],
      permissions: JSON.parse(String(row.permissions)) as Record<string, 'read' | 'write'>,
      expiresAt: Number(row.expires_at),
    };
    state.storage.sql.exec(
      'UPDATE github_app_token SET sealed_token = NULL WHERE sealed_token IS NOT NULL'
    );
    state.storage.kv.put(key, legacy);
    return legacy;
  });
}

/** Runs one alarm with the relay URL bound, as the deployed worker does when configured. */
async function runRelayAlarm(relayEnv: typeof env): Promise<void> {
  await runInDurableObject(getGithubAppTokenStub(env, config), async (_instance, state) => {
    // Invoking the handler directly bypasses the runtime clearing the firing alarm; clear it
    // first so the test observes the alarm the handler schedules for its next wakeup.
    await state.storage.deleteAlarm();
    await new GithubAppTokenDO(state, relayEnv).alarm();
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

describe('mint', () => {
  it.each([['ci-infra-private-drift', 'infra']])(
    '%s mints only the pinned read-only inventory grant',
    async (workload, repository) => {
      const policy = policyIndex.get('production', workload);
      const grant = policy && githubAppTokenGrant(policy);
      if (!grant) throw new Error('missing inventory grant');
      GithubAppTokenDO.policyIndexOverride = {
        ...policyIndex,
        get: (_environment, name) => policyIndex.get('production', name),
      };
      const installed = fake();
      const stub = getGithubAppTokenStub(env, config);
      const input: GithubAppTokenMintRequest = {
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(policyIndex, 'production', workload),
        caller: {
          workload,
          identity: 'github',
          channel: 'http',
          run: {
            jobWorkflowRef: `Kilo-Org/${repository}/.github/workflows/infra-drift.yml@refs/heads/main`,
            runId: '1',
          },
        },
        grant,
        repositories: grant.repositories,
        permissions: grant.permissions,
        requestedAt: Date.now(),
      };
      for (const change of [
        { repositories: ['Kilo-Org/other'] },
        { permissions: { actions: 'write' as const } },
      ]) {
        expect(await stub.mint({ ...input, ...change })).toEqual({
          status: 'denied',
          reason: 'request_exceeds_grant',
        });
      }
      expect(installed.manager.reads).toEqual([]);
      expect(installed.calls).toEqual([]);
      expect((await stub.mint(input)).status).toBe('minted');
      const create = installed.calls.find(call => call.method === 'POST');
      expect(create?.path).toBe(`/app/installations/${INFRA_INSTALLATION_ID}/access_tokens`);
      expect(create?.body).toEqual({
        repositories: ['cloud', 'bouncer', 'byok_lambda', 'kilo-workflow'],
        permissions: { actions: 'read', administration: 'read', members: 'read' },
      });
    }
  );

  it('signs the App JWT itself and returns only GitHub’s installation token', async () => {
    const installed = fake();
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const before = Date.now();
    const { status, result, response } = await mint();
    expect(status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const token = issued(result);
    expect(token.token).toMatch(/^ghs_synthetic-app-token-/);
    expect(Date.parse(token.expiresAt)).toBeGreaterThan(before + 3500_000);
    expect(Date.parse(token.expiresAt)).toBeLessThanOrEqual(Date.now() + 3600_000 + 1000);

    const [lookup, create] = installed.calls;
    expect(lookup.path).toBe('/orgs/Kilo-Org/installation');
    expect(lookup.authorization).toMatch(/^Bearer ey/);
    expect(lookup.userAgent).toBe('kilo-sts');
    const jwt = (create.authorization ?? '').slice('Bearer '.length);
    const payload = decodeJwt(jwt);
    expect(payload).toMatchObject({ iss: CLIENT_ID });
    expect(payload.iat).toBeLessThanOrEqual(Math.floor(before / 1000));
    expect(payload.exp).toBeGreaterThan(Math.floor(before / 1000));
    expect(create.path).toBe(`/app/installations/${INSTALLATION_ID}/access_tokens`);
    expect(create.userAgent).toBe('kilo-sts');
    expect(create.body).toEqual({
      // GitHub takes bare repository names; the installation scopes the owner.
      repositories: ['widgets', 'docs'],
      permissions: { contents: 'write', pull_requests: 'write', issues: 'read' },
    });

    // The key is read from /ci/minting itself with its own identity.
    expect(installed.manager.reads).toHaveLength(1);
    expect(installed.manager.reads[0].searchParams.get('secretPath')).toBe(MINTING_FOLDER);
    expect(installed.manager.reads[0].searchParams.get('recursive')).toBe('false');

    const [row] = await objectEvents();
    expect(row.type).toBe('ai.kilo.sts.github_app_token.minted');
    expect(row.data.attributes).toMatchObject({
      workload: 'ci-app-token',
      provider: 'github-app',
      installation: 'kilo-maintainer',
      repositories: ['Kilo-Org/widgets', 'Kilo-Org/docs'],
      // GitHub adds `metadata: read` to every installation token.
      permissions: ['contents:write', 'issues:read', 'metadata:read', 'pull_requests:write'],
      runId: '5000',
    });
    // Neither the token, the App JWT nor the App private key reaches storage or a log.
    const stored = await storedText();
    const logs = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
    for (const secret of [token.token, jwt, key.pem.slice(30, 80)]) {
      expect(stored).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
  });

  it('revokes an outstanding token on the alarm when its grant is withdrawn', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    // The canonical row holds GitHub's granted set and the sealed token, never the token in clear.
    const canonical = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{
            repositories: string;
            permissions: string;
            policy_identity_digest: string | null;
            sealed_token: string | null;
          }>(
            'SELECT repositories, permissions, policy_identity_digest, sealed_token FROM github_app_token WHERE sealed_token IS NOT NULL'
          )
          .one()
    );
    expect(JSON.parse(canonical.repositories)).toEqual(['Kilo-Org/widgets', 'Kilo-Org/docs']);
    expect(JSON.parse(canonical.permissions)).toEqual({
      contents: 'write',
      issues: 'read',
      metadata: 'read',
      pull_requests: 'write',
    });
    expect(canonical.policy_identity_digest).toHaveLength(43);
    expect(canonical.sealed_token).not.toBeNull();
    expect(canonical.sealed_token).not.toContain(token.token);
    // Still covered by its grant: an alarm revokes nothing.
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    GithubAppTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) => {
        const policy = authority.policies.get(environment, workload);
        return policy !== null && workload === 'ci-app-token' ? { ...policy, dynamic: [] } : policy;
      },
    };
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe('/installation/token');
    expect(deletes[0].authorization).toBe(`token ${token.token}`);
  });

  it('memoizes a clean revocation sweep until the earliest expiry or a policy change', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_400_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    let scans = 0;
    const originalList = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => {
        const original = state.storage.kv.list.bind(state.storage.kv);
        (state.storage.kv as { list: typeof original }).list = ((options?: {
          prefix?: string;
          limit?: number;
          startAfter?: string;
        }) => {
          if (options?.prefix === 'github-token-revoke:' && options.limit === 1000) scans += 1;
          return original(options);
        }) as typeof original;
        return original;
      }
    );
    const snapshot = () =>
      runInDurableObject(getGithubAppTokenStub(env, config), async (_instance, state) => ({
        alarm: await state.storage.getAlarm(),
        sealed: sealedCount(state),
      }));
    try {
      // The first alarm performs a clean full sweep and memoizes its earliest token expiry.
      // The persisted alarm stays within one check interval so a post-deployment cold start
      // still revalidates the sealed token promptly.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(1);
      expect(await snapshot()).toEqual({ alarm: start + 60_000, sealed: 1 });

      // An unchanged policy before that expiry reuses the memo without scanning KV.
      vi.setSystemTime(start + 60_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(1);
      expect(await snapshot()).toEqual({ alarm: start + 120_000, sealed: 1 });

      // A policy change invalidates the memo and revokes the now-withdrawn token.
      GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(2);
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
      expect((await snapshot()).sealed).toBe(0);

      // With no sealed tokens, token rows, or audit rows left, no further alarm is scheduled.
      await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
        state.storage.sql.exec('DELETE FROM audit_event');
        state.storage.sql.exec('DELETE FROM github_app_token');
      });
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(2);
      expect(await snapshot()).toEqual({ alarm: null, sealed: 0 });
    } finally {
      await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
        (state.storage.kv as { list: typeof originalList }).list = originalList;
      });
    }
  });

  it('invalidates the revocation memo at the earliest expiry and then skips empty sweeps', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_410_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const token = issued((await mint()).result);
    const expiresAt = Date.parse(token.expiresAt);
    let scans = 0;
    const originalList = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => {
        const original = state.storage.kv.list.bind(state.storage.kv);
        (state.storage.kv as { list: typeof original }).list = ((options?: {
          prefix?: string;
          limit?: number;
          startAfter?: string;
        }) => {
          if (options?.prefix === 'github-token-revoke:' && options.limit === 1000) scans += 1;
          return original(options);
        }) as typeof original;
        return original;
      }
    );
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(1);

      // Reaching the earliest expiry performs a full sweep that prunes the expired material.
      vi.setSystemTime(expiresAt);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(2);
      expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

      // With no sealed tokens remaining, later alarms reuse the empty memo.
      vi.setSystemTime(expiresAt + 60_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(scans).toBe(2);
      const remaining = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => sealedCount(state)
      );
      expect(remaining).toBe(0);
    } finally {
      await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
        (state.storage.kv as { list: typeof originalList }).list = originalList;
      });
    }
  });

  it('does not memoize a sweep with a failed revocation', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_420_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const expiresAt = Date.parse(issued((await mint()).result).expiresAt);
    await replicateSealedRevocation(3);
    // One failure out of three stays below the majority that would trigger a backoff.
    installed.faults.deleteResponses = [{ status: 502 }];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();

    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(3);
    const afterFirst = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      async (_instance, state) => ({
        alarm: await state.storage.getAlarm(),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
        sealed: sealedCount(state),
      })
    );
    expect(afterFirst.backoff).toBeUndefined();
    expect(afterFirst.sealed).toBe(1);
    expect(afterFirst.alarm).toBeLessThan(expiresAt);

    // Because the failed revocation prevented memoization, the next check retries it promptly.
    vi.setSystemTime(start + 60_001);
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(4);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => sealedCount(state)
    );
    expect(remaining).toBe(0);
  });

  it('adds migration 0003 partial index for unsealed rows and preserves existing rows and hourly counts', async () => {
    expect(migrations.journal.entries).toHaveLength(4);
    expect(migrations.journal.entries[3]?.tag).toBe('0003_github_app_token_created_at');
    const migration = migrations.migrations.m0003;
    expect(migration).toContain('CREATE INDEX');
    expect(migration).toContain('WHERE "github_app_token"."sealed_token" IS NULL');
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec('DROP INDEX `github_app_token_created_at`');
      state.storage.sql.exec(
        `INSERT INTO github_app_token (workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token)
         VALUES ('ci-app-token', '1', null, 'kilo-maintainer', '["Kilo-Org/widgets"]', '{"contents":"read"}', 'minted', 1000, 5000, null, '{"iv":"a","ciphertext":"b"}'),
                ('ci-app-token', '2', null, 'kilo-maintainer', '["Kilo-Org/widgets"]', '{"contents":"read"}', 'failed', 2000, 6000, null, null)`
      );
      state.storage.sql.exec(migration ?? '');
      const rows = state.storage.sql
        .exec<{ count: number; hourly: number }>(
          `SELECT count(*) AS count, sum(CASE WHEN created_at > 1000 THEN 1 ELSE 0 END) AS hourly FROM github_app_token`
        )
        .one();
      expect(rows).toEqual({ count: 2, hourly: 1 });
      const plan = (query: string) =>
        state.storage.sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map(row => row.detail)
          .join(' | ');
      expect(
        plan(
          'SELECT created_at FROM github_app_token WHERE sealed_token IS NULL ORDER BY created_at ASC LIMIT 1'
        )
      ).toContain('github_app_token_created_at');
      expect(
        plan('DELETE FROM github_app_token WHERE created_at < 3000 AND sealed_token IS NULL')
      ).toContain('github_app_token_created_at');
    });
  });

  it('matches selectGithubAppTokenGrant during revocation with prepared per-workload grants', () => {
    const basePolicy = authority.policies.get(config.environment, 'ci-app-token');
    const baseGrant = basePolicy === null ? undefined : githubAppTokenGrant(basePolicy);
    if (baseGrant === undefined) throw new Error('missing fixture grant');
    const grants: GithubAppTokenGrant[] = [
      baseGrant,
      {
        ...baseGrant,
        repositories: ['Kilo-Org/Other'],
        permissions: { issues: 'read' },
      },
      {
        ...baseGrant,
        repositories: ['Kilo-Org/Org'],
        permissions: { members: 'read' },
      },
      {
        ...baseGrant,
        installation: 'kwf-readonly',
        repositories: ['Kilo-Org/Tools'],
        permissions: { contents: 'write' },
      },
    ];
    const prepared = prepareGithubAppTokenGrants(grants);
    expect([...prepared.keys()]).toEqual(['kilo-maintainer', 'kwf-readonly']);
    const cases: Array<{
      installation: string;
      repositories: string[];
      permissions: Record<string, 'read' | 'write'>;
    }> = [
      {
        installation: 'kilo-maintainer',
        repositories: ['kilo-org/WIDGETS'],
        permissions: { contents: 'read', metadata: 'read' },
      },
      {
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/widgets'],
        permissions: { contents: 'write' },
      },
      {
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/widgets'],
        permissions: {},
      },
      {
        installation: 'kilo-maintainer',
        repositories: [],
        permissions: { members: 'read' },
      },
      {
        installation: 'kilo-maintainer',
        repositories: [],
        permissions: { contents: 'read' },
      },
      {
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/Other'],
        permissions: { contents: 'read' },
      },
      {
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/Other'],
        permissions: { issues: 'read', metadata: 'read' },
      },
      {
        installation: 'kilo-maintainer',
        repositories: ['Kilo-Org/unknown'],
        permissions: { contents: 'read' },
      },
      {
        installation: 'kwf-readonly',
        repositories: ['kilo-org/tools'],
        permissions: { contents: 'write', metadata: 'read' },
      },
      {
        installation: 'kwf-readonly',
        repositories: ['Kilo-Org/widgets'],
        permissions: { contents: 'write' },
      },
    ];
    for (const allowImplicitMetadataRead of [false, true]) {
      for (const item of cases) {
        const selected = selectGithubAppTokenGrant(
          grants.filter(grant => grant.installation === item.installation),
          { repositories: item.repositories, permissions: item.permissions },
          allowImplicitMetadataRead
        );
        expect(
          isGithubAppTokenGrantCovered(
            prepared.get(item.installation),
            item.repositories,
            item.permissions,
            allowImplicitMetadataRead
          )
        ).toBe(selected !== null);
      }
    }
  });

  it('resolves each distinct workload once per revocation sweep', async () => {
    fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    issued((await mint()).result);
    await replicateSealedRevocation(4);
    let policyReads = 0;
    const base = authority.policies;
    GithubAppTokenDO.policyIndexOverride = {
      ...base,
      get: (environment, workload) => {
        if (workload === 'ci-app-token') policyReads += 1;
        return base.get(environment, workload);
      },
    };
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(policyReads).toBe(1);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => sealedCount(state)
    );
    expect(remaining).toBe(4);
  });

  it('invalidates cached verified revocations when the policy index changes', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    // The first alarm verifies and caches the covered row (and memoizes the clean sweep).
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    // Withdrawing the grant changes the policy index; the non-memoized sweep must revoke the
    // token instead of reusing the verified entry cached under the previous policy.
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.path).toBe('/installation/token');
    expect(deletes[0]?.authorization).toBe(`token ${token.token}`);
  });

  it('revalidates cached verified revocations on row mismatch and clears expired rows before parsing sealed JSON', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_430_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    expect(MAX_VERIFIED_REVOCATION_CACHE_ENTRIES).toBe(2048);
    expect(VERIFIED_REVOCATION_CACHE_TTL_MS).toBe(5 * 60_000);

    // First sweep verifies and caches the covered row.
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    // Force a non-memoized sweep within the TTL with unchanged rows: no revocation.
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.kv.put('github-token-revoke-cursor', 'sql:0');
    });
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    // Change metadata in SQL without changing the policy: the cache entry no longer matches
    // the row, so the row is revalidated and revoked as uncovered.
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE github_app_token SET repositories = '["Kilo-Org/other"]' WHERE sealed_token IS NOT NULL`
      );
      state.storage.kv.put('github-token-revoke-cursor', 'sql:0');
    });
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);

    // An expired row with malformed sealed JSON is cleared by its expiry without parsing JSON.
    vi.setSystemTime(start + 2_000);
    const parseSpy = vi.spyOn(JSON, 'parse');
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec('DELETE FROM github_app_token');
      state.storage.sql.exec(
        `INSERT INTO github_app_token (workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at, policy_identity_digest, sealed_token)
         VALUES ('ci-app-token', '1', null, 'kilo-maintainer', '["Kilo-Org/widgets"]', '{"contents":"read"}', 'minted', ?, ?, null, '{bad')`,
        start,
        start + 1_000
      );
      state.storage.kv.put('github-token-revoke-cursor', 'sql:0');
    });
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
    expect(parseSpy.mock.calls.filter(([value]) => value === '{bad')).toEqual([]);
    const sealed = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ sealed_token: string | null }>('SELECT sealed_token FROM github_app_token')
          .one().sealed_token
    );
    expect(sealed).toBeNull();
  });

  it('mints an org-only members:read token when GitHub omits repositories, keeps it on alarm while granted, and revokes it once withdrawn', async () => {
    const orgPolicy = loadPolicies({
      'ci-app-token.yaml': `
workload: ci-app-token
environments: [development]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/kilocode]
    permissions:
      members: read
    maxPerHour: 4
`,
    });
    GithubAppTokenDO.policyIndexOverride = orgPolicy;
    const installed = fake();
    installed.faults.editAnswer = answer => {
      delete answer.repositories;
      answer.permissions = { members: 'read' };
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => undefined,
      props: {},
    };
    const response = await handleRequest(
      new Request(`${config.issuer}${TOKEN_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await signToken(github, JOB_CLAIMS)}` },
        body: JSON.stringify({
          repositories: ['Kilo-Org/kilocode'],
          permissions: { members: 'read' },
        }),
      }),
      env,
      ctx as unknown as ExecutionContext,
      { scopes: {}, policies: orgPolicy }
    );
    expect(response.status).toBe(200);
    const token = issued(GithubAppTokenResultSchema.parse(await response.json()));
    const audit = await objectEvents();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.type).toBe('ai.kilo.sts.github_app_token.minted');
    expect(audit[0]?.data.attributes.repositories).toEqual([]);
    expect(audit[0]?.data.attributes.permissions).toEqual(['members:read']);

    // Still granted: alarm revalidation must not falsely revoke the org-only token.
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    // Once withdrawn, alarm revokes the org-only token.
    GithubAppTokenDO.policyIndexOverride = {
      ...orgPolicy,
      get: (environment, workload) => {
        const policy = orgPolicy.get(environment, workload);
        return policy !== null && workload === 'ci-app-token' ? { ...policy, dynamic: [] } : policy;
      },
    };
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe('/installation/token');
    expect(deletes[0].authorization).toBe(`token ${token.token}`);
  });

  it('revokes an outstanding token when policy.identity is narrowed without changing its grant', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    const sealedDigest = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ policy_identity_digest: string | null }>(
            'SELECT policy_identity_digest FROM github_app_token WHERE sealed_token IS NOT NULL'
          )
          .one().policy_identity_digest
    );
    expect(sealedDigest).toBe(
      await fixtureSweepIdentityDigest(authority.policies, config.environment, 'ci-app-token')
    );
    // Still covered: unchanged identity and grant revoke nothing.
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    // Narrow only policy.identity (refs); the github-app-token grant is unchanged.
    GithubAppTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) => {
        const policy = authority.policies.get(environment, workload);
        return policy !== null &&
          workload === 'ci-app-token' &&
          policy.identity.kind === 'github-oidc'
          ? {
              ...policy,
              identity: { ...policy.identity, refs: ['refs/heads/release'] },
            }
          : policy;
      },
    };
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe('/installation/token');
    expect(deletes[0].authorization).toBe(`token ${token.token}`);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => sealedCount(state)
    );
    expect(remaining).toBe(0);
  });

  it('revokes the minted token and returns unavailable when revocation material cannot be persisted', async () => {
    const installed = fake();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const encryptSpy = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockRejectedValueOnce(new Error('seal failed'));
    try {
      const { status, result } = await mint();
      expect(status).toBe(503);
      expect(result).toMatchObject({ status: 'unavailable' });
    } finally {
      encryptSpy.mockRestore();
    }
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe('/installation/token');
    const row = await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ state: string; sealed_token: string | null }>(
          'SELECT state, sealed_token FROM github_app_token'
        )
        .one()
    );
    expect(row).toEqual({ state: 'failed', sealed_token: null });
  });

  it('revokes a pre-existing sealed entry without policyIdentityDigest on the first sweep, even with an unchanged policy', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE github_app_token SET policy_identity_digest = NULL WHERE sealed_token IS NOT NULL'
      );
    });
    // Fail closed: a missing digest cannot prove the token was minted under the current
    // `policy.identity`, so the first post-deploy sweep revokes it even though the grant
    // and identity are unchanged since the (simulated) pre-deploy mint.
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe('/installation/token');
    expect(deletes[0].authorization).toBe(`token ${token.token}`);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => sealedCount(state)
    );
    expect(remaining).toBe(0);
  });

  it('revalidates and expires a legacy KV sealed sidecar without revoking a covered token', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_420_500_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const legacy = await moveSealedToLegacyKv('github-token-revoke:legacy');
    const expiresAt = legacy.expiresAt;

    // Covered by the unchanged grant: the legacy entry stays sealed and is never revoked.
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(
      await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) =>
        sealedCount(state)
      )
    ).toBe(1);

    // Past its expiry the legacy entry is pruned without a GitHub call.
    vi.setSystemTime(expiresAt);
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        sealed: sealedCount(state),
        legacy: [...state.storage.kv.list({ prefix: 'github-token-revoke:' })].length,
      })
    );
    expect(remaining).toEqual({ sealed: 0, legacy: 0 });
  });

  it('revokes a legacy KV sealed sidecar without policyIdentityDigest on the first sweep', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await moveSealedToLegacyKv('github-token-revoke:legacy');
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      const legacy = {
        ...(state.storage.kv.get<Record<string, unknown>>('github-token-revoke:legacy') ?? {}),
      };
      delete legacy.policyIdentityDigest;
      state.storage.kv.put('github-token-revoke:legacy', legacy);
    });
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.authorization).toBe(`token ${token.token}`);
    expect(
      await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) =>
        sealedCount(state)
      )
    ).toBe(0);
  });

  it('keeps a live sealed row past the hourly window without spinning and prunes it after expiry', async () => {
    fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_420_600_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const token = issued((await mint()).result);
    const extendedExpiry = Date.parse(token.expiresAt) + 600_000;
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE github_app_token SET expires_at = ? WHERE sealed_token IS NOT NULL',
        extendedExpiry
      );
    });

    // Past the row retention window, the live sealed row is preserved and the alarm is not set
    // to spin one second ahead.
    vi.setSystemTime(start + GITHUB_APP_TOKEN_ROW_RETENTION_MS + 1_000);
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    const kept = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      async (_instance, state) => ({
        rows: state.storage.sql
          .exec<{ count: number }>('SELECT count(*) AS count FROM github_app_token')
          .one().count,
        alarm: await state.storage.getAlarm(),
      })
    );
    expect(kept.rows).toBe(1);
    expect(kept.alarm).toBeGreaterThan(Date.now() + 1_000);

    // At expiry the sealed material clears and the old row is pruned in the same sweep.
    vi.setSystemTime(extendedExpiry);
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(
      await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ count: number }>('SELECT count(*) AS count FROM github_app_token')
            .one().count
      )
    ).toBe(0);
  });

  it('revokes a legacy KV sealed token past the first kv.list page when its grant is withdrawn', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    const sealed = await moveSealedToLegacyKv('github-token-revoke:original');
    // Move the one real legacy entry behind 1005 expired fillers (sorted before it), delete the
    // original key, and withdraw the grant: only a paginated sweep reaches the real entry.
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.kv.delete('github-token-revoke:original');
      for (let index = 0; index < 1005; index += 1) {
        state.storage.kv.put(`github-token-revoke:0-${String(index).padStart(4, '0')}`, {
          sealed: { iv: 'x', ciphertext: 'y' },
          workload: 'ci-app-token',
          installation: 'kilo-maintainer',
          repositories: [],
          permissions: {},
          expiresAt: 1,
        });
      }
      state.storage.kv.put('github-token-revoke:zzzz-last', sealed);
    });
    const listCalls: Array<{ limit?: number; startAfter?: string }> = [];
    const originalList = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => {
        const orig = state.storage.kv.list.bind(state.storage.kv);
        // Mirror Cloudflare's 1000-entry default page cap when `limit` is omitted so an
        // unpaginated `kv.list({ prefix })` call stops at the first 1000 fillers.
        (state.storage.kv as { list: typeof orig }).list = ((options?: {
          prefix?: string;
          limit?: number;
          startAfter?: string;
        }) => {
          listCalls.push({ limit: options?.limit, startAfter: options?.startAfter });
          return orig({ ...options, limit: Math.min(options?.limit ?? 1000, 1000) });
        }) as typeof orig;
        return orig;
      }
    );
    GithubAppTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) => {
        const policy = authority.policies.get(environment, workload);
        return policy !== null && workload === 'ci-app-token' ? { ...policy, dynamic: [] } : policy;
      },
    };
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
      await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
        (state.storage.kv as { list: typeof originalList }).list = originalList;
      });
    }
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
    expect(listCalls[1]?.startAfter).toBeDefined();
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe('/installation/token');
    expect(deletes[0].authorization).toBe(`token ${token.token}`);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => sealedCount(state)
    );
    expect(remaining).toBe(0);
  });

  it('resumes a legacy KV revoke sweep past the per-alarm page budget on the next alarm', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    const sealed = await moveSealedToLegacyKv('github-token-revoke:original');
    const fillers = MAX_REVOKE_PAGES_PER_ALARM * 1000 + 5;
    await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) => {
      state.storage.kv.delete('github-token-revoke:original');
      for (let index = 0; index < fillers; index += 1) {
        state.storage.kv.put(`github-token-revoke:0-${String(index).padStart(4, '0')}`, {
          sealed: { iv: 'x', ciphertext: 'y' },
          workload: 'ci-app-token',
          installation: 'kilo-maintainer',
          repositories: [],
          permissions: {},
          expiresAt: 1,
        });
      }
      state.storage.kv.put('github-token-revoke:zzzz-last', sealed);
    });
    GithubAppTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) => {
        const policy = authority.policies.get(environment, workload);
        return policy !== null && workload === 'ci-app-token' ? { ...policy, dynamic: [] } : policy;
      },
    };
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      // Budget spent: the real entry past the scanned pages is not revoked yet, the cursor
      // is persisted, and a prompt follow-up alarm is scheduled.
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
      const cursor = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => state.storage.kv.get<string>('github-token-revoke-cursor')
      );
      expect(cursor).toBe(
        `github-token-revoke:0-${String(MAX_REVOKE_PAGES_PER_ALARM * 1000 - 1).padStart(4, '0')}`
      );
      const nextAlarm = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => state.storage.getAlarm()
      );
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].authorization).toBe(`token ${token.token}`);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        sealed: sealedCount(state),
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
      })
    );
    expect(remaining).toEqual({ sealed: 0, cursor: undefined });
  });

  it('bounds token revocations per alarm and resumes from the persisted cursor', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const afterFirst = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          cursor: state.storage.kv.get<string>('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(afterFirst.cursor).toBe(`sql:${MAX_REVOKES_PER_ALARM}`);
      expect(afterFirst.sealed).toBe(total - MAX_REVOKES_PER_ALARM);
      expect(afterFirst.nextAlarm).not.toBeNull();
      expect(afterFirst.nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);

      // The prompt follow-up alarm resumes after the cursor and finishes the sweep.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(total);
    expect(deletes.every(call => call.authorization === `token ${token.token}`)).toBe(true);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0 });
  });

  it('dispatches due revocations concurrently within one alarm', async () => {
    const installed = fake();
    installed.faults.deleteDelayMs = 25;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    issued((await mint()).result);
    const count = 3;
    await replicateSealedRevocation(count);
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(count);
    expect(installed.deleteInFlight.max).toBe(count);
    expect(installed.deleteInFlight.current).toBe(0);
  });

  it('progresses past a failed revocation and retries its sealed token on a later sweep', async () => {
    const installed = fake();
    installed.faults.deleteStatuses = [500];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      // The failed revocation neither aborts its batch nor blocks cursor persistence: the
      // remaining confirmed entries are deleted, while the failure and unattempted entry stay.
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const afterFirst = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          cursor: state.storage.kv.get<string>('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(afterFirst.cursor).toBe(`sql:${MAX_REVOKES_PER_ALARM}`);
      expect(afterFirst.sealed).toBe(2);
      // A lone transient failure without a rate-limit signal or Retry-After stays a minority:
      // it must not stall the sweep with a revocation backoff.
      expect(afterFirst.backoff).toBeUndefined();
      expect(afterFirst.nextAlarm).not.toBeNull();
      expect(afterFirst.nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);

      // Resume past the cursor: the unattempted entry is revoked, the failed one stays sealed.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM + 1
      );
      const afterSecond = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(afterSecond).toEqual({ cursor: undefined, sealed: 1 });

      // The next revalidation cycle retries the failed token and deletes its material.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(total + 1);
    expect(deletes.every(call => call.authorization === `token ${token.token}`)).toBe(true);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0 });
  });

  it.each([
    ['forbidden', 'Resource not accessible by integration secret raw-forbidden-detail'],
    [
      'ip_allow_list',
      'The Kilo-Org organization has an IP allow list enabled secret raw-ip-allow-detail',
    ],
    ['installation_suspended', 'This installation has been suspended secret raw-suspended-detail'],
  ] as const)(
    'does not back off on a full revocation batch of non-rate-limit 403 %s responses without Retry-After',
    async (cause, message) => {
      const installed = fake();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const start = 1_800_110_000_000;
      vi.useFakeTimers();
      vi.setSystemTime(start);
      const token = issued((await mint()).result);
      const total = MAX_REVOKES_PER_ALARM + 1;
      await replicateSealedRevocation(total);
      installed.faults.deleteResponses = Array.from({ length: MAX_REVOKES_PER_ALARM }, () => ({
        status: 403,
        body: JSON.stringify({ message }),
      }));
      GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
      try {
        await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
        expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
          MAX_REVOKES_PER_ALARM
        );
        const afterFirst = await runInDurableObject(
          getGithubAppTokenStub(env, config),
          async (_instance, state) => ({
            backoff: state.storage.kv.get('github-token-revoke-backoff'),
            cursor: state.storage.kv.get<string>('github-token-revoke-cursor'),
            sealed: sealedCount(state),
            nextAlarm: await state.storage.getAlarm(),
          })
        );
        // A full batch of non-rate-limit 403s without Retry-After is not a rate limit or a
        // transient outage: it must neither persist backoff nor clear the cursor. The prompt
        // continuation alarm resumes past the failed batch to revoke the unattempted token.
        expect(afterFirst.backoff).toBeUndefined();
        expect(afterFirst.cursor).toBe(`sql:${MAX_REVOKES_PER_ALARM}`);
        expect(afterFirst.sealed).toBe(total);
        expect(afterFirst.nextAlarm).not.toBeNull();
        expect(afterFirst.nextAlarm).toBeLessThanOrEqual(start + 2_000);

        const logs = JSON.stringify(warn.mock.calls);
        expect(logs).toContain('"httpStatus":403');
        expect(logs).toContain(`"cause":"${cause}"`);
        expect(logs).not.toContain(message);

        await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
        expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
          MAX_REVOKES_PER_ALARM + 1
        );
        const afterSecond = await runInDurableObject(
          getGithubAppTokenStub(env, config),
          (_instance, state) => ({
            cursor: state.storage.kv.get('github-token-revoke-cursor'),
            sealed: sealedCount(state),
          })
        );
        expect(afterSecond).toEqual({ cursor: undefined, sealed: MAX_REVOKES_PER_ALARM });

        // The next revalidation sweep retries and clears the unconfirmed entries; a full
        // batch persists its cursor, so the following sweep clears that cursor.
        await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
        await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      } finally {
        GithubAppTokenDO.policyIndexOverride = authority.policies;
      }
      const deletes = installed.calls.filter(call => call.method === 'DELETE');
      expect(deletes).toHaveLength(total + MAX_REVOKES_PER_ALARM);
      expect(deletes.every(call => call.authorization === `token ${token.token}`)).toBe(true);
      const remaining = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(remaining).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    }
  );

  it('backs off when exactly half of a revocation batch fails transiently', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_070_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    await replicateSealedRevocation(4);
    installed.faults.deleteStatuses = [500, 500];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(4);
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // Two transient failures out of four are exactly half: this must persist backoff even
      // though there is no rate-limit signal or Retry-After.
      expect(first.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(2);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // An early wakeup during backoff must not dispatch revocations.
      vi.setSystemTime(start + 30_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(4);
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
        })
      );
      expect(early).toEqual({
        backoff: { until: start + 60_000, consecutiveFailures: 1 },
        sealed: 2,
      });

      // Once the backoff elapses, the two failed entries retry and clear the backoff.
      vi.setSystemTime(start + 60_001);
      installed.faults.deleteStatus = 204;
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(recovered).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(6);
  });

  it('continues without backoff when just under half of a full revocation batch fails transiently', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_080_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteStatuses = [500, 500];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const afterFirst = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get<string>('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // Two transient failures out of five are just under half: no backoff, the cursor stays
      // at the fifth entry so the unattempted entry is revoked promptly next.
      expect(afterFirst.backoff).toBeUndefined();
      expect(afterFirst.cursor).toBe(`sql:${MAX_REVOKES_PER_ALARM}`);
      expect(afterFirst.sealed).toBe(total - 3);
      expect(afterFirst.nextAlarm).not.toBeNull();
      expect(afterFirst.nextAlarm).toBeLessThanOrEqual(start + 2_000);

      // Resume past the cursor: the unattempted entry is revoked, the failed two stay sealed.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM + 1
      );
      const afterSecond = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(afterSecond).toEqual({ backoff: undefined, cursor: undefined, sealed: 2 });

      // The following sweep retries the two failed entries.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    // Every entry is attempted once, and the two transient failures are retried once each.
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(total + 2);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0 });
  });

  it('backs off when a strict majority of a partial revocation batch fails transiently', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_090_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteStatuses = [500, 500, 500];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // Three transient failures out of five are a strict majority: persist backoff and clear
      // the cursor so the failed batch is retried first after the backoff clears.
      expect(first.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(total - 2);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // An early wakeup during backoff must not dispatch revocations.
      vi.setSystemTime(start + 30_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );

      // Once the backoff elapses and upstream recovers, the remaining entries drain.
      vi.setSystemTime(start + 60_001);
      installed.faults.deleteStatus = 204;
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(recovered).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    // Every entry is attempted once, and the three transient failures are retried after the
    // backoff clears.
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(total + 3);
  });

  it('backs off on a 429 with Retry-After and skips revocations on early alarm wakeups', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteStatus = 429;
    installed.faults.deleteHeaders = { 'retry-after': '120' };
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(first.backoff).toEqual({ until: start + 120_000, consecutiveFailures: 1 });
      expect(first.sealed).toBe(total);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 120_000);

      // An early wakeup (for example the audit relay) must not issue outbound revocations.
      vi.setSystemTime(start + 60_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(early.backoff).toEqual({ until: start + 120_000, consecutiveFailures: 1 });
      expect(early.nextAlarm).toBeGreaterThanOrEqual(start + 120_000);

      // Once Retry-After elapses and upstream recovers, the retried batch clears the backoff.
      vi.setSystemTime(start + 120_001);
      installed.faults.deleteStatus = 204;
      installed.faults.deleteHeaders = {};
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(recovered.backoff).toBeUndefined();
      expect(recovered.sealed).toBe(total - MAX_REVOKES_PER_ALARM);
      expect(recovered.nextAlarm).not.toBeNull();
      expect(recovered.nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
      total + MAX_REVOKES_PER_ALARM
    );
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('retains the maximum Retry-After across a concurrent revocation batch despite completion order', async () => {
    const installed = fake();
    const start = 1_800_040_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);

    // The 300s response answers first; the shorter Retry-After, null and confirmed responses
    // answer afterwards so a last-writer-wins aggregation would record a shorter delay.
    installed.faults.deleteResponses = [
      { status: 429, headers: { 'retry-after': '90' }, delayMs: 100 },
      { status: 429, headers: { 'retry-after': '300' }, delayMs: 50 },
      {
        status: 503,
        headers: { 'retry-after': '120' },
        body: 'upstream unavailable',
        delayMs: 150,
      },
      { status: 500, delayMs: 200 },
      { status: 204, delayMs: 250 },
    ];
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));

      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      expect(installed.deleteInFlight).toEqual({ current: 0, max: MAX_REVOKES_PER_ALARM });
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(first.backoff).toEqual({ until: start + 300_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(total - 1);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 300_000);

      // Shorter Retry-After windows have elapsed, but the maximum still holds the batch back.
      vi.setSystemTime(start + 120_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(early.backoff).toEqual({ until: start + 300_000, consecutiveFailures: 1 });
      expect(early.cursor).toBeUndefined();
      expect(early.sealed).toBe(total - 1);
      expect(early.nextAlarm).not.toBeNull();
      expect(early.nextAlarm).toBeGreaterThanOrEqual(start + 300_000);

      // Once the full 300s window elapses and upstream recovers, the remaining items revoke.
      vi.setSystemTime(start + 300_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(recovered.backoff).toBeUndefined();
      expect(recovered.sealed).toBe(0);
      expect(recovered.nextAlarm).not.toBeNull();
      expect(recovered.nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
      MAX_REVOKES_PER_ALARM + total - 1
    );
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('backs off on a minority secondary rate limit and recovers after the default wait', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_050_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteResponses = [
      {
        status: 403,
        body: JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }),
      },
      ...Array.from({ length: MAX_REVOKES_PER_ALARM - 1 }, () => ({ status: 204 })),
    ];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // One rate-limited response in the batch backs off even though the other four were
      // revoked; the cursor is cleared so the failed and unattempted entries are retried next.
      expect(first.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(2);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // An early wakeup during backoff must not dispatch revocations.
      vi.setSystemTime(start + 30_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
        })
      );
      expect(early).toEqual({
        backoff: { until: start + 60_000, consecutiveFailures: 1 },
        cursor: undefined,
      });

      // After the backoff elapses, the remaining entries revoke and the backoff clears.
      vi.setSystemTime(start + 60_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(recovered).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
      MAX_REVOKES_PER_ALARM + 2
    );
  });

  it('backs off on a minority non-rate-limit Retry-After response and recovers after it elapses', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_060_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteResponses = [
      { status: 503, headers: { 'retry-after': '120' }, body: 'upstream unavailable' },
      ...Array.from({ length: MAX_REVOKES_PER_ALARM - 1 }, () => ({ status: 204 })),
    ];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // A minority 503 carrying Retry-After backs off for at least that window despite the
      // other four revocations succeeding, and clears the cursor to retry the failed item.
      expect(first.backoff).toEqual({ until: start + 120_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(2);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 120_000);

      // An early wakeup during the Retry-After window must not dispatch revocations.
      vi.setSystemTime(start + 60_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
        })
      );
      expect(early).toEqual({
        backoff: { until: start + 120_000, consecutiveFailures: 1 },
        cursor: undefined,
      });

      // Once the window elapses and upstream recovers, the retried batch clears the backoff.
      vi.setSystemTime(start + 120_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(recovered).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
      MAX_REVOKES_PER_ALARM + 2
    );
  });

  it('applies capped exponential backoff across consecutive 502 outages and recovers', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_100_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteStatus = 502;
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get<{ until: number; consecutiveFailures: number }>(
            'github-token-revoke-backoff'
          ),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(first.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // A wakeup during backoff dispatches no DELETE calls.
      vi.setSystemTime(start + 30_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );

      // A second consecutive outage doubles the backoff.
      vi.setSystemTime(start + 60_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 2
      );
      const second = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get<{ until: number; consecutiveFailures: number }>(
            'github-token-revoke-backoff'
          ),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(second.backoff).toEqual({
        until: start + 60_001 + 120_000,
        consecutiveFailures: 2,
      });
      expect(second.nextAlarm).not.toBeNull();
      expect(second.nextAlarm).toBeGreaterThanOrEqual(start + 60_001 + 120_000);

      // Recovery revokes the failed batch and clears the persisted backoff.
      vi.setSystemTime(start + 60_001 + 120_001);
      installed.faults.deleteStatus = 204;
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 3
      );
      const recovering = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(recovering.backoff).toBeUndefined();
      expect(recovering.sealed).toBe(total - MAX_REVOKES_PER_ALARM);
      expect(recovering.nextAlarm).not.toBeNull();
      expect(recovering.nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(total + 10);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('escalates revocation backoff exponentially past a short Retry-After across consecutive 429 sweeps and recovers', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_200_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteStatus = 429;
    installed.faults.deleteHeaders = { 'retry-after': '30' };
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    const firstUntil = start + 60_000;
    const secondStart = firstUntil + 1;
    const secondUntil = secondStart + 120_000;
    const thirdStart = secondUntil;
    const thirdUntil = thirdStart + 240_000;
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // The 30s Retry-After is shorter than the 60s exponential base delay: the larger wins.
      expect(first.backoff).toEqual({ until: firstUntil, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(firstUntil);

      // The short Retry-After has elapsed, but the exponential delay still blocks revocations.
      vi.setSystemTime(start + 30_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const firstEarly = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(firstEarly.backoff).toEqual({ until: firstUntil, consecutiveFailures: 1 });
      expect(firstEarly.nextAlarm).toBeGreaterThanOrEqual(firstUntil);

      // A second consecutive 429 doubles the backoff to 120s rather than falling back to 30s.
      vi.setSystemTime(secondStart);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 2
      );
      const second = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(second.backoff).toEqual({ until: secondUntil, consecutiveFailures: 2 });
      expect(second.cursor).toBeUndefined();
      expect(second.nextAlarm).not.toBeNull();
      expect(second.nextAlarm).toBeGreaterThanOrEqual(secondUntil);

      // The short Retry-After window is over, but the escalated backoff still holds.
      vi.setSystemTime(secondStart + 30_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 2
      );
      const secondEarly = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(secondEarly.backoff).toEqual({ until: secondUntil, consecutiveFailures: 2 });
      expect(secondEarly.nextAlarm).toBeGreaterThanOrEqual(secondUntil);

      // A third consecutive 429 doubles the backoff again to 240s.
      vi.setSystemTime(thirdStart);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 3
      );
      const third = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(third.backoff).toEqual({ until: thirdUntil, consecutiveFailures: 3 });
      expect(third.cursor).toBeUndefined();
      expect(third.nextAlarm).not.toBeNull();
      expect(third.nextAlarm).toBeGreaterThanOrEqual(thirdUntil);

      // The short Retry-After window is over, but the 240s backoff still holds.
      vi.setSystemTime(thirdStart + 30_001);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 3
      );
      const thirdEarly = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(thirdEarly.backoff).toEqual({ until: thirdUntil, consecutiveFailures: 3 });
      expect(thirdEarly.nextAlarm).toBeGreaterThanOrEqual(thirdUntil);

      // Once the escalated backoff expires and upstream recovers, the retried batch clears it.
      vi.setSystemTime(thirdUntil + 1);
      installed.faults.deleteStatus = 204;
      installed.faults.deleteHeaders = {};
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM * 4
      );
      const recovering = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(recovering.backoff).toBeUndefined();
      expect(recovering.sealed).toBe(total - MAX_REVOKES_PER_ALARM);
      expect(recovering.nextAlarm).not.toBeNull();
      expect(recovering.nextAlarm).toBeLessThanOrEqual(Date.now() + 2_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(total + 15);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('persists and doubles backoff across consecutive transport failures during revocation and recovers', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_300_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    await replicateSealedRevocation(4);
    installed.faults.deleteResponses = [{ transportError: true }, { transportError: true }];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(4);
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(first.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(2);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // An early wakeup during backoff must not dispatch revocations.
      vi.setSystemTime(start + 30_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(4);
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(early.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(early.sealed).toBe(2);
      expect(early.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // A second consecutive transport outage doubles the backoff.
      vi.setSystemTime(start + 60_001);
      installed.faults.deleteResponses = [{ transportError: true }, { transportError: true }];
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(6);
      const second = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(second.backoff).toEqual({
        until: start + 60_001 + 120_000,
        consecutiveFailures: 2,
      });
      expect(second.cursor).toBeUndefined();
      expect(second.sealed).toBe(2);
      expect(second.nextAlarm).not.toBeNull();
      expect(second.nextAlarm).toBeGreaterThanOrEqual(start + 60_001 + 120_000);

      // A wakeup during the escalated backoff still dispatches no DELETE calls.
      vi.setSystemTime(start + 60_001 + 30_000);
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(6);

      // Recovery revokes the retained entries and clears the persisted backoff.
      vi.setSystemTime(start + 60_001 + 120_001);
      installed.faults.deleteResponses = [];
      installed.faults.deleteStatus = 204;
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(8);
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(recovered).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('retains sealed entries and escalates backoff across relay refusals during revocation and recovers', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const relayEnv = {
      ...env,
      GITHUB_APP_RELAY_URL: 'https://github-app-relay.sts-test.invalid/sts-github-app',
    };
    const start = 1_800_400_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    await replicateSealedRevocation(4);
    const deletes = () => installed.calls.filter(call => call.method === 'DELETE');
    const relay401: DeleteResponse = {
      status: 401,
      headers: { [GITHUB_RELAY_ERROR_HEADER]: 'expired' },
    };
    installed.faults.deleteResponses = [relay401, relay401, relay401, relay401];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runRelayAlarm(relayEnv);
      expect(deletes()).toHaveLength(4);
      expect(
        deletes().every(
          call =>
            call.origin === 'https://github-app-relay.sts-test.invalid' &&
            call.relayAuthorization?.startsWith('Bearer ') === true
        )
      ).toBe(true);
      const first = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      // A relay 401 is a refusal, not GitHub saying the token was already revoked: keep all
      // four sealed entries, persist backoff, and drop the cursor.
      expect(first.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(first.cursor).toBeUndefined();
      expect(first.sealed).toBe(4);
      expect(first.nextAlarm).not.toBeNull();
      expect(first.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // An early wakeup during backoff must not dispatch revocations.
      vi.setSystemTime(start + 30_000);
      await runRelayAlarm(relayEnv);
      expect(deletes()).toHaveLength(4);
      const early = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(early.backoff).toEqual({ until: start + 60_000, consecutiveFailures: 1 });
      expect(early.sealed).toBe(4);
      expect(early.nextAlarm).toBeGreaterThanOrEqual(start + 60_000);

      // A 403 without relay upstream provenance is also a relay refusal and doubles the backoff.
      vi.setSystemTime(start + 60_001);
      installed.faults.omitRelayUpstreamHeader = true;
      installed.faults.deleteResponses = [
        { status: 403, body: JSON.stringify({ error: 'not_allowed' }) },
        { status: 403, body: JSON.stringify({ error: 'not_allowed' }) },
        { status: 403, body: JSON.stringify({ error: 'not_allowed' }) },
        { status: 403, body: JSON.stringify({ error: 'not_allowed' }) },
      ];
      await runRelayAlarm(relayEnv);
      expect(deletes()).toHaveLength(8);
      const second = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(second.backoff).toEqual({
        until: start + 60_001 + 120_000,
        consecutiveFailures: 2,
      });
      expect(second.cursor).toBeUndefined();
      expect(second.sealed).toBe(4);
      expect(second.nextAlarm).not.toBeNull();
      expect(second.nextAlarm).toBeGreaterThanOrEqual(start + 60_001 + 120_000);

      // A wakeup during the escalated backoff still dispatches no DELETE calls.
      vi.setSystemTime(start + 60_001 + 30_000);
      await runRelayAlarm(relayEnv);
      expect(deletes()).toHaveLength(8);

      // Recovery revokes the retained entries and clears the persisted backoff.
      vi.setSystemTime(start + 60_001 + 120_001);
      installed.faults.omitRelayUpstreamHeader = false;
      installed.faults.deleteResponses = [];
      installed.faults.deleteStatus = 204;
      await runRelayAlarm(relayEnv);
      expect(deletes()).toHaveLength(12);
      const recovered = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(recovered).toEqual({ backoff: undefined, cursor: undefined, sealed: 0 });
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('continues without backoff when a minority of a full revocation batch fails by transport', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = 1_800_500_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    installed.faults.deleteResponses = [{ transportError: true }, { transportError: true }];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM
      );
      const afterFirst = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get<string>('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(afterFirst.backoff).toBeUndefined();
      expect(afterFirst.cursor).toBe(`sql:${MAX_REVOKES_PER_ALARM}`);
      expect(afterFirst.sealed).toBe(total - 3);
      expect(afterFirst.nextAlarm).not.toBeNull();
      expect(afterFirst.nextAlarm).toBeLessThanOrEqual(start + 2_000);

      // Resume past the cursor: the unattempted entry is revoked, the failed two stay sealed.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
      expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(
        MAX_REVOKES_PER_ALARM + 1
      );
      const afterSecond = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(afterSecond).toEqual({ backoff: undefined, cursor: undefined, sealed: 2 });

      // The following sweep retries the two failed entries.
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(total + 2);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('continues without backoff when a minority of a full revocation batch is refused by the relay', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const relayEnv = {
      ...env,
      GITHUB_APP_RELAY_URL: 'https://github-app-relay.sts-test.invalid/sts-github-app',
    };
    const start = 1_800_600_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(start);
    issued((await mint()).result);
    const total = MAX_REVOKES_PER_ALARM + 1;
    await replicateSealedRevocation(total);
    const relay401: DeleteResponse = {
      status: 401,
      headers: { [GITHUB_RELAY_ERROR_HEADER]: 'expired' },
    };
    installed.faults.deleteResponses = [relay401, relay401];
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runRelayAlarm(relayEnv);
      const deletes = () => installed.calls.filter(call => call.method === 'DELETE');
      expect(deletes()).toHaveLength(MAX_REVOKES_PER_ALARM);
      const afterFirst = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        async (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get<string>('github-token-revoke-cursor'),
          sealed: sealedCount(state),
          nextAlarm: await state.storage.getAlarm(),
        })
      );
      expect(afterFirst.backoff).toBeUndefined();
      expect(afterFirst.cursor).toBe(`sql:${MAX_REVOKES_PER_ALARM}`);
      expect(afterFirst.sealed).toBe(total - 3);
      expect(afterFirst.nextAlarm).not.toBeNull();
      expect(afterFirst.nextAlarm).toBeLessThanOrEqual(start + 2_000);

      // Resume past the cursor: the unattempted entry is revoked, the refused two stay sealed.
      await runRelayAlarm(relayEnv);
      expect(deletes()).toHaveLength(MAX_REVOKES_PER_ALARM + 1);
      const afterSecond = await runInDurableObject(
        getGithubAppTokenStub(env, config),
        (_instance, state) => ({
          backoff: state.storage.kv.get('github-token-revoke-backoff'),
          cursor: state.storage.kv.get('github-token-revoke-cursor'),
          sealed: sealedCount(state),
        })
      );
      expect(afterSecond).toEqual({ backoff: undefined, cursor: undefined, sealed: 2 });

      // The following sweep retries the two refused entries.
      await runRelayAlarm(relayEnv);
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(total + 2);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('deletes sealed material idempotently on a non-relay 401 already_revoked outcome', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await replicateSealedRevocation(3);
    installed.faults.deleteStatus = 401;
    GithubAppTokenDO.policyIndexOverride = withdrawnGrantIndex();
    try {
      await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    } finally {
      GithubAppTokenDO.policyIndexOverride = authority.policies;
    }
    const deletes = installed.calls.filter(call => call.method === 'DELETE');
    expect(deletes).toHaveLength(3);
    expect(deletes.every(call => call.authorization === `token ${token.token}`)).toBe(true);
    const remaining = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => ({
        cursor: state.storage.kv.get('github-token-revoke-cursor'),
        sealed: sealedCount(state),
        backoff: state.storage.kv.get('github-token-revoke-backoff'),
      })
    );
    expect(remaining).toEqual({ cursor: undefined, sealed: 0, backoff: undefined });
  });

  it('admits the largest valid contract request body up to the grant check', async () => {
    const installed = fake();
    const body = JSON.stringify(maxContractRequestBody());
    expect(new TextEncoder().encode(body).byteLength).toBe(GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES);
    const { status, result } = await mint(JOB_CLAIMS, body);
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(installed.calls.filter(call => call.method === 'POST')).toEqual([]);
  });

  it('narrows repositories and permissions to a subset', async () => {
    const installed = fake();
    const { status, result } = await mint(
      JOB_CLAIMS,
      JSON.stringify({
        repositories: ['KILO-ORG/Widgets'],
        permissions: { contents: 'read' },
      })
    );
    expect(status).toBe(200);
    issued(result);
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.body).toEqual({
      repositories: ['widgets'],
      permissions: { contents: 'read' },
    });
  });

  it('refuses a repository outside the grant without calling GitHub', async () => {
    const installed = fake();
    const { status, result } = await mint(
      JOB_CLAIMS,
      JSON.stringify({ repositories: ['Kilo-Org/other'] })
    );
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(installed.calls.filter(call => call.method === 'POST')).toEqual([]);
    const denied = await flushedDenials();
    expect(
      denied.filter(event => event.type === 'ai.kilo.sts.github_app_token.denied')
    ).toHaveLength(1);
  });

  it('refuses a permission outside the grant and a raised level', async () => {
    fake();
    for (const permissions of [{ actions: 'read' }, { issues: 'write' }]) {
      const { status, result } = await mint(JOB_CLAIMS, JSON.stringify({ permissions }));
      expect(status).toBe(403);
      expect(result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    }
  });

  it('refuses a workload whose policy holds no grant', async () => {
    const installed = fake();
    const { status, result } = await mint({
      ...JOB_CLAIMS,
      job_workflow_ref: PLAIN_WORKFLOW,
      workflow_ref: PLAIN_WORKFLOW,
    });
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
    expect(installed.calls).toEqual([]);
    const denied = await flushedDenials();
    expect(
      denied.filter(event => event.type === 'ai.kilo.sts.github_app_token.denied')
    ).toHaveLength(1);
  });

  it('refuses a grant whose installation has no matching policy grant', async () => {
    const installed = fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant: { ...grant, installation: 'kwf-readonly' },
      repositories: grant.repositories,
      permissions: grant.permissions,
      requestedAt: Date.now(),
    });
    expect(result).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
    expect(installed.calls).toEqual([]);
  });

  it('refuses when the App key is missing from the minting folder', async () => {
    const installed = fake();
    installed.faults.omitKey = true;
    const { status, result } = await mint();
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
    expect(installed.calls).toEqual([]);
  });

  it('refuses when the installation belongs to another App', async () => {
    const installed = fake();
    installed.faults.installationBody = {
      id: INSTALLATION_ID,
      app_slug: 'someone-else',
      account: { login: 'Kilo-Org' },
    };
    const { status, result } = await mint();
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
    expect(installed.calls.filter(call => call.method === 'POST')).toEqual([]);
  });

  it('maps a GitHub 422 to a non-retryable refusal and audits it', async () => {
    const installed = fake();
    installed.faults.createStatus = 422;
    const { status, result } = await mint();
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
    const [row] = await objectEvents();
    expect(row).toMatchObject({
      type: 'ai.kilo.sts.github_app_token.mint_failed',
      data: { outcome: 'failure', attributes: { outcome: 'refused', httpStatus: 422 } },
    });
  });

  it('maps a GitHub 429 to unavailable with its Retry-After', async () => {
    const installed = fake();
    installed.faults.createStatus = 429;
    const { status, result, response } = await mint();
    expect(status).toBe(503);
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(response.headers.get('retry-after')).toBe('90');
  });

  it('maps a GitHub 401 to not_configured', async () => {
    const installed = fake();
    installed.faults.createStatus = 401;
    const { status, result } = await mint();
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
  });

  it('drops the cached App key when GitHub refuses it on installation lookup', async () => {
    const installed = fake();
    installed.faults.installationStatus = 401;
    const refused = await mint();
    expect(refused.status).toBe(403);
    expect(refused.result).toEqual({ status: 'denied', reason: 'not_configured' });
    expect(installed.manager.reads).toHaveLength(1);

    installed.faults.installationStatus = 200;
    issued((await mint()).result);
    // The refused key was dropped: the next mint read it from /ci/minting again.
    expect(installed.manager.reads).toHaveLength(2);
  });

  it('drops the cached App key when GitHub refuses the installation token', async () => {
    const installed = fake();
    issued((await mint()).result);
    expect(installed.manager.reads).toHaveLength(1);

    installed.faults.createStatus = 401;
    const refused = await mint();
    expect(refused.status).toBe(403);
    expect(refused.result).toEqual({ status: 'denied', reason: 'not_configured' });

    installed.faults.createStatus = 200;
    issued((await mint()).result);
    expect(installed.manager.reads).toHaveLength(2);
  });

  it('resolves the installation again when GitHub answers 404 for a token', async () => {
    const installed = fake();
    const lookups = () =>
      installed.calls.filter(
        call => call.method === 'GET' && call.path === '/orgs/Kilo-Org/installation'
      ).length;
    issued((await mint()).result);
    expect(lookups()).toBe(1);

    installed.faults.createStatus = 404;
    const refused = await mint();
    expect(refused.status).toBe(403);
    expect(refused.result).toEqual({ status: 'denied', reason: 'not_configured' });

    installed.faults.createStatus = 200;
    issued((await mint()).result);
    expect(lookups()).toBe(2);
  });

  it('mints with omitted and matching policy identity digests but refuses a mismatch', async () => {
    const installed = fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const stub = getGithubAppTokenStub(env, config);
    const request: GithubAppTokenMintRequest = {
      environment: config.environment,
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '9101' },
      },
      grant,
      repositories: ['Kilo-Org/widgets'],
      permissions: { contents: 'read' },
      requestedAt: Date.now(),
    };

    expect(await stub.mint({ ...request, policyIdentityDigest: 'A'.repeat(43) })).toMatchObject({
      status: 'unavailable',
    });
    expect(installed.calls).toEqual([]);
    expect(await stub.mint(request)).toMatchObject({ status: 'minted' });
    expect(
      await stub.mint({
        ...request,
        caller: {
          workload: 'ci-app-token',
          identity: 'github',
          channel: 'http',
          run: { jobWorkflowRef: WORKFLOW, runId: '9102' },
        },
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          config.environment,
          'ci-app-token'
        ),
      })
    ).toMatchObject({ status: 'minted' });
  });

  it('keeps the App key and installation through relay refusals of the token create', async () => {
    const installed = fake();
    const relayEnv = {
      ...env,
      GITHUB_APP_RELAY_URL: 'https://github-app-relay.sts-test.invalid/sts-github-app',
    };
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const digest = await fixtureIdentityDigest(
      authority.policies,
      config.environment,
      'ci-app-token'
    );
    const request = (runId: string): GithubAppTokenMintRequest => ({
      environment: config.environment,
      policyIdentityDigest: digest,
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId },
      },
      grant,
      repositories: ['Kilo-Org/widgets'],
      permissions: { contents: 'read' },
      requestedAt: Date.now(),
    });
    const lookups = () =>
      installed.calls.filter(
        call => call.method === 'GET' && call.path === '/orgs/Kilo-Org/installation'
      ).length;

    const result = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      async (_instance, state) => {
        const relayObject = new GithubAppTokenDO(state, relayEnv);
        const minted = await relayObject.mint(request('9101'));
        // The relay's own 401 and 404: neither says the App key or installation is wrong.
        installed.faults.createStatus = 401;
        installed.faults.createHeaders = { [GITHUB_RELAY_ERROR_HEADER]: 'expired' };
        const unauthorized = await relayObject.mint(request('9102'));
        installed.faults.createStatus = 404;
        const notFound = await relayObject.mint(request('9103'));
        installed.faults.createStatus = 200;
        installed.faults.createHeaders = {};
        const recovered = await relayObject.mint(request('9104'));
        return { minted, unauthorized, notFound, recovered };
      }
    );

    expect(result.minted.status).toBe('minted');
    expect(result.unauthorized).toMatchObject({ status: 'unavailable' });
    expect(result.notFound).toMatchObject({ status: 'unavailable' });
    expect(result.recovered.status).toBe('minted');
    // The key was read once, and the installation resolved once: no refusal dropped either.
    expect(installed.manager.reads).toHaveLength(1);
    expect(lookups()).toBe(1);
  });

  it('keeps the App key through a relay refusal of the installation lookup', async () => {
    const installed = fake();
    const relayEnv = {
      ...env,
      GITHUB_APP_RELAY_URL: 'https://github-app-relay.sts-test.invalid/sts-github-app',
    };
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const digest = await fixtureIdentityDigest(
      authority.policies,
      config.environment,
      'ci-app-token'
    );
    const request = (runId: string): GithubAppTokenMintRequest => ({
      environment: config.environment,
      policyIdentityDigest: digest,
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId },
      },
      grant,
      repositories: ['Kilo-Org/widgets'],
      permissions: { contents: 'read' },
      requestedAt: Date.now(),
    });

    installed.faults.installationStatus = 401;
    installed.faults.installationHeaders = { [GITHUB_RELAY_ERROR_HEADER]: 'expired' };
    const result = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      async (_instance, state) => {
        const relayObject = new GithubAppTokenDO(state, relayEnv);
        const refused = await relayObject.mint(request('9201'));
        installed.faults.installationStatus = 200;
        installed.faults.installationHeaders = {};
        const recovered = await relayObject.mint(request('9202'));
        return { refused, recovered };
      }
    );

    expect(result.refused).toMatchObject({ status: 'unavailable' });
    expect(result.recovered.status).toBe('minted');
    // The refusal read the key once; the recovered mint reused it instead of reading again.
    expect(installed.manager.reads).toHaveLength(1);
  });

  it('answers unavailable with Retry-After when GitHub is unreachable', async () => {
    const installed = fake();
    installed.faults.createStatus = 503;
    const { status, result, response } = await mint();
    expect(status).toBe(503);
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(response.headers.get('retry-after')).toBe(String(GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS));
  });

  it('classifies a 403 IP allow list on installation lookup, logs status and cause, and audits mint_failed', async () => {
    const installed = fake();
    installed.faults.installationStatus = 403;
    installed.faults.installationMessage =
      'Although you appear to have the correct authorization credentials, the Kilo-Org organization has an IP allow list enabled.';
    const error = vi.spyOn(console, 'error');
    const { status, result } = await mint();
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
    const logs = JSON.stringify(error.mock.calls);
    expect(logs).toContain('"status":403');
    expect(logs).toContain('"cause":"ip_allow_list"');
    expect(logs).not.toContain('Although you appear');
    const [row] = await objectEvents();
    expect(row).toMatchObject({
      type: 'ai.kilo.sts.github_app_token.mint_failed',
      data: {
        outcome: 'failure',
        attributes: { outcome: 'refused', httpStatus: 403, problem: 'ip_allow_list' },
      },
    });
  });

  it('logs status and cause instead of silently returning 503 on transient installation and mint failures', async () => {
    const installed = fake();
    installed.faults.installationStatus = 503;
    const error = vi.spyOn(console, 'error');
    const first = await mint();
    expect(first.status).toBe(503);
    expect(JSON.stringify(error.mock.calls)).toContain('"status":503');
    expect(JSON.stringify(error.mock.calls)).toContain('"cause":"other"');

    error.mockClear();
    installed.faults.installationStatus = 200;
    installed.faults.createStatus = 403;
    installed.faults.createMessage = 'You have exceeded a secondary rate limit.';
    installed.faults.createHeaders = { 'retry-after': '42' };
    const second = await mint();
    expect(second.status).toBe(503);
    expect(second.response.headers.get('retry-after')).toBe('42');
    const secondLogs = JSON.stringify(error.mock.calls);
    expect(secondLogs).toContain('"status":403');
    expect(secondLogs).toContain('"cause":"secondary_rate_limit"');
    expect(secondLogs).not.toContain('exceeded a secondary');
  });

  it('classifies a 403 IP allow list on access_tokens, logs cause, and audits mint_failed', async () => {
    const installed = fake();
    installed.faults.createStatus = 403;
    installed.faults.createMessage = 'The Kilo-Org organization has an IP allow list enabled.';
    const error = vi.spyOn(console, 'error');
    const { status, result } = await mint();
    expect(status).toBe(403);
    expect(result).toEqual({ status: 'denied', reason: 'not_configured' });
    const logs = JSON.stringify(error.mock.calls);
    expect(logs).toContain('"status":403');
    expect(logs).toContain('"cause":"ip_allow_list"');
    const [row] = await objectEvents();
    expect(row).toMatchObject({
      type: 'ai.kilo.sts.github_app_token.mint_failed',
      data: {
        outcome: 'failure',
        attributes: { outcome: 'refused', httpStatus: 403, problem: 'ip_allow_list' },
      },
    });
  });

  it('routes installation, mint and revoke through GITHUB_APP_RELAY_URL with a signed STS token and evicts on relay 401', async () => {
    const installed = fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const relayEnv = {
      ...env,
      GITHUB_APP_RELAY_URL: 'https://github-app-relay.sts-test.invalid/sts-github-app',
    };
    const digest = await fixtureIdentityDigest(
      authority.policies,
      config.environment,
      'ci-app-token'
    );
    const mintRequest = (runId: string): GithubAppTokenMintRequest => ({
      environment: config.environment,
      policyIdentityDigest: digest,
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId },
      },
      grant,
      repositories: ['Kilo-Org/widgets'],
      permissions: { contents: 'read' },
      requestedAt: Date.now(),
    });

    const result = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      async (_instance, state) => {
        const relayObject = new GithubAppTokenDO(state, relayEnv);
        const minted = await relayObject.mint(mintRequest('9001'));
        // Trigger an unverified answer to exercise relayed DELETE /installation/token too.
        installed.faults.editAnswer = answer => {
          answer.repository_selection = 'all';
        };
        const revoked = await relayObject.mint(mintRequest('9002'));
        // Simulate a relay 401: must evict the cached relay token and answer unavailable, not refused.
        installed.faults.editAnswer = null;
        installed.faults.createStatus = 401;
        installed.faults.createHeaders = { [GITHUB_RELAY_ERROR_HEADER]: 'expired' };
        const authFailed = await relayObject.mint(mintRequest('9003'));
        // Next call must mint a fresh relay token (different jti).
        installed.faults.createStatus = 200;
        installed.faults.createHeaders = {};
        const recovered = await relayObject.mint(mintRequest('9004'));
        return { minted, revoked, authFailed, recovered };
      }
    );

    expect(result.minted.status).toBe('minted');
    expect(result.revoked).toMatchObject({ status: 'unavailable' });
    expect(result.authFailed).toMatchObject({ status: 'unavailable' });
    expect(result.recovered.status).toBe('minted');
    expect(
      installed.calls.every(call => call.origin === 'https://github-app-relay.sts-test.invalid')
    ).toBe(true);
    expect(installed.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'GET /orgs/Kilo-Org/installation',
      `POST /app/installations/${INSTALLATION_ID}/access_tokens`,
      `POST /app/installations/${INSTALLATION_ID}/access_tokens`,
      'DELETE /installation/token',
      `POST /app/installations/${INSTALLATION_ID}/access_tokens`,
      `POST /app/installations/${INSTALLATION_ID}/access_tokens`,
    ]);

    // Verify the STS tokens sent in Kilo-Relay-Authorization against TokenKeySetDO's real JWKS.
    const keySet = await getTokenKeySetStub(env, config).read([]);
    if (keySet.status !== 'ok') throw new Error('expected key set');
    const verifyKey = createLocalJWKSet({ keys: keySet.keys });
    const verifiedTokens = await Promise.all(
      installed.calls.map(async call => {
        expect(call.relayAuthorization).toMatch(/^Bearer /);
        const token = (call.relayAuthorization ?? '').slice('Bearer '.length);
        const { payload } = await jwtVerify(token, verifyKey, {
          issuer: config.issuer,
          audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
        });
        expect(payload).toMatchObject({
          sub: `service:${STS_INTERNAL_WORKLOAD}`,
          client_id: STS_INTERNAL_WORKLOAD,
          req: STS_INTERNAL_WORKLOAD,
          env: config.environment,
          scope: STS_GITHUB_APP_RELAY_STS_MINT.scope,
        });
        return payload.jti;
      })
    );
    // Calls 0..4 reused the cached relay token; call 5 minted a fresh one after the relay 401.
    expect(new Set(verifiedTokens.slice(0, 5)).size).toBe(1);
    expect(verifiedTokens[5]).not.toBe(verifiedTokens[0]);
  });

  it('fails closed to retryable 503 with zero mint_failed or denied audit rows when an old relay returns 403 not_allowed without provenance header', async () => {
    const installed = fake();
    installed.faults.installationStatus = 403;
    installed.faults.rawInstallationBody = { error: 'not_allowed' };
    installed.faults.omitRelayUpstreamHeader = true;
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const relayEnv = {
      ...env,
      GITHUB_APP_RELAY_URL: 'https://github-app-relay.sts-test.invalid/sts-github-app',
    };
    const error = vi.spyOn(console, 'error');
    const result = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      async (_instance, state) =>
        await new GithubAppTokenDO(state, relayEnv).mint({
          environment: config.environment,
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            config.environment,
            'ci-app-token'
          ),
          caller: {
            workload: 'ci-app-token',
            identity: 'github',
            channel: 'http',
            run: { jobWorkflowRef: WORKFLOW, runId: '9100' },
          },
          grant,
          repositories: ['Kilo-Org/widgets'],
          permissions: { contents: 'read' },
          requestedAt: Date.now(),
        })
    );
    expect(result).toEqual({
      status: 'unavailable',
      retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
    });
    if (result.status !== 'unavailable')
      throw new Error(`expected unavailable, got ${result.status}`);
    expect(githubAppTokenResultHttpStatus(result)).toBe(503);
    const logs = JSON.stringify(error.mock.calls);
    expect(logs).toContain('"status":403');
    expect(logs).toContain('"cause":"relay_refused"');
    expect(await objectEvents()).toEqual([]);
    expect(await flushedDenials()).toEqual([]);
  });

  it.each([
    [
      'an extra permission',
      (answer: Record<string, unknown>) => {
        answer.permissions = { ...(answer.permissions as object), actions: 'write' };
      },
    ],
    [
      'a reach beyond the repositories asked',
      (answer: Record<string, unknown>) => {
        answer.repository_selection = 'all';
      },
    ],
    [
      'a missing permission',
      (answer: Record<string, unknown>) => {
        const permissions = { ...(answer.permissions as Record<string, string>) };
        delete permissions.contents;
        answer.permissions = permissions;
      },
    ],
    [
      'an expiry past one hour',
      (answer: Record<string, unknown>) => {
        answer.expires_at = new Date(Date.now() + 2 * 3600_000).toISOString();
      },
    ],
  ])('does not hand over a token with %s, and revokes it', async (_label, edit) => {
    const installed = fake();
    installed.faults.editAnswer = edit;
    const { status, result } = await mint();
    expect(status).toBe(503);
    expect(result).toMatchObject({ status: 'unavailable' });
    const token = `ghs_synthetic-app-token-1`;
    const revokes = installed.calls.filter(
      call => call.method === 'DELETE' && call.path === '/installation/token'
    );
    expect(revokes).toHaveLength(1);
    expect(revokes[0].userAgent).toBe('kilo-sts');
    const [row] = await objectEvents();
    expect(row.type).toBe('ai.kilo.sts.github_app_token.mint_failed');
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it('logs a failed revocation truthfully instead of claiming success', async () => {
    const installed = fake();
    installed.faults.deleteStatus = 500;
    installed.faults.editAnswer = answer => {
      answer.permissions = { ...(answer.permissions as object), actions: 'write' };
    };
    const error = vi.spyOn(console, 'error');
    const { status } = await mint();
    expect(status).toBe(503);
    const logs = JSON.stringify(error.mock.calls);
    expect(logs).toContain('"revoked":false');
    expect(logs).not.toContain('is revoked');
  });

  it('admits a direct mint request at the contract repository limit', async () => {
    fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const atLimit = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant,
      permissions: grant.permissions,
      repositories: Array.from(
        { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES },
        (_, index) => `Kilo-Org/repo-${index}`
      ),
      requestedAt: Date.now(),
    });
    expect(atLimit).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('refuses a direct mint request above the contract repository limit', async () => {
    const installed = fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const policyIdentityDigest = await fixtureIdentityDigest(
      authority.policies,
      config.environment,
      'ci-app-token'
    );
    await runInDurableObject(getGithubAppTokenStub(env, config), async (_instance, state) => {
      await expect(
        new GithubAppTokenDO(state, env).mint({
          environment: config.environment,
          policyIdentityDigest,
          caller: {
            workload: 'ci-app-token',
            identity: 'github',
            channel: 'http',
            run: { jobWorkflowRef: WORKFLOW, runId: '1' },
          },
          grant,
          permissions: grant.permissions,
          repositories: Array.from(
            { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES + 1 },
            (_, index) => `Kilo-Org/repo-${index}`
          ),
          requestedAt: Date.now(),
        })
      ).rejects.toThrow();
    });
    expect(installed.calls).toEqual([]);
  });

  it('refuses a grant repository outside the installation owner, even by direct call', async () => {
    fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant: { ...grant, repositories: ['acme/widgets'] },
      repositories: ['acme/widgets'],
      permissions: grant.permissions,
      requestedAt: Date.now(),
    });
    expect(result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('refuses a GitHub grant above twelve mints an hour, even to a direct call', async () => {
    fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const found = policy === null ? undefined : githubAppTokenGrant(policy);
    if (found === undefined) throw new Error('no grant');
    const widened = { ...found, maxPerHour: 13 };
    GithubAppTokenDO.policyIndexOverride = grantIndex('ci-app-token', widened);
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant: widened,
      repositories: found.repositories,
      permissions: found.permissions,
      requestedAt: Date.now(),
    });
    expect(result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('refuses a workload with no compiled app-token grant, never falling back to the request grant', async () => {
    fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      caller: {
        workload: 'ci-unknown',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant,
      repositories: grant.repositories,
      permissions: grant.permissions,
      requestedAt: Date.now(),
    });
    expect(result).toEqual({ status: 'denied', reason: 'grant_not_allowed' });
  });

  it('refuses a request that reaches the object after its budget', async () => {
    fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const request: GithubAppTokenMintRequest = {
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant,
      repositories: grant.repositories,
      permissions: grant.permissions,
      requestedAt: Date.now() - GITHUB_APP_TOKEN_MINT_BUDGET_MS - 1,
    };
    const result = await getGithubAppTokenStub(env, config).mint(request);
    expect(result).toMatchObject({ status: 'unavailable' });
  });

  it('sends no token create when the relay token wait spends the mint budget', async () => {
    const installed = fake();
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const deadline = start + GITHUB_APP_TOKEN_MINT_BUDGET_MS;
    const tokens = new GithubAppTokens(undefined, undefined, {
      token: async () => {
        // The relay's own token mint is slow: the caller's budget is spent while it waits.
        vi.setSystemTime(deadline);
        return 'relay-token';
      },
      invalidate: () => {},
    });

    const created = await tokens.createInstallationToken(
      'app-jwt',
      INSTALLATION_ID,
      ['Kilo-Org/widgets'],
      { contents: 'read' },
      start,
      deadline
    );
    expect(created).toEqual({
      status: 'unavailable',
      retryAfterMs: null,
      httpStatus: null,
      cause: 'deadline',
    });
    // GitHub was never called: a token it might have made is not left behind.
    expect(installed.calls).toHaveLength(0);
  });

  it('enforces maxPerHour', async () => {
    fake();
    for (let index = 0; index < 4; index += 1) issued((await mint()).result);
    const { status, result } = await mint();
    expect(status).toBe(429);
    expect(result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
    const denied = await flushedDenials();
    expect(
      denied.filter(
        event =>
          event.type === 'ai.kilo.sts.github_app_token.denied' &&
          event.data.attributes.reason === 'rate_limited'
      )
    ).toHaveLength(1);
  });

  it('counts a run attempt against maxPerRun, not the whole workload', async () => {
    fake();
    const run = {
      ...JOB_CLAIMS,
      job_workflow_ref: RUN_WORKFLOW,
      workflow_ref: RUN_WORKFLOW,
      run_id: '7001',
    };
    issued((await mint(run)).result);
    issued((await mint({ ...run, run_attempt: '2' })).result);
    issued((await mint({ ...run, run_attempt: '3' })).result);
    // Three run attempts made one mint each: the workload's maxPerHour is spent.
    const limited = await mint({ ...run, run_attempt: '4' });
    expect(limited.status).toBe(429);
    expect(limited.result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
  });

  it('matches a multi-entry policy against one entry only and refuses cross-repo write or union', async () => {
    const installed = fake();
    const splitClaims = {
      ...JOB_CLAIMS,
      job_workflow_ref: SPLIT_WORKFLOW,
      workflow_ref: SPLIT_WORKFLOW,
      run_id: '8001',
    };
    // Entry 1: write on kilocode succeeds.
    const kilo = await mint(
      splitClaims,
      JSON.stringify({ repositories: ['Kilo-Org/kilocode'], permissions: { contents: 'write' } })
    );
    expect(kilo.status).toBe(200);
    issued(kilo.result);
    // Entry 2: metadata:read on cloud succeeds.
    const cloudRead = await mint(
      splitClaims,
      JSON.stringify({ repositories: ['Kilo-Org/cloud'], permissions: { metadata: 'read' } })
    );
    expect(cloudRead.status).toBe(200);
    issued(cloudRead.result);
    const callsBeforeDenials = installed.calls.length;

    // Cross-repo write escalation (cloud contents:write) is refused before any GitHub call.
    const cloudWrite = await mint(
      splitClaims,
      JSON.stringify({ repositories: ['Kilo-Org/cloud'], permissions: { contents: 'write' } })
    );
    expect(cloudWrite.status).toBe(403);
    expect(cloudWrite.result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Unioning repositories across entries is refused.
    const unionRepos = await mint(
      splitClaims,
      JSON.stringify({
        repositories: ['Kilo-Org/kilocode', 'Kilo-Org/cloud'],
        permissions: { metadata: 'read' },
      })
    );
    expect(unionRepos.status).toBe(403);
    expect(unionRepos.result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Omitting repositories on a multi-entry policy is refused.
    const omittedRepos = await mint(splitClaims, '{}');
    expect(omittedRepos.status).toBe(403);
    expect(omittedRepos.result).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(installed.calls.length).toBe(callsBeforeDenials);
  });

  it('matches grant repositories case-insensitively and canonicalizes direct mints', async () => {
    const installed = fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const canonical = { ...grant, repositories: ['Kilo-Org/Widgets'] };
    GithubAppTokenDO.policyIndexOverride = grantIndex('ci-app-token', canonical);
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '1' },
      },
      grant: canonical,
      repositories: ['kilo-org/widgets'],
      permissions: { contents: 'read' },
      requestedAt: Date.now(),
    });
    expect(result).toMatchObject({ status: 'minted' });
    const create = installed.calls.find(
      call => call.method === 'POST' && call.path.endsWith('/access_tokens')
    );
    expect((create?.body as { repositories?: string[] } | undefined)?.repositories).toEqual([
      'Widgets',
    ]);
    const storedRepositories = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) =>
        state.storage.sql
          .exec<{ repositories: string }>(
            'SELECT repositories FROM github_app_token WHERE sealed_token IS NOT NULL'
          )
          .toArray()
          .map(row => JSON.parse(row.repositories) as string[])
    );
    expect(storedRepositories).toEqual([['Kilo-Org/Widgets']]);
  });

  it('refuses a multi-entry union at the DO boundary, even with the same installation', async () => {
    fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const base = policy === null ? undefined : githubAppTokenGrant(policy);
    if (base === undefined) throw new Error('no grant');
    const first: GithubAppTokenGrant = {
      ...base,
      repositories: ['Kilo-Org/alpha'],
      permissions: { contents: 'write' },
    };
    const second: GithubAppTokenGrant = {
      ...base,
      repositories: ['Kilo-Org/beta'],
      permissions: { metadata: 'read' },
    };
    GithubAppTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (_environment, workload) => {
        const found = authority.policies.get('development', workload);
        return found !== null && workload === 'ci-app-token'
          ? { ...found, dynamic: [first, second] }
          : found;
      },
    };
    const stub = getGithubAppTokenStub(env, config);
    const mintAs = async (repositories: string[], permissions: Record<string, 'read' | 'write'>) =>
      stub.mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          config.environment,
          'ci-app-token'
        ),
        caller: {
          workload: 'ci-app-token',
          identity: 'github',
          channel: 'http',
          run: { jobWorkflowRef: WORKFLOW, runId: '9' },
        },
        grant: first,
        repositories,
        permissions,
        requestedAt: Date.now(),
      });
    expect(await mintAs(['Kilo-Org/alpha', 'Kilo-Org/beta'], { contents: 'write' })).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });
    expect(await mintAs(['Kilo-Org/alpha'], { metadata: 'read' })).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });
  });

  it('keeps a token when only the grant spelling changes and revokes it when narrowed', async () => {
    const installed = fake();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    issued((await mint(JOB_CLAIMS, JSON.stringify({ repositories: ['Kilo-Org/docs'] }))).result);
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const override = (repositories: string[]) => {
      const changed = { ...grant, repositories };
      GithubAppTokenDO.policyIndexOverride = {
        ...authority.policies,
        get: (environment, workload) => {
          const found = authority.policies.get(environment, workload);
          return found !== null && workload === 'ci-app-token'
            ? { ...found, dynamic: [changed] }
            : found;
        },
      };
    };
    // Grant spelling differs only by case: the sealed token stays covered.
    override(['Kilo-Org/Widgets', 'Kilo-Org/Docs']);
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toEqual([]);

    // Narrowing the grant no longer covers docs: the alarm revokes the token.
    override(['Kilo-Org/Widgets']);
    await runDurableObjectAlarm(getGithubAppTokenStub(env, config));
    expect(installed.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('accepts a fractional OIDC exp once, refuses jti replay without a duplicate GitHub mint, and fails closed without jti', async () => {
    const installed = fake();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const fractionalExp = nowSeconds + 600.5;
    const token = await signToken(
      github,
      { ...JOB_CLAIMS, jti: 'app-token-replay-jti-1', exp: fractionalExp },
      { expiresAt: null }
    );
    const decodedExp = decodeJwt(token).exp;
    expect(decodedExp).toBe(fractionalExp);
    expect(Number.isInteger(decodedExp)).toBe(false);

    const first = await post('', token);
    expect(first.status).toBe(200);
    expect(GithubAppTokenResultSchema.parse(await first.json()).status).toBe('ok');
    const creates = () =>
      installed.calls.filter(
        call => call.method === 'POST' && call.path.endsWith('/access_tokens')
      );
    expect(creates()).toHaveLength(1);
    const callsBeforeDenials = installed.calls.length;

    const replay = await post('', token);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(creates()).toHaveLength(1);
    expect(installed.calls).toHaveLength(callsBeforeDenials);

    const missingJtiToken = await signToken(github, { ...JOB_CLAIMS, jti: undefined });
    const missingJti = await post('', missingJtiToken);
    expect(missingJti.status).toBe(401);
    expect(await missingJti.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(installed.calls).toHaveLength(callsBeforeDenials);
  });

  it('consumes fractional attestation exp in the DO and refuses replayed or expired-in-skew jti values', async () => {
    const installed = fake();
    const policy = authority.policies.get('development', 'ci-app-token');
    const grant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (grant === undefined) throw new Error('no grant');
    const stub = getGithubAppTokenStub(env, config);
    const request: GithubAppTokenMintRequest = {
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '9301' },
      },
      grant,
      repositories: grant.repositories,
      permissions: grant.permissions,
      requestedAt: Date.now(),
    };
    const fractionalExp = Date.now() / 1000 + 300.5;

    expect(
      await stub.mint({
        ...request,
        attestationJti: 'app-token-do-fractional-jti',
        attestationExp: fractionalExp,
      })
    ).toMatchObject({ status: 'minted' });
    const creates = () =>
      installed.calls.filter(
        call => call.method === 'POST' && call.path.endsWith('/access_tokens')
      );
    expect(creates()).toHaveLength(1);

    expect(
      await stub.mint({
        ...request,
        attestationJti: 'app-token-do-fractional-jti',
        attestationExp: fractionalExp,
      })
    ).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(creates()).toHaveLength(1);

    const boundaryMs = 1_800_000_000_500;
    vi.useFakeTimers();
    vi.setSystemTime(boundaryMs);
    expect(
      await stub.mint({
        ...request,
        requestedAt: boundaryMs,
        attestationJti: 'app-token-do-expired-jti',
        attestationExp: 1_799_999_940.5,
      })
    ).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(creates()).toHaveLength(1);
  });
});

/** The shipped shape of the Web policy: the read-only grant on the production target alone. */
const webAuthority: MintAuthority = {
  scopes: {},
  policies: loadPolicies({
    'web.yaml': `
workload: web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: kilocode
  teamId: ${VERCEL_TEAM_ID}
  projectId: ${VERCEL_PROJECT_ID}
  projectName: kilocode-app
  environments: [production]
secrets: []
environmentGrants:
  production:
    dynamic:
      - grant: github-app-token
        installation: kilo-maintainer
        repositories: [Kilo-Org/kilocode]
        permissions:
          members: read
          pull_requests: read
        maxPerHour: 60
`,
  }),
};

async function vercelToken(environment: string, customEnvironmentId?: string): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);
  return await signToken(
    vercel,
    {
      sub: `owner:kilocode:project:kilocode-app:environment:${environment}`,
      owner: 'kilocode',
      owner_id: VERCEL_TEAM_ID,
      project: 'kilocode-app',
      project_id: VERCEL_PROJECT_ID,
      environment,
      ...(customEnvironmentId === undefined ? {} : { custom_environment_id: customEnvironmentId }),
      act: { iat: issuedAt - 60, aud: 'https://vercel.com/kilocode' },
    },
    { issuedAt, expiresAt: issuedAt + 3600 }
  );
}

async function postVercel(token: string, bindings = env): Promise<Response> {
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => undefined,
    props: {},
  };
  return await handleRequest(
    new Request(`${config.issuer}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: '{}',
    }),
    bindings,
    ctx as unknown as ExecutionContext,
    webAuthority
  );
}

describe('appTokenAuditCaller', () => {
  const run = { jobWorkflowRef: WORKFLOW, runId: '1' };

  it('admits a GitHub job, a Vercel deployment, and a GCP workload, and no other verified caller', () => {
    expect(
      appTokenAuditCaller({ workload: 'web', identity: 'vercel', run: null, claims: {} })
    ).toEqual({ workload: 'web', identity: 'vercel', channel: 'http', run: null });
    expect(
      appTokenAuditCaller({ workload: 'kwf-scanner', identity: 'gcp', run: null, claims: {} })
    ).toEqual({ workload: 'kwf-scanner', identity: 'gcp', channel: 'http', run: null });
    expect(
      appTokenAuditCaller({ workload: 'ci-app-token', identity: 'github', run, claims: {} })
    ).toEqual({ workload: 'ci-app-token', identity: 'github', channel: 'http', run });
    expect(
      appTokenAuditCaller({ workload: 'fly', identity: 'fly', run: null, claims: {} })
    ).toBeNull();
    expect(
      appTokenAuditCaller({ workload: 'ci-app-token', identity: 'github', run: null, claims: {} })
    ).toBeNull();
  });
});

describe('mint for a Vercel caller', () => {
  const index = loadPolicies({
    'web.yaml': `
workload: web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [production]
secrets: []
environmentGrants:
  production:
    dynamic:
      - grant: github-app-token
        installation: kilo-maintainer
        repositories: [Kilo-Org/kilocode]
        permissions:
          members: read
          pull_requests: read
        maxPerHour: 12
`,
  });

  function grant(): GithubAppTokenGrant {
    const policy = index.get('production', 'web');
    const found = policy === null ? undefined : githubAppTokenGrant(policy);
    if (found === undefined) throw new Error('no grant');
    return found;
  }

  const caller = { workload: 'web', identity: 'vercel', channel: 'http', run: null } as const;

  // The object runs as development while this policy serves production only: read the production
  // grant through the test index, as the production object would.
  beforeEach(() => {
    GithubAppTokenDO.policyIndexOverride = {
      ...index,
      get: (_environment, workload) => index.get('production', workload),
    };
  });

  async function mintVercel(overrides: Partial<GithubAppTokenMintRequest> = {}) {
    return getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(index, 'production', 'web'),
      caller,
      grant: grant(),
      repositories: ['Kilo-Org/kilocode'],
      permissions: { members: 'read', pull_requests: 'read' },
      requestedAt: Date.now(),
      ...overrides,
    });
  }

  it('mints the read-only grant, stores no run and audits the Vercel identity', async () => {
    const installed = fake();
    const result = await mintVercel();
    expect(result.status).toBe('minted');
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.body).toEqual({
      repositories: ['kilocode'],
      permissions: { members: 'read', pull_requests: 'read' },
    });
    const rows = await runInDurableObject(getGithubAppTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ run_id: string | null; run_attempt: string | null }>(
          'SELECT run_id, run_attempt FROM github_app_token'
        )
        .toArray()
    );
    expect(rows).toEqual([{ run_id: null, run_attempt: null }]);
    const [event] = await objectEvents();
    expect(event?.type).toBe('ai.kilo.sts.github_app_token.minted');
    expect(event?.data.attributes).toMatchObject({
      workload: 'web',
      identity: 'vercel',
      provider: 'github-app',
      permissions: ['members:read', 'metadata:read', 'pull_requests:read'],
    });
    expect(event?.data.attributes).not.toHaveProperty('runId');
  });

  it('mints a read-only grant narrowed to one repo for a GCP caller and refuses write permissions', async () => {
    const gcpIndex = loadPolicies({
      'kwf-scanner.yaml': `
workload: kwf-scanner
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-scanner@kilocode.iam.gserviceaccount.com
  subject: '106644449633204944029'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/cloud, Kilo-Org/bouncer]
    permissions:
      contents: read
      pull_requests: read
    maxPerHour: 30
`,
    });
    const policy = gcpIndex.get('production', 'kwf-scanner');
    const gcpGrant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (gcpGrant === undefined) throw new Error('no gcp grant');
    GithubAppTokenDO.policyIndexOverride = {
      ...gcpIndex,
      get: (_environment, workload) => gcpIndex.get('production', workload),
    };
    const installed = fake();
    const gcpCaller = {
      workload: 'kwf-scanner',
      identity: 'gcp',
      channel: 'http',
      run: null,
    } as const;
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(gcpIndex, 'production', 'kwf-scanner'),
      caller: gcpCaller,
      grant: gcpGrant,
      repositories: ['Kilo-Org/bouncer'],
      permissions: { contents: 'read' },
      requestedAt: Date.now(),
    });
    expect(result.status).toBe('minted');
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.body).toEqual({
      repositories: ['bouncer'],
      permissions: { contents: 'read' },
    });
    const [event] = await objectEvents();
    expect(event?.type).toBe('ai.kilo.sts.github_app_token.minted');
    expect(event?.data.attributes).toMatchObject({
      workload: 'kwf-scanner',
      identity: 'gcp',
      provider: 'github-app',
      repositories: ['Kilo-Org/bouncer'],
      permissions: ['contents:read', 'metadata:read'],
    });
    expect(event?.data.attributes).not.toHaveProperty('runId');
    const writingGcpGrant: GithubAppTokenGrant = {
      ...gcpGrant,
      permissions: { contents: 'write' },
    };
    GithubAppTokenDO.policyIndexOverride = grantIndex('kwf-scanner', writingGcpGrant, gcpIndex);
    expect(
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(gcpIndex, 'production', 'kwf-scanner'),
        caller: gcpCaller,
        grant: writingGcpGrant,
        repositories: ['Kilo-Org/bouncer'],
        permissions: { contents: 'read' },
        requestedAt: Date.now(),
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('mints for kwf-readonly with its own key, client id and installation, and refuses writes', async () => {
    const kwfIndex = loadPolicies({
      'kwf-fixer.yaml': `
workload: kwf-fixer
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-fixer@kilocode.iam.gserviceaccount.com
  subject: '102614159542622075779'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-readonly
    repositories: [Kilo-Org/cloud, Kilo-Org/bouncer, Kilo-Org/kilocode]
    permissions:
      contents: read
      pull_requests: read
      checks: read
      statuses: read
    maxPerHour: 240
`,
    });
    const policy = kwfIndex.get('production', 'kwf-fixer');
    const kwfGrant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (kwfGrant === undefined) throw new Error('no kwf grant');
    expect(kwfGrant.installation).toBe('kwf-readonly');
    GithubAppTokenDO.policyIndexOverride = {
      ...kwfIndex,
      get: (_environment, workload) => kwfIndex.get('production', workload),
    };
    const installed = fake();
    const caller = {
      workload: 'kwf-fixer',
      identity: 'gcp',
      channel: 'http',
      run: null,
    } as const;
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(kwfIndex, 'production', 'kwf-fixer'),
      caller,
      grant: kwfGrant,
      repositories: ['Kilo-Org/bouncer'],
      permissions: { checks: 'read', statuses: 'read' },
      requestedAt: Date.now(),
    });
    // The fake GitHub verifies the App JWT with the KWF key under the KWF client id and
    // refuses any other App's assertion, so a cross-signed mint could not be created here.
    expect(result.status).toBe('minted');
    const lookup = installed.calls.find(call => call.method === 'GET');
    expect(lookup?.path).toBe('/orgs/Kilo-Org/installation');
    expect(decodeJwt(lookup?.authorization?.slice('Bearer '.length) ?? '')).toMatchObject({
      iss: KWF_CLIENT_ID,
    });
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.path).toBe(`/app/installations/${KWF_INSTALLATION_ID}/access_tokens`);
    expect(create?.body).toEqual({
      repositories: ['bouncer'],
      permissions: { checks: 'read', statuses: 'read' },
    });
    expect(
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(kwfIndex, 'production', 'kwf-fixer'),
        caller,
        grant: kwfGrant,
        repositories: ['Kilo-Org/bouncer'],
        permissions: { contents: 'write' },
        requestedAt: Date.now(),
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    // Even if a non-fleet GCP caller bypasses the loader with maxPerHour > 60, the DO denies it.
    const scannerIndex = loadPolicies({
      'kwf-scanner.yaml': `
workload: kwf-scanner
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-scanner@kilocode.iam.gserviceaccount.com
  subject: '106644449633204944029'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-readonly
    repositories: [Kilo-Org/bouncer]
    permissions:
      contents: read
    maxPerHour: 60
`,
    });
    const scannerPolicy = scannerIndex.get('production', 'kwf-scanner');
    if (scannerPolicy === null) throw new Error('no scanner policy');
    const scannerGrant = githubAppTokenGrant(scannerPolicy);
    if (scannerGrant === undefined) throw new Error('no scanner grant');
    const widenedScannerPolicy = {
      ...scannerPolicy,
      dynamic: [{ ...scannerGrant, maxPerHour: 61 }],
    };
    const widenedIndex = {
      ...scannerIndex,
      get: (_environment: Parameters<typeof scannerIndex.get>[0], workload: string) =>
        workload === 'kwf-scanner' ? widenedScannerPolicy : null,
    };
    GithubAppTokenDO.policyIndexOverride = widenedIndex;
    expect(
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(
          widenedIndex,
          'production',
          'kwf-scanner'
        ),
        caller: { ...caller, workload: 'kwf-scanner' },
        grant: { ...scannerGrant, maxPerHour: 61 },
        repositories: ['Kilo-Org/bouncer'],
        permissions: { contents: 'read' },
        requestedAt: Date.now(),
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    // Even if a kwf-fixer-named policy bypasses the loader with a mismatched GCP subject, the DO
    // enforces the full fleet identity pin and caps it at 60/hour.
    const kwfPolicy = kwfIndex.get('production', 'kwf-fixer');
    if (kwfPolicy === null) throw new Error('no kwf-fixer policy');
    const spoofedFixerPolicy = {
      ...kwfPolicy,
      identity: {
        kind: 'gcp-oidc' as const,
        serviceAccountEmail: 'kwf-fixer@kilocode.iam.gserviceaccount.com',
        subject: '999999999999999999999',
      },
      dynamic: [{ ...kwfGrant, maxPerHour: 240 }],
    };
    const spoofedFixerIndex = {
      ...kwfIndex,
      get: (_environment: Parameters<typeof kwfIndex.get>[0], workload: string) =>
        workload === 'kwf-fixer' ? spoofedFixerPolicy : null,
    };
    GithubAppTokenDO.policyIndexOverride = spoofedFixerIndex;
    expect(
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(
          spoofedFixerIndex,
          'production',
          'kwf-fixer'
        ),
        caller,
        grant: { ...kwfGrant, maxPerHour: 240 },
        repositories: ['Kilo-Org/bouncer'],
        permissions: { contents: 'read' },
        requestedAt: Date.now(),
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('mints isolated cloud checks writes without changing the default publisher token', async () => {
    const workload = 'kwf-publisher';
    const publisher = policyIndex.get('production', workload);
    if (!publisher) throw new Error('missing publisher');
    const grants = githubAppTokenGrants(publisher);
    const grant = grants.find(entry => entry.permissions.checks === 'write');
    if (!grant) throw new Error('missing checks grant');
    const repositories = ['Kilo-Org/cloud'];
    const permissions = { checks: 'write' } as const;
    expect(selectGithubAppTokenGrant(grants, { repositories })?.permissions).toMatchObject({
      checks: 'read',
      contents: 'write',
      workflows: 'write',
    });
    GithubAppTokenDO.policyIndexOverride = {
      ...policyIndex,
      get: (_environment, name) => policyIndex.get('production', name),
    };
    const installed = fake();
    const stub = getGithubAppTokenStub(env, config);
    const request = {
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(policyIndex, 'production', workload),
      caller: { workload, identity: 'gcp', channel: 'http', run: null } as const,
      grant,
      repositories,
      permissions,
      requestedAt: Date.now(),
    };
    const denied = { status: 'denied', reason: 'request_exceeds_grant' };
    for (const repository of ['kilocode', 'kilo-workflow', 'bouncer']) {
      expect(await stub.mint({ ...request, repositories: [`Kilo-Org/${repository}`] })).toEqual(
        denied
      );
    }
    for (const name of ['contents', 'workflows', 'pull_requests']) {
      expect(
        await stub.mint({ ...request, permissions: { ...permissions, [name]: 'write' } })
      ).toEqual(denied);
    }
    expect(installed.calls).toEqual([]);
    expect((await stub.mint(request)).status).toBe('minted');
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.path).toBe(`/app/installations/${PUB_INSTALLATION_ID}/access_tokens`);
    expect(create?.body).toEqual({ repositories: ['cloud'], permissions });

    // Bypass the loader: the DO must validate the entire compiled grant before cache reuse.
    for (const candidate of [
      { ...publisher, workload: 'kwf-fixer', dynamic: [grant] },
      {
        ...publisher,
        dynamic: [{ ...grant, repositories: ['Kilo-Org/cloud', 'Kilo-Org/kilocode'] }],
      },
      ...['contents', 'workflows', 'pull_requests'].map(name => ({
        ...publisher,
        dynamic: [{ ...grant, permissions: { ...permissions, [name]: 'write' as const } }],
      })),
    ]) {
      const index: PolicyIndex = {
        ...policyIndex,
        get: (_environment, name) => (name === candidate.workload ? candidate : null),
      };
      GithubAppTokenDO.policyIndexOverride = index;
      expect(
        await stub.mint({
          ...request,
          caller: { ...request.caller, workload: candidate.workload },
          policyIdentityDigest: await fixtureIdentityDigest(
            index,
            'production',
            candidate.workload
          ),
        })
      ).toEqual(denied);
    }
  });

  it('mints for kwf-publisher with its own key, client id and installation, including workflows write on bouncer and refusing actions write', async () => {
    const pubIndex = loadPolicies({
      'kwf-publisher.yaml': `
workload: kwf-publisher
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-publisher@kilocode.iam.gserviceaccount.com
  subject: '105242345012212103847'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-publisher
    repositories: [Kilo-Org/bouncer]
    permissions:
      contents: write
      pull_requests: write
      issues: write
      workflows: write
      checks: read
      statuses: read
    maxPerHour: 30
`,
    });
    const policy = pubIndex.get('production', 'kwf-publisher');
    const pubGrant = policy === null ? undefined : githubAppTokenGrant(policy);
    if (pubGrant === undefined) throw new Error('no kwf-publisher grant');
    expect(pubGrant.installation).toBe('kwf-publisher');
    GithubAppTokenDO.policyIndexOverride = {
      ...pubIndex,
      get: (_environment, workload) => pubIndex.get('production', workload),
    };
    const installed = fake();
    const caller = {
      workload: 'kwf-publisher',
      identity: 'gcp',
      channel: 'http',
      run: null,
    } as const;
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(pubIndex, 'production', 'kwf-publisher'),
      caller,
      grant: pubGrant,
      repositories: ['Kilo-Org/bouncer'],
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        workflows: 'write',
        checks: 'read',
      },
      requestedAt: Date.now(),
    });
    expect(result.status).toBe('minted');
    const lookup = installed.calls.find(call => call.method === 'GET');
    expect(decodeJwt(lookup?.authorization?.slice('Bearer '.length) ?? '')).toMatchObject({
      iss: PUB_CLIENT_ID,
    });
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.path).toBe(`/app/installations/${PUB_INSTALLATION_ID}/access_tokens`);
    expect(create?.body).toEqual({
      repositories: ['bouncer'],
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        workflows: 'write',
        checks: 'read',
      },
    });
    expect(
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(pubIndex, 'production', 'kwf-publisher'),
        caller,
        grant: pubGrant,
        repositories: ['Kilo-Org/bouncer'],
        permissions: { actions: 'write' },
        requestedAt: Date.now(),
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('mints for the pinned kwf-publisher up to 240 an hour and keeps any other identity at 60', async () => {
    const pubIndex = loadPolicies({
      'kwf-publisher.yaml': `
workload: kwf-publisher
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-publisher@kilocode.iam.gserviceaccount.com
  subject: '105242345012212103847'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-publisher
    repositories: [Kilo-Org/bouncer]
    permissions:
      contents: write
    maxPerHour: 240
`,
    });
    const pinned = pubIndex.get('production', 'kwf-publisher');
    const pubGrant = pinned === null ? undefined : githubAppTokenGrant(pinned);
    if (pinned === null || pubGrant === undefined) throw new Error('no kwf-publisher grant');
    fake();
    const caller = {
      workload: 'kwf-publisher',
      identity: 'gcp',
      channel: 'http',
      run: null,
    } as const;
    const mintWith = async (policy: typeof pinned, grant: GithubAppTokenGrant) => {
      const index: PolicyIndex = {
        ...pubIndex,
        get: (_environment, workload) => (workload === 'kwf-publisher' ? policy : null),
      };
      GithubAppTokenDO.policyIndexOverride = index;
      return await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(index, 'production', 'kwf-publisher'),
        caller,
        grant,
        repositories: ['Kilo-Org/bouncer'],
        permissions: { contents: 'write' },
        requestedAt: Date.now(),
      });
    };

    expect((await mintWith(pinned, pubGrant)).status).toBe('minted');
    // A kwf-publisher-named policy under another GCP subject keeps the 60/hour ceiling.
    const spoofed = {
      ...pinned,
      identity: {
        kind: 'gcp-oidc' as const,
        serviceAccountEmail: 'kwf-publisher@kilocode.iam.gserviceaccount.com',
        subject: '999999999999999999999',
      },
    };
    expect(await mintWith(spoofed, pubGrant)).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });
  });

  it('refuses a synthetic kwf-publisher grant over the runtime cap and a non-publisher GCP caller, even if the loader were bypassed', async () => {
    const pubIndex = loadPolicies({
      'kwf-publisher.yaml': `
workload: kwf-publisher
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-publisher@kilocode.iam.gserviceaccount.com
  subject: '105242345012212103847'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-publisher
    repositories: [Kilo-Org/bouncer]
    permissions:
      contents: write
      pull_requests: write
      issues: write
      checks: read
      statuses: read
    maxPerHour: 30
`,
      'kwf-fixer.yaml': `
workload: kwf-fixer
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-fixer@kilocode.iam.gserviceaccount.com
  subject: '102614159542622075779'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-readonly
    repositories: [Kilo-Org/bouncer]
    permissions:
      contents: read
    maxPerHour: 30
`,
    });
    const pubPolicy = pubIndex.get('production', 'kwf-publisher');
    const pubGrant = pubPolicy === null ? undefined : githubAppTokenGrant(pubPolicy);
    if (pubGrant === undefined) throw new Error('no kwf-publisher grant');
    // Compiled grants come from policyIndexOverride, not the loader: swapping the grant a
    // workload's compiled policy carries is exactly a loader bypass, and the DO cap must hold.
    const syntheticOverride = (workload: string, grant: GithubAppTokenGrant): PolicyIndex => ({
      ...pubIndex,
      get: (_environment, name) => {
        const policy = pubIndex.get('production', name);
        return policy !== null && name === workload ? { ...policy, dynamic: [grant] } : policy;
      },
    });
    fake();
    const mintAs = async (
      workload: string,
      grant: GithubAppTokenGrant,
      permissions: Record<string, 'read' | 'write'>
    ) =>
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(pubIndex, 'production', workload),
        caller: { workload, identity: 'gcp', channel: 'http', run: null },
        grant,
        repositories: ['Kilo-Org/bouncer'],
        permissions,
        requestedAt: Date.now(),
      });

    // A bypassed grant carrying actions: write (outside KWF_PUBLISHER_PERMISSION_CAPS) is denied
    // at the runtime cap, both when the request asks for it and when a narrower request would hide
    // it in the grant alone.
    const overCapGrant: GithubAppTokenGrant = {
      ...pubGrant,
      permissions: { ...pubGrant.permissions, actions: 'write' },
    };
    GithubAppTokenDO.policyIndexOverride = syntheticOverride('kwf-publisher', overCapGrant);
    expect(await mintAs('kwf-publisher', overCapGrant, { actions: 'write' })).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });
    expect(await mintAs('kwf-publisher', overCapGrant, { contents: 'write' })).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });

    // A bypassed workflows: write grant on a repo outside cloud/bouncer (e.g. kilocode) is denied.
    const kilocodeWorkflowsGrant: GithubAppTokenGrant = {
      ...pubGrant,
      repositories: ['Kilo-Org/kilocode'],
      permissions: { ...pubGrant.permissions, workflows: 'write' },
    };
    GithubAppTokenDO.policyIndexOverride = syntheticOverride(
      'kwf-publisher',
      kilocodeWorkflowsGrant
    );
    expect(
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(pubIndex, 'production', 'kwf-publisher'),
        caller: { workload: 'kwf-publisher', identity: 'gcp', channel: 'http', run: null },
        grant: kilocodeWorkflowsGrant,
        repositories: ['Kilo-Org/kilocode'],
        permissions: { workflows: 'write' },
        requestedAt: Date.now(),
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // A non-kwf-publisher GCP caller holding a bypassed kwf-publisher grant is denied too.
    GithubAppTokenDO.policyIndexOverride = syntheticOverride('kwf-fixer', pubGrant);
    expect(await mintAs('kwf-fixer', pubGrant, { contents: 'write' })).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });
  });

  it('denies kilo-release-committer at the DO boundary for other workloads, repos, or non-contents permissions', async () => {
    const relIndex = loadPolicies({
      'ci-kilocode-release-push.yaml': `
workload: ci-kilocode-release-push
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilocode
  repositoryId: '946087422'
  repositoryOwnerId: '201822503'
  legacySubject: true
  environment: release-commit-push
  requireRefProtected: true
  jobWorkflowRefs:
    - Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main
  events:
    - workflow_dispatch
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-release-committer
    repositories: [Kilo-Org/kilocode]
    permissions:
      contents: write
    maxPerHour: 6
    maxPerRun: 2
`,
      'ci-kilocode-release.yaml': `
workload: ci-kilocode-release
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilocode
  repositoryId: '946087422'
  repositoryOwnerId: '201822503'
  legacySubject: true
  environment: release-keys
  requireRefProtected: true
  jobWorkflowRefs:
    - Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main
  events:
    - workflow_dispatch
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/kilocode]
    permissions:
      contents: write
    maxPerHour: 6
    maxPerRun: 2
`,
    });
    const relPolicy = relIndex.get('production', 'ci-kilocode-release-push');
    const relGrant = relPolicy === null ? undefined : githubAppTokenGrant(relPolicy);
    if (relGrant === undefined) throw new Error('no ci-kilocode-release-push grant');

    const syntheticOverride = (workload: string, grant: GithubAppTokenGrant): PolicyIndex => ({
      ...relIndex,
      get: (_environment, name) => {
        const policy = relIndex.get('production', name);
        return policy !== null && name === workload ? { ...policy, dynamic: [grant] } : policy;
      },
    });
    fake();
    const mintAs = async (
      workload: string,
      grant: GithubAppTokenGrant,
      repositories: string[],
      permissions: Record<string, 'read' | 'write'>
    ) =>
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(relIndex, 'production', workload),
        caller: {
          workload,
          identity: 'github',
          channel: 'http',
          run: {
            jobWorkflowRef: 'Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main',
            runId: '1001',
            runAttempt: '1',
          },
        },
        grant,
        repositories,
        permissions,
        requestedAt: Date.now(),
      });

    // Wrong workload holding a bypassed kilo-release-committer grant is refused.
    GithubAppTokenDO.policyIndexOverride = syntheticOverride('ci-kilocode-release', relGrant);
    expect(
      await mintAs('ci-kilocode-release', relGrant, ['Kilo-Org/kilocode'], { contents: 'write' })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Non-kilocode repo in grant or request is refused.
    const extraRepoGrant: GithubAppTokenGrant = {
      ...relGrant,
      repositories: ['Kilo-Org/kilocode', 'Kilo-Org/homebrew-tap'],
    };
    GithubAppTokenDO.policyIndexOverride = syntheticOverride(
      'ci-kilocode-release-push',
      extraRepoGrant
    );
    expect(
      await mintAs('ci-kilocode-release-push', extraRepoGrant, ['Kilo-Org/kilocode'], {
        contents: 'write',
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Non-contents permission in grant is refused even when request narrows to contents.
    const extraPermGrant: GithubAppTokenGrant = {
      ...relGrant,
      permissions: { contents: 'write', pull_requests: 'write' },
    };
    GithubAppTokenDO.policyIndexOverride = syntheticOverride(
      'ci-kilocode-release-push',
      extraPermGrant
    );
    expect(
      await mintAs('ci-kilocode-release-push', extraPermGrant, ['Kilo-Org/kilocode'], {
        contents: 'write',
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it.each([
    ['kwf-deps-bump', 'weekly-deps-bump', 'schedule'],
    ['kwf-warm-image-bake', 'bake-warm-runner-image', 'workflow_run'],
  ] as const)(
    'mints kwf-publisher for ci-%s and denies widening at the DO boundary',
    async (environment, workflow, event) => {
      const publisher = `ci-${environment}`;
      const publisherIndex = loadPolicies({
        [`${publisher}.yaml`]: `
workload: ${publisher}
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilo-workflow
  repositoryId: '1318016543'
  repositoryOwnerId: '201822503'
  environment: ${environment}
  refs: [refs/heads/main]
  requireRefProtected: true
  jobWorkflowRefs: [Kilo-Org/kilo-workflow/.github/workflows/${workflow}.yml@refs/heads/main]
  directWorkflow: true
  events: [${event}, workflow_dispatch]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kwf-publisher
    repositories: [Kilo-Org/kilo-workflow]
    permissions:
      contents: write
      pull_requests: write
    maxPerHour: 4
`,
        'ci-other.yaml': `
workload: ci-other
environments: [production]
identity:
  kind: github-oidc
  repository: acme/maintainer
  repositoryId: '900'
  repositoryOwnerId: '902'
  environment: production
  refs: [refs/heads/main]
  jobWorkflowRefs: [${WORKFLOW}]
  events: [push]
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-maintainer
    repositories: [Kilo-Org/widgets]
    permissions:
      contents: write
    maxPerHour: 4
`,
      });
      const publisherPolicy = publisherIndex.get('production', publisher);
      const publisherGrant =
        publisherPolicy === null ? undefined : githubAppTokenGrant(publisherPolicy);
      if (publisherGrant === undefined) throw new Error('no GitHub publisher grant');

      const syntheticOverride = (workload: string, grant: GithubAppTokenGrant): PolicyIndex => ({
        ...publisherIndex,
        get: (_environment, name) => {
          const policy = publisherIndex.get('production', name);
          return policy !== null && name === workload ? { ...policy, dynamic: [grant] } : policy;
        },
      });
      const mintAs = async (
        workload: string,
        grant: GithubAppTokenGrant,
        repositories: string[],
        permissions: Record<string, 'read' | 'write'>
      ) =>
        await getGithubAppTokenStub(env, config).mint({
          environment: config.environment,
          policyIdentityDigest: await fixtureIdentityDigest(publisherIndex, 'production', workload),
          caller: {
            workload,
            identity: 'github',
            channel: 'http',
            run: {
              jobWorkflowRef: `Kilo-Org/kilo-workflow/.github/workflows/${workflow}.yml@refs/heads/main`,
              runId: '3001',
              runAttempt: '1',
            },
          },
          grant,
          repositories,
          permissions,
          requestedAt: Date.now(),
        });

      GithubAppTokenDO.policyIndexOverride = syntheticOverride(publisher, publisherGrant);
      const installed = fake();
      const minted = await mintAs(publisher, publisherGrant, ['Kilo-Org/kilo-workflow'], {
        contents: 'write',
        pull_requests: 'write',
      });
      expect(minted.status).toBe('minted');
      const lookup = installed.calls.find(call => call.method === 'GET');
      expect(decodeJwt(lookup?.authorization?.slice('Bearer '.length) ?? '')).toMatchObject({
        iss: PUB_CLIENT_ID,
      });
      const create = installed.calls.find(call => call.method === 'POST');
      expect(create?.path).toBe(`/app/installations/${PUB_INSTALLATION_ID}/access_tokens`);
      expect(create?.body).toEqual({
        repositories: ['kilo-workflow'],
        permissions: { contents: 'write', pull_requests: 'write' },
      });

      // A different GitHub workload holding a bypassed kwf-publisher grant is refused.
      GithubAppTokenDO.policyIndexOverride = syntheticOverride('ci-other', publisherGrant);
      expect(
        await mintAs('ci-other', publisherGrant, ['Kilo-Org/kilo-workflow'], { contents: 'write' })
      ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

      // Another repository in grant and request is refused.
      const otherRepoGrant: GithubAppTokenGrant = {
        ...publisherGrant,
        repositories: ['Kilo-Org/cloud'],
      };
      GithubAppTokenDO.policyIndexOverride = syntheticOverride(publisher, otherRepoGrant);
      expect(
        await mintAs(publisher, otherRepoGrant, ['Kilo-Org/cloud'], { contents: 'write' })
      ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

      // workflows or issues are refused in the grant or the request.
      for (const name of ['workflows', 'issues'] as const) {
        const extraPermGrant: GithubAppTokenGrant = {
          ...publisherGrant,
          permissions: { contents: 'write', pull_requests: 'write', [name]: 'write' },
        };
        GithubAppTokenDO.policyIndexOverride = syntheticOverride(publisher, extraPermGrant);
        expect(
          await mintAs(publisher, extraPermGrant, ['Kilo-Org/kilo-workflow'], {
            contents: 'write',
          }),
          `${name} in grant`
        ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
        expect(
          await mintAs(publisher, extraPermGrant, ['Kilo-Org/kilo-workflow'], {
            [name]: 'write',
          }),
          `${name} in request`
        ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
      }

      // More than 4 mints/hour is refused even inside the general GitHub ceiling of 12.
      const hourlyGrant: GithubAppTokenGrant = { ...publisherGrant, maxPerHour: 5 };
      GithubAppTokenDO.policyIndexOverride = syntheticOverride(publisher, hourlyGrant);
      expect(
        await mintAs(publisher, hourlyGrant, ['Kilo-Org/kilo-workflow'], {
          contents: 'write',
        })
      ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

      // A per-run limit is refused even when the caller names its run.
      const runLimitedGrant: GithubAppTokenGrant = { ...publisherGrant, maxPerRun: 2 };
      GithubAppTokenDO.policyIndexOverride = syntheticOverride(publisher, runLimitedGrant);
      expect(
        await mintAs(publisher, runLimitedGrant, ['Kilo-Org/kilo-workflow'], {
          contents: 'write',
        })
      ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    }
  );

  it('denies kilo-env-sync at the DO boundary for multi-repo grants or non-actions_variables permissions', async () => {
    const envIndex = loadPolicies({
      'ci-env-sync-github.yaml': `
workload: ci-env-sync-github
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production-env-sync
  refs: [refs/heads/main]
  requireRefProtected: true
  jobWorkflowRefs:
    - Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main
  callerWorkflowRefs:
    - Kilo-Org/cloud/.github/workflows/sync-env-vars.yml@refs/heads/main
  events:
    - push
    - schedule
    - workflow_dispatch
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-env-sync
    repositories: [Kilo-Org/cloud]
    permissions:
      actions_variables: write
    maxPerHour: 12
    maxPerRun: 2
`,
    });
    const envPolicy = envIndex.get('production', 'ci-env-sync-github');
    const envGrant = envPolicy === null ? undefined : githubAppTokenGrant(envPolicy);
    if (envGrant === undefined) throw new Error('no ci-env-sync-github grant');

    const syntheticOverride = (grant: GithubAppTokenGrant): PolicyIndex => ({
      ...envIndex,
      get: (_environment, name) => {
        const policy = envIndex.get('production', name);
        return policy !== null && name === 'ci-env-sync-github'
          ? { ...policy, dynamic: [grant] }
          : policy;
      },
    });
    fake();
    const mintAs = async (
      grant: GithubAppTokenGrant,
      repositories: string[],
      permissions: Record<string, 'read' | 'write'>
    ) =>
      await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(
          envIndex,
          'production',
          'ci-env-sync-github'
        ),
        caller: {
          workload: 'ci-env-sync-github',
          identity: 'github',
          channel: 'http',
          run: {
            jobWorkflowRef:
              'Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main',
            runId: '2001',
            runAttempt: '1',
          },
        },
        grant,
        repositories,
        permissions,
        requestedAt: Date.now(),
      });

    // Multi-repo grant is refused even if caller narrows to one repo.
    const multiRepoGrant: GithubAppTokenGrant = {
      ...envGrant,
      repositories: ['Kilo-Org/cloud', 'Kilo-Org/bouncer'],
    };
    GithubAppTokenDO.policyIndexOverride = syntheticOverride(multiRepoGrant);
    expect(
      await mintAs(multiRepoGrant, ['Kilo-Org/cloud'], { actions_variables: 'write' })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Any permission other than actions_variables in grant is refused.
    const extraPermGrant: GithubAppTokenGrant = {
      ...envGrant,
      permissions: { actions_variables: 'write', contents: 'read' },
    };
    GithubAppTokenDO.policyIndexOverride = syntheticOverride(extraPermGrant);
    expect(
      await mintAs(extraPermGrant, ['Kilo-Org/cloud'], { actions_variables: 'write' })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('mints kilo-kwf-gh-runner for pinned production kwf-webhook and denies non-pinned identities, extra repos, disallowed permissions, or cap overruns at the DO boundary', async () => {
    const runnerIndex = loadPolicies({
      'kwf-webhook.yaml': `
workload: kwf-webhook
environments: [production]
identity:
  kind: gcp-oidc
  serviceAccountEmail: kwf-webhook@kilocode.iam.gserviceaccount.com
  subject: '106228513654147855689'
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-kwf-gh-runner
    repositories: [Kilo-Org/cloud]
    permissions:
      actions: write
      organization_self_hosted_runners: write
    maxPerHour: 120
`,
    });
    const pinnedPolicy = runnerIndex.get('production', 'kwf-webhook');
    const runnerGrant = pinnedPolicy === null ? undefined : githubAppTokenGrant(pinnedPolicy);
    if (pinnedPolicy === null || runnerGrant === undefined) {
      throw new Error('no kwf-webhook kilo-kwf-gh-runner grant');
    }

    const installed = fake();
    const webhookCaller = {
      workload: 'kwf-webhook',
      identity: 'gcp',
      channel: 'http',
      run: null,
    } as const;
    // Happy path: pinned kwf-webhook mints with kilo-kwf-gh-runner's own key, client id and installation.
    GithubAppTokenDO.policyIndexOverride = {
      ...runnerIndex,
      get: (_environment, name) =>
        name === 'kwf-webhook' ? { ...pinnedPolicy, dynamic: [runnerGrant] } : null,
    };
    const minted = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(runnerIndex, 'production', 'kwf-webhook'),
      caller: webhookCaller,
      grant: runnerGrant,
      repositories: ['Kilo-Org/cloud'],
      permissions: {
        actions: 'write',
        organization_self_hosted_runners: 'write',
      },
      requestedAt: Date.now(),
    });
    expect(minted.status).toBe('minted');
    const lookup = installed.calls.find(call => call.method === 'GET');
    expect(decodeJwt(lookup?.authorization?.slice('Bearer '.length) ?? '')).toMatchObject({
      iss: RUNNER_CLIENT_ID,
    });
    const create = installed.calls.find(call => call.method === 'POST');
    expect(create?.path).toBe(`/app/installations/${RUNNER_INSTALLATION_ID}/access_tokens`);
    expect(create?.body).toEqual({
      repositories: ['cloud'],
      permissions: {
        actions: 'write',
        organization_self_hosted_runners: 'write',
      },
    });

    // Narrowing to read-only actions succeeds as well.
    expect(
      (
        await getGithubAppTokenStub(env, config).mint({
          environment: config.environment,
          policyIdentityDigest: await fixtureIdentityDigest(
            runnerIndex,
            'production',
            'kwf-webhook'
          ),
          caller: webhookCaller,
          grant: runnerGrant,
          repositories: ['Kilo-Org/cloud'],
          permissions: { actions: 'read' },
          requestedAt: Date.now(),
        })
      ).status
    ).toBe('minted');

    const mintDenied = async (
      policy: typeof pinnedPolicy,
      grant: GithubAppTokenGrant,
      repositories: string[],
      permissions: Record<string, 'read' | 'write'>,
      caller: GithubAppTokenMintRequest['caller'] = webhookCaller
    ) => {
      const override: PolicyIndex = {
        ...runnerIndex,
        get: (_environment, name) =>
          name === caller.workload ? { ...policy, dynamic: [grant] } : null,
      };
      GithubAppTokenDO.policyIndexOverride = override;
      return await getGithubAppTokenStub(env, config).mint({
        environment: config.environment,
        policyIdentityDigest: await fixtureIdentityDigest(override, 'production', caller.workload),
        caller,
        grant,
        repositories,
        permissions,
        requestedAt: Date.now(),
      });
    };

    // Wrong workload (kwf-publisher) or github-oidc caller is refused.
    expect(
      await mintDenied(
        { ...pinnedPolicy, workload: 'kwf-publisher' },
        runnerGrant,
        ['Kilo-Org/cloud'],
        { actions: 'write' },
        { workload: 'kwf-publisher', identity: 'gcp', channel: 'http', run: null }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(
      await mintDenied(
        pinnedPolicy,
        runnerGrant,
        ['Kilo-Org/cloud'],
        { actions: 'write' },
        {
          workload: 'kwf-webhook',
          identity: 'github',
          channel: 'http',
          run: {
            jobWorkflowRef: WORKFLOW,
            runId: '3001',
            runAttempt: '1',
          },
        }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Spoofed GCP identity (wrong email, wrong subject, or non-production environments) is refused.
    expect(
      await mintDenied(
        {
          ...pinnedPolicy,
          identity: {
            kind: 'gcp-oidc',
            serviceAccountEmail: 'other@kilocode.iam.gserviceaccount.com',
            subject: '106228513654147855689',
          },
        },
        runnerGrant,
        ['Kilo-Org/cloud'],
        { actions: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(
      await mintDenied(
        {
          ...pinnedPolicy,
          identity: {
            kind: 'gcp-oidc',
            serviceAccountEmail: 'kwf-webhook@kilocode.iam.gserviceaccount.com',
            subject: '999999999999999999999',
          },
        },
        runnerGrant,
        ['Kilo-Org/cloud'],
        { actions: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(
      await mintDenied(
        { ...pinnedPolicy, environments: ['production', 'development'] },
        runnerGrant,
        ['Kilo-Org/cloud'],
        { actions: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Wrong repo or multi-repo grant is refused even if caller narrows to Kilo-Org/cloud.
    expect(
      await mintDenied(
        pinnedPolicy,
        { ...runnerGrant, repositories: ['Kilo-Org/bouncer'] },
        ['Kilo-Org/bouncer'],
        { actions: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(
      await mintDenied(
        pinnedPolicy,
        { ...runnerGrant, repositories: ['Kilo-Org/cloud', 'Kilo-Org/bouncer'] },
        ['Kilo-Org/cloud'],
        { actions: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Disallowed permissions (administration, contents, workflows) in grant are refused even when narrowed.
    for (const extra of [
      { administration: 'write' as const },
      { contents: 'read' as const },
      { workflows: 'write' as const },
    ]) {
      expect(
        await mintDenied(
          pinnedPolicy,
          { ...runnerGrant, permissions: { ...runnerGrant.permissions, ...extra } },
          ['Kilo-Org/cloud'],
          { actions: 'write' }
        )
      ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    }

    // Exceeding the 120/hr cap or setting maxPerRun on a runless GCP caller is refused.
    expect(
      await mintDenied(pinnedPolicy, { ...runnerGrant, maxPerHour: 121 }, ['Kilo-Org/cloud'], {
        actions: 'write',
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(
      await mintDenied(pinnedPolicy, { ...runnerGrant, maxPerRun: 2 }, ['Kilo-Org/cloud'], {
        actions: 'write',
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('mints both grants of the shipped two-installation kwf-webhook policy without unioning them', async () => {
    const policy = policyIndex.get('production', 'kwf-webhook');
    if (policy === null) throw new Error('missing production kwf-webhook policy');
    const grants = githubAppTokenGrants(policy);
    expect(grants).toHaveLength(2);
    const runnerGrant = grants.find(grant => grant.installation === RUNNER_SLUG);
    const readonlyGrant = grants.find(grant => grant.installation === 'kwf-readonly');
    if (runnerGrant === undefined || readonlyGrant === undefined) {
      throw new Error('missing kwf-webhook grants');
    }

    // The duplicate-cloud exception is pinned to the webhook pair only: another workload,
    // widened read-only permissions, or a higher read-only cap is refused at load time.
    const duplicateCloud =
      'dynamic github-app-token: repository Kilo-Org/cloud appears in more than one grant';
    expect(policyFileProblems({ ...policy, workload: 'another-workload' })).toContain(
      duplicateCloud
    );
    for (const readonlyOverride of [
      { ...readonlyGrant, permissions: { ...readonlyGrant.permissions, actions: 'read' as const } },
      { ...readonlyGrant, maxPerHour: 61 },
    ]) {
      expect(policyFileProblems({ ...policy, dynamic: [runnerGrant, readonlyOverride] })).toContain(
        duplicateCloud
      );
    }

    expect(
      selectGithubAppTokenGrant(grants, {
        repositories: ['Kilo-Org/cloud'],
        permissions: { actions: 'write', organization_self_hosted_runners: 'write' },
      })?.grant.installation
    ).toBe(RUNNER_SLUG);
    expect(
      selectGithubAppTokenGrant(grants, {
        repositories: ['Kilo-Org/cloud'],
        permissions: { contents: 'read', pull_requests: 'read' },
      })?.grant.installation
    ).toBe('kwf-readonly');
    // Multi-entry policies require explicit repositories and never union permissions across grants.
    expect(
      selectGithubAppTokenGrant(grants, {
        permissions: { contents: 'read', pull_requests: 'read' },
      })
    ).toBeNull();
    expect(
      selectGithubAppTokenGrant(grants, {
        repositories: ['Kilo-Org/cloud'],
        permissions: { actions: 'write', pull_requests: 'read' },
      })
    ).toBeNull();

    GithubAppTokenDO.policyIndexOverride = {
      ...policyIndex,
      get: (_environment, name) => policyIndex.get('production', name),
    };
    const installed = fake();
    const stub = getGithubAppTokenStub(env, config);
    const input: GithubAppTokenMintRequest = {
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(policyIndex, 'production', 'kwf-webhook'),
      caller: { workload: 'kwf-webhook', identity: 'gcp', channel: 'http', run: null },
      grant: runnerGrant,
      repositories: ['Kilo-Org/cloud'],
      permissions: { actions: 'write', organization_self_hosted_runners: 'write' },
      requestedAt: Date.now(),
    };

    // kilo-kwf-gh-runner mints with its own App key and installation.
    expect((await stub.mint(input)).status).toBe('minted');
    const runnerLookup = installed.calls.find(call => call.method === 'GET');
    expect(decodeJwt(runnerLookup?.authorization?.slice('Bearer '.length) ?? '')).toMatchObject({
      iss: RUNNER_CLIENT_ID,
    });
    const runnerCreate = installed.calls.find(call => call.method === 'POST');
    expect(runnerCreate?.path).toBe(`/app/installations/${RUNNER_INSTALLATION_ID}/access_tokens`);
    expect(runnerCreate?.body).toEqual({
      repositories: ['cloud'],
      permissions: { actions: 'write', organization_self_hosted_runners: 'write' },
    });

    // kwf-readonly mints with its own App key and installation from the same compiled policy.
    const callsBeforeReadonly = installed.calls.length;
    expect(
      (
        await stub.mint({
          ...input,
          grant: readonlyGrant,
          permissions: { contents: 'read', pull_requests: 'read' },
        })
      ).status
    ).toBe('minted');
    const readonlyCalls = installed.calls.slice(callsBeforeReadonly);
    const readonlyLookup = readonlyCalls.find(call => call.method === 'GET');
    expect(decodeJwt(readonlyLookup?.authorization?.slice('Bearer '.length) ?? '')).toMatchObject({
      iss: KWF_CLIENT_ID,
    });
    const readonlyCreate = readonlyCalls.find(call => call.method === 'POST');
    expect(readonlyCreate?.path).toBe(`/app/installations/${KWF_INSTALLATION_ID}/access_tokens`);
    expect(readonlyCreate?.body).toEqual({
      repositories: ['cloud'],
      permissions: { contents: 'read', pull_requests: 'read' },
    });

    // Cross-installation permission requests are denied at the DO boundary with no upstream calls.
    const callsBeforeDenials = installed.calls.length;
    expect(
      await stub.mint({
        ...input,
        grant: runnerGrant,
        permissions: { contents: 'read', pull_requests: 'read' },
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(
      await stub.mint({
        ...input,
        grant: readonlyGrant,
        permissions: { actions: 'write', organization_self_hosted_runners: 'write' },
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(installed.calls).toHaveLength(callsBeforeDenials);

    // The HTTP service path selects each shipped grant by its requested permissions.
    const servedPolicies: PolicyIndex = {
      ...policyIndex,
      get: (_environment, name) => policyIndex.get('production', name),
    };
    const servedCallsBefore = installed.calls.length;
    expect(
      await serveGithubAppToken(env, config, {
        caller: {
          workload: 'kwf-webhook',
          identity: 'gcp',
          run: null,
          claims: {},
        },
        request: {
          repositories: ['Kilo-Org/cloud'],
          permissions: { contents: 'read', pull_requests: 'read' },
        },
        policies: servedPolicies,
        waitUntil: () => undefined,
      })
    ).toMatchObject({ status: 'ok' });
    const servedCreate = installed.calls
      .slice(servedCallsBefore)
      .find(call => call.method === 'POST');
    expect(servedCreate?.path).toBe(`/app/installations/${KWF_INSTALLATION_ID}/access_tokens`);
    expect(servedCreate?.body).toEqual({
      repositories: ['cloud'],
      permissions: { contents: 'read', pull_requests: 'read' },
    });
  });

  it('counts a runless caller against maxPerHour alone', async () => {
    fake();
    const limited = { ...grant(), maxPerHour: 1 };
    GithubAppTokenDO.policyIndexOverride = grantIndex('web', limited, index);
    expect((await mintVercel({ grant: limited })).status).toBe('minted');
    expect(await mintVercel({ grant: limited })).toMatchObject({
      status: 'limited',
      reason: 'rate_limited',
    });
  });

  it('refuses a run limit on a caller that names no run', async () => {
    fake();
    const runLimited = { ...grant(), maxPerRun: 4 };
    GithubAppTokenDO.policyIndexOverride = grantIndex('web', runLimited, index);
    expect(await mintVercel({ grant: runLimited })).toEqual({
      status: 'denied',
      reason: 'request_exceeds_grant',
    });
  });

  it('refuses a write the grant carries, even when the request narrows it to read', async () => {
    fake();
    const writing: GithubAppTokenGrant = {
      ...grant(),
      permissions: { members: 'read', pull_requests: 'write' },
    };
    GithubAppTokenDO.policyIndexOverride = grantIndex('web', writing, index);
    expect(
      await mintVercel({
        grant: writing,
        permissions: { members: 'read', pull_requests: 'read' },
      })
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
  });

  it('keeps the stored mints and their hourly counts across the nullable-run migration', async () => {
    fake();
    const now = Date.now();
    const rows = await runInDurableObject(
      getGithubAppTokenStub(env, config),
      (_instance, state) => {
        // Rebuild the object's pre-upgrade table exactly as 0000 created it, with a live mint row.
        state.storage.sql.exec('DROP TABLE github_app_token');
        state.storage.sql.exec(`CREATE TABLE github_app_token (
        slot integer PRIMARY KEY AUTOINCREMENT NOT NULL,
        workload text NOT NULL,
        run_id text NOT NULL,
        run_attempt text,
        installation text NOT NULL,
        repositories text NOT NULL,
        permissions text NOT NULL,
        state text NOT NULL,
        created_at integer NOT NULL,
        expires_at integer NOT NULL
      )`);
        state.storage.sql.exec(
          `INSERT INTO github_app_token (workload, run_id, run_attempt, installation, repositories, permissions, state, created_at, expires_at)
         VALUES ('ci-app-token', '7001', '1', 'kilo-maintainer', '["Kilo-Org/widgets"]', '{"contents":"read"}', 'minted', ?, ?)`,
          now - 1000,
          now + 3600_000
        );
        for (const migration of [migrations.migrations.m0001, migrations.migrations.m0002]) {
          for (const statement of migration.split('--> statement-breakpoint')) {
            if (statement.trim() !== '') state.storage.sql.exec(statement.trim());
          }
        }
        return state.storage.sql
          .exec<{
            workload: string;
            run_id: string;
            state: string;
            policy_identity_digest: string | null;
            sealed_token: string | null;
          }>(
            'SELECT workload, run_id, state, policy_identity_digest, sealed_token FROM github_app_token'
          )
          .toArray();
      }
    );
    expect(rows).toEqual([
      {
        workload: 'ci-app-token',
        run_id: '7001',
        state: 'minted',
        policy_identity_digest: null,
        sealed_token: null,
      },
    ]);
    // The preserved row still counts against the hour: a grant limited to one mint is spent.
    const policy = authority.policies.get('development', 'ci-app-token');
    const found = policy === null ? undefined : githubAppTokenGrant(policy);
    if (found === undefined) throw new Error('no grant');
    const limited = { ...found, maxPerHour: 1 };
    GithubAppTokenDO.policyIndexOverride = grantIndex('ci-app-token', limited);
    const result = await getGithubAppTokenStub(env, config).mint({
      environment: config.environment,
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        config.environment,
        'ci-app-token'
      ),
      caller: {
        workload: 'ci-app-token',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: WORKFLOW, runId: '7001', runAttempt: '1' },
      },
      grant: limited,
      repositories: found.repositories,
      permissions: found.permissions,
      requestedAt: Date.now(),
    });
    expect(result).toMatchObject({ status: 'limited', reason: 'rate_limited' });
  });

  it('enforces the canonical grant restrictions when minting tokens', async () => {
    const pinnedIndex = loadPolicies({
      'ci-kilocode-release-push.yaml': `
workload: ci-kilocode-release-push
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/kilocode
  repositoryId: '946087422'
  repositoryOwnerId: '201822503'
  legacySubject: true
  environment: release-commit-push
  requireRefProtected: true
  jobWorkflowRefs:
    - Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main
  events:
    - workflow_dispatch
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-release-committer
    repositories: [Kilo-Org/kilocode]
    permissions:
      contents: write
    maxPerHour: 6
    maxPerRun: 2
`,
      'ci-env-sync-github.yaml': `
workload: ci-env-sync-github
environments: [production]
identity:
  kind: github-oidc
  repository: Kilo-Org/cloud
  repositoryId: '1145038391'
  repositoryOwnerId: '201822503'
  environment: production-env-sync
  refs: [refs/heads/main]
  requireRefProtected: true
  jobWorkflowRefs:
    - Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main
  callerWorkflowRefs:
    - Kilo-Org/cloud/.github/workflows/sync-env-vars.yml@refs/heads/main
  events:
    - push
    - schedule
    - workflow_dispatch
secrets: []
dynamic:
  - grant: github-app-token
    installation: kilo-env-sync
    repositories: [Kilo-Org/cloud]
    permissions:
      actions_variables: write
    maxPerHour: 12
    maxPerRun: 2
`,
    });
    const release = pinnedIndex.get('production', 'ci-kilocode-release-push');
    const envSync = pinnedIndex.get('production', 'ci-env-sync-github');
    if (release === null || envSync === null) {
      throw new Error('missing fixture policy');
    }
    if (release.identity.kind !== 'github-oidc') throw new Error('unexpected fixture identity');
    if (envSync.identity.kind !== 'github-oidc') throw new Error('unexpected fixture identity');
    const releaseGrant = githubAppTokenGrant(release);
    const envSyncGrant = githubAppTokenGrant(envSync);
    if (releaseGrant === undefined || envSyncGrant === undefined) {
      throw new Error('missing fixture grant');
    }
    const installed = fake();
    const stub = getGithubAppTokenStub(env, config);
    const withPolicy = (
      base: PolicyIndex,
      workload: string,
      policy: NonNullable<ReturnType<PolicyIndex['get']>>
    ): PolicyIndex => ({
      ...base,
      get: (_environment, name) => (name === workload ? policy : base.get('production', name)),
    });
    const mintDirect = async (
      index: PolicyIndex,
      caller: GithubAppTokenMintRequest['caller'],
      grant: GithubAppTokenGrant,
      repositories: string[],
      permissions: Record<string, 'read' | 'write'>
    ) => {
      GithubAppTokenDO.policyIndexOverride = index;
      return await stub.mint({
        environment: config.environment,
        caller,
        grant,
        repositories,
        permissions,
        requestedAt: Date.now(),
      });
    };

    // Unpinned kilo-release-committer identity is denied at the boundary.
    expect(
      await mintDirect(
        withPolicy(pinnedIndex, 'ci-kilocode-release-push', {
          ...release,
          identity: { ...release.identity, environment: 'other-env' },
        }),
        {
          workload: 'ci-kilocode-release-push',
          identity: 'github',
          channel: 'http',
          run: {
            jobWorkflowRef: 'Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main',
            runId: '4002',
          },
        },
        releaseGrant,
        ['Kilo-Org/kilocode'],
        { contents: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // kilo-env-sync requires its pinned policy and its own repository.
    const envSyncCaller = {
      workload: 'ci-env-sync-github',
      identity: 'github' as const,
      channel: 'http' as const,
      run: {
        jobWorkflowRef: 'Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main',
        runId: '4003',
      },
    };
    expect(
      await mintDirect(
        withPolicy(pinnedIndex, 'ci-env-sync-github', {
          ...envSync,
          identity: { ...envSync.identity, environment: 'other-env' },
        }),
        envSyncCaller,
        envSyncGrant,
        ['Kilo-Org/cloud'],
        { actions_variables: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    const otherRepoGrant: GithubAppTokenGrant = {
      ...envSyncGrant,
      repositories: ['Kilo-Org/widgets'],
    };
    expect(
      await mintDirect(
        withPolicy(pinnedIndex, 'ci-env-sync-github', {
          ...envSync,
          dynamic: [otherRepoGrant],
        }),
        envSyncCaller,
        otherRepoGrant,
        ['Kilo-Org/widgets'],
        { actions_variables: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // Forbidden write permissions and unpinned workflows:write are denied at the boundary.
    const appPolicy = authority.policies.get('development', 'ci-app-token');
    const appGrant = appPolicy === null ? undefined : githubAppTokenGrant(appPolicy);
    if (appGrant === undefined) throw new Error('missing app grant');
    const appCaller = {
      workload: 'ci-app-token',
      identity: 'github' as const,
      channel: 'http' as const,
      run: { jobWorkflowRef: WORKFLOW, runId: '4004' },
    };
    const forbiddenWriteGrant: GithubAppTokenGrant = {
      ...appGrant,
      permissions: { administration: 'write' },
    };
    expect(
      await mintDirect(
        grantIndex('ci-app-token', forbiddenWriteGrant),
        appCaller,
        forbiddenWriteGrant,
        ['Kilo-Org/widgets'],
        { administration: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    const unpinnedWorkflowsWriteGrant: GithubAppTokenGrant = {
      ...appGrant,
      permissions: { workflows: 'write' },
    };
    expect(
      await mintDirect(
        grantIndex('ci-app-token', unpinnedWorkflowsWriteGrant),
        appCaller,
        unpinnedWorkflowsWriteGrant,
        ['Kilo-Org/widgets'],
        { workflows: 'write' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });

    // The caller identity kind must agree with the compiled policy identity kind.
    expect(
      await mintDirect(
        authority.policies,
        { workload: 'ci-app-token', identity: 'vercel', channel: 'http', run: null },
        appGrant,
        ['Kilo-Org/widgets'],
        { contents: 'read' }
      )
    ).toEqual({ status: 'denied', reason: 'request_exceeds_grant' });
    expect(installed.calls).toEqual([]);
  });
});

describe('the Vercel route', () => {
  // A production-identity token cannot reach the object in this worker: the worker runs as
  // development, so the production identity and its production-only grant are proven by the
  // policy tests and the object-level Vercel mint test. Every other Vercel token is refused.
  it.each([
    [
      'a production deployment on development STS',
      'production',
      undefined,
      403,
      'environment_mismatch',
    ],
    ['a preview deployment', 'preview', undefined, 401, 'identity_rejected'],
    ['a custom environment deployment', 'qa', VERCEL_CUSTOM_ENV, 401, 'identity_rejected'],
    ['the development environment', 'development', undefined, 401, 'identity_rejected'],
  ] as const)('refuses %s', async (_label, environment, custom, status, reason) => {
    const installed = fake();
    const response = await postVercel(await vercelToken(environment, custom));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ status: 'denied', reason });
    expect(installed.calls).toEqual([]);
  });
});

describe('route', () => {
  it('refuses a caller without a bearer token', async () => {
    const ctx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
      props: {},
    };
    const response = await handleRequest(
      new Request(`${config.issuer}${TOKEN_PATH}`, { method: 'POST', body: '' }),
      env,
      ctx as unknown as ExecutionContext,
      authority
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('refuses a malformed body before any object or GitHub call', async () => {
    const installed = fake();
    const response = await post(
      JSON.stringify({ repositories: ['*'] }),
      await signToken(github, JOB_CLAIMS)
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: 'invalid_request' });
    expect(installed.calls).toEqual([]);
  });

  it('refuses more repositories than the contract allows before any object call', async () => {
    const installed = fake();
    const response = await post(
      JSON.stringify({
        repositories: Array.from(
          { length: GITHUB_APP_TOKEN_MAX_REPOSITORIES + 1 },
          (_, index) => `Kilo-Org/repo-${index}`
        ),
        permissions: { contents: 'read' },
      }),
      await signToken(github, JOB_CLAIMS)
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: 'invalid_request' });
    expect(installed.calls).toEqual([]);
  });

  it('admits a body at the derived request limit and refuses one byte over with 413', async () => {
    const installed = fake();
    const token = await signToken(github, JOB_CLAIMS);
    const atLimit = await post('x'.repeat(GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES), token);
    expect(atLimit.status).toBe(400);
    expect(await atLimit.json()).toEqual({ status: 'invalid_request' });
    const overLimit = await post('x'.repeat(GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES + 1), token);
    expect(overLimit.status).toBe(413);
    expect(await overLimit.json()).toEqual({ status: 'invalid_request' });
    expect(installed.calls).toEqual([]);
  });
});
