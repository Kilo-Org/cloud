import { env, reset, runInDurableObject } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type * as VercelIdentityModule from '../../src/scm-broker/vercel-identity.js';
import type * as byocCredentials from '../../src/byoc/vercel-credential-resolver.js';
import type * as VercelJwksModule from '../../src/scm-broker/vercel-jwks.js';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { startAttempt, type RouteContext } from '../../src/control-plane/sandbox/routes.js';
import * as scopeHandleAdoption from '../../src/control-plane/sandbox/scope-handle-adoption.js';
import { logger } from '../../src/logger.js';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
} from '../../src/sandbox-control/diagnostics.js';
import {
  createGrantDiagnostic,
  pickGrantDiagnosticFields,
  type GrantDiagnosticSnapshot,
} from '../../src/sandbox-control/grant-diagnostic.js';
import migrations from '../../src/control-plane/sandbox/drizzle/migrations.js';
import {
  routes as routesTable,
  allocation as allocationTable,
  scopeGrants,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { readScopeGrant, listScopeGrants } from '../../src/control-plane/sandbox/scope-grants.js';
import { deleteRoute } from '../../src/control-plane/sandbox/routes.js';
import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import {
  buildControlNetworkPolicy,
  persistedSessionCredentialGrantSchema,
  sessionCredentialGrantSchema,
} from '../../src/sandbox-control/session-credentials.js';
import type { VercelProviderLocator } from '../../src/sandbox-control/vercel-provider.js';
import { encodeCloudflareProviderRef } from '../../src/sandbox-control/provider-ref.js';
import {
  SandboxNetworkPolicyError,
  type ProviderAdapter,
  type ProviderCreateIntent,
  type StopResult,
} from '../../src/sandbox-control/provider.js';
import { WORKTREE_CREDENTIAL_CONTAINMENT } from '../../src/sandbox-control/credential-containment.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import {
  controlPlanePrepareInputSchema,
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlaneCredentialSource,
  type ControlPlanePrepareInput,
  type ControlPlaneRouteSpec,
  type ControlPlaneRouteUpdate,
  type ControlPlaneRouteView,
  type ControlPlaneWrapperFrame,
} from '../../src/shared/control-plane-protocol.js';
import {
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  fakeRuntimeProxyOrigin,
  installFakeSandboxEnv,
  type FakeCredentialBroker,
} from './helpers/fake-credentials.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { expireAllocation, restart, setEnv } from './helpers/sandbox-control.js';
import { installFakeProvider, setTimers } from './helpers/sandbox-seams.js';

const SANDBOX_ID = 'sbx__control_v2_credentials';
const SESSION = 'workspace_11111111-1111-1111-1111-111111111111';
const SESSION_NEXT = 'workspace_22222222-2222-2222-2222-222222222222';
const OUTBOUND_CONTAINER_ID = fakeOutboundContainerId(SANDBOX_ID);
const NATIVE_KILO_TOKEN = 'native-kilo-token-user';
const NATIVE_GIT_TOKEN = 'ghp_nativeGittoken0000000000000000000000';
const VERCEL_TARGET = 'https://worker.example.com';
const TIMERS = CONTROL_PLANE_TIMERS.sandbox;
const syntheticIdentity = vi.hoisted(() => ({
  contract: null as VercelIdentityModule.VercelSandboxIdentityContract | null,
  key: vi.fn(),
  credential: null as byocCredentials.ByocVercelCredential | null,
}));
vi.mock('../../src/scm-broker/vercel-identity.js', async importOriginal => ({
  ...(await importOriginal<typeof VercelIdentityModule>()),
  get verifiedVercelSandboxIdentityContract() {
    return syntheticIdentity.contract;
  },
}));
vi.mock('../../src/scm-broker/vercel-jwks.js', async importOriginal => ({
  ...(await importOriginal<typeof VercelJwksModule>()),
  vercelJwksCache: { key: (...args: unknown[]) => syntheticIdentity.key(...args) },
}));
vi.mock('../../src/byoc/vercel-credential-resolver.js', async importOriginal => {
  const actual = await importOriginal<typeof byocCredentials>();
  return {
    ...actual,
    fetchByocVercelCredential: (...args: Parameters<typeof actual.fetchByocVercelCredential>) =>
      syntheticIdentity.credential ?? actual.fetchByocVercelCredential(...args),
  };
});

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

type FakeProvider = {
  adapter: ProviderAdapter;
  refs: string[];
  /** Create intents, in call order, so tests can assert the resolved containment. */
  intents: ProviderCreateIntent[];
  launchEnvs: Record<string, string>[];
  policyCalls: unknown[];
  /** Wrapper frames received at the moment each policy update was applied. */
  policyFrameCounts: number[];
  framesSeen: () => number;
  /** When set, `applyContainedCredentials` blocks on this until the test resolves it. */
  policyGate: { promise: Promise<void>; resolve: () => void } | null;
  policyBlocked: boolean;
  failPolicy: boolean;
};

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = {
    adapter: null as unknown as ProviderAdapter,
    refs: [],
    intents: [],
    launchEnvs: [],
    policyCalls: [],
    policyFrameCounts: [],
    framesSeen: () => 0,
    policyGate: null,
    policyBlocked: false,
    failPolicy: false,
  };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      provider.intents.push(intent);
      const ref = encodeCloudflareProviderRef({
        sandboxId: intent.allocationName ?? SANDBOX_ID,
        containment: true,
        instanceId: intent.intentId,
      });
      provider.refs.push(ref);
      return { providerRef: ref };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop(): Promise<StopResult> {
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async applyContainedCredentials(_ref, grants) {
      if (provider.failPolicy) throw new Error('network policy update failed');
      if (provider.policyGate) {
        provider.policyBlocked = true;
        await provider.policyGate.promise;
        provider.policyBlocked = false;
      }
      // The real adapter builds the policy, so validation of the grant set
      // (shared-scope alias/sandbox mismatch) must run here too.
      provider.policyCalls.push(
        buildControlNetworkPolicy(grants, undefined, { WORKER_URL: VERCEL_TARGET })
      );
      provider.policyFrameCounts.push(provider.framesSeen());
    },
    async logs() {
      return '';
    },
  };
  return provider;
}

function kiloSessionIdFor(sessionId: string): string {
  if (sessionId === LEGACY_SESSION) return LEGACY_KILO_SESSION;
  return sessionId === SESSION_NEXT
    ? 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb'
    : 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
}

function b64url(value: string): string {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** A Kilo token that decodes to `runtimeAuthorization`, enabling the Vercel runtime proxy. */
function runtimeAuthorizedKiloToken(signature = 'sig'): string {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ runtimeAuthorization: { id: 'ra_1' } }));
  return `${header}.${payload}.${signature}`;
}

function credentialsSource(
  sessionId: string,
  options: {
    userId?: string;
    kiloToken?: string;
    repository?: ControlPlaneCredentialSource['repository'];
  } = {}
): ControlPlaneCredentialSource {
  return {
    userId: options.userId ?? 'user_123',
    kiloSessionId: kiloSessionIdFor(sessionId),
    kiloToken: options.kiloToken ?? runtimeAuthorizedKiloToken(),
    orgId: 'org_123',
    repository: options.repository ?? { type: 'github', repo: 'acme/widgets' },
    scopeId: sessionId,
  };
}

function routeSpec(sessionId: string): ControlPlaneRouteSpec {
  // The input spec must carry no credential material: git and kilo come from the
  // issued grant (B3 review 2, N3).
  return {
    sessionId,
    kiloSessionId: kiloSessionIdFor(sessionId),
    directory: `/workspace/${sessionId}`,
    attemptId: `${sessionId}-requested`,
  };
}

const LEGACY_SCOPE = 'legacy_scope';
const LEGACY_SESSION = 'workspace_33333333-3333-3333-3333-333333333333';
const LEGACY_KILO_SESSION = 'ses_cccccccccccccccccccccccccc';
const LOCAL_KILO_TARGETS = {
  backendBaseUrl: 'https://api.kilo.ai',
  providerBaseUrl: 'https://api.kilo.ai',
  sessionIngestBaseUrl: 'https://ingest.kilosessions.ai',
};

/** The grant shape written before the direct containment-off fallback was removed. */
function legacyGrant(input: {
  sessionId: string;
  kiloSessionId: string;
  scopeId: string;
  directory: string;
  targets: {
    backendBaseUrl: string;
    providerBaseUrl: string;
    sessionIngestBaseUrl: string;
  };
  provider?: 'cloudflare' | 'vercel';
}) {
  const now = Date.now();
  return {
    version: 1,
    containmentEnabled: false,
    scopeId: input.scopeId,
    sandboxId: SANDBOX_ID,
    directory: input.directory,
    userId: 'user_123',
    orgId: 'org_123',
    provider: input.provider ?? 'cloudflare',
    members: [{ sessionId: input.sessionId, kiloSessionId: input.kiloSessionId }],
    repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    kilo: { token: NATIVE_KILO_TOKEN, targets: input.targets, capabilities: {} },
    preparedAt: now,
    expiresAt: now + 60 * 60 * 1000,
  };
}

function prepareInput(
  sessionId: string,
  source: ControlPlaneCredentialSource = credentialsSource(sessionId),
  spec: ControlPlaneRouteSpec = routeSpec(sessionId)
): ControlPlanePrepareInput {
  return { spec, credentials: source };
}

function promptPayload(messageId: string) {
  return {
    messageId,
    turn: { type: 'prompt' as const, prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

function readRouteRow(stub: DurableObjectStub<SandboxControlV2>, sessionId: string) {
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    const row = rows[0];
    if (row === undefined) return null;
    const grant = row.grant === null ? null : readScopeGrant(db, row.grant);
    return { ...row, grant: grant === null ? null : JSON.stringify(grant) };
  });
}

async function patchGrant(
  stub: DurableObjectStub<SandboxControlV2>,
  sessionId: string,
  patch: (grant: Record<string, unknown>) => Record<string, unknown>
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    const row = rows[0];
    if (row === undefined || row.grant === null) throw new Error('route has no grant');
    const existing = readScopeGrant(db, row.grant);
    if (existing === null) throw new Error('scope has no grant');
    const grant = patch(existing);
    await db
      .update(scopeGrants)
      .set({ grant: JSON.stringify(grant) })
      .where(eq(scopeGrants.id, row.grant));
  });
}

function setGrantExpiry(
  stub: DurableObjectStub<SandboxControlV2>,
  sessionId: string,
  expiresAt: number
): Promise<void> {
  return patchGrant(stub, sessionId, grant => ({ ...grant, expiresAt }));
}

async function setup(
  provider: FakeProvider,
  broker: FakeCredentialBroker = createFakeCredentialBroker(),
  extraEnv: Record<string, unknown> = {},
  sandboxId: string = SANDBOX_ID
): Promise<DurableObjectStub<SandboxControlV2>> {
  const stub = sandboxNamespace.getByName(sandboxId);
  // R1: a Vercel route with a runtime proxy now mints a handle on the first
  // connected `session.prepare`; the fake Session peer mints a verifiable one.
  const sessionPeer = createRuntimeProxyMintingPeer(env, sessionId => ({
    userId: 'user_123',
    kiloSessionId: kiloSessionIdFor(sessionId),
  }));
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, {
      WORKER_URL: VERCEL_TARGET,
      KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
      KILO_OPENROUTER_BASE: 'https://api.kilo.ai',
      KILO_SESSION_INGEST_URL: 'https://ingest.kilosessions.ai',
      ...extraEnv,
    });
    installFakeProvider(instance, provider.adapter);
    Object.assign(instance, {
      sessionPeerFor: (_ownerId: string, sessionId: string) => sessionPeer(sessionId),
    });
  });
  return stub;
}

/** Prepare a route, connect a wrapper and drive it ready. Returns its prepare frame. */
async function prepareWarmRoute(
  stub: DurableObjectStub<SandboxControlV2>,
  provider: FakeProvider,
  input: ControlPlanePrepareInput = prepareInput(SESSION),
  runtimeContract: 'legacy' | 'worktree' = 'worktree',
  connectOptions: {
    workspaceConfiguration?: boolean;
    runtimeInstructions?: boolean;
    reviewPublication?: boolean;
    autoGit?: boolean;
    reviewExpectedHead?: boolean;
  } = {}
): Promise<{
  wrapper: FakeWrapper;
  prepareFrame: ControlPlaneWrapperFrame | null;
  credential: string;
  allocationId: string;
}> {
  const view = await stub.prepare(input);
  expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  const wrapper = await FakeWrapper.connect({
    sandboxId: SANDBOX_ID,
    credential,
    runtimeContract,
    ...connectOptions,
  });
  expect(
    await wrapper.hello({
      wrapperId: 'wr_1',
      allocationId,
      ...(connectOptions.autoGit ? { autoGit: true } : {}),
    })
  ).toEqual({
    type: 'welcome',
    protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    ...(connectOptions.autoGit ? { autoGit: true } : {}),
  });
  const prepareFrame = await wrapper.next();
  wrapper.send({ type: 'session.ready', sessionId: input.spec.sessionId });
  await waitFor(async () => {
    expect(await stub.status({ sessionId: input.spec.sessionId })).toMatchObject({
      sessionId: input.spec.sessionId,
      view: { state: 'ready', attemptId: expect.any(String) },
    });
  });
  return { wrapper, prepareFrame, credential, allocationId };
}

/** A source that enables the Vercel runtime proxy (Kilo token with runtimeAuthorization). */
function vercelSource(sessionId: string): ControlPlaneCredentialSource {
  return credentialsSource(sessionId, {
    kiloToken: runtimeAuthorizedKiloToken(),
    repository: { type: 'git', url: 'https://github.com/acme/widgets.git', platform: 'github' },
  });
}

async function setupVercel(
  provider: FakeProvider,
  broker: FakeCredentialBroker,
  allocation?: { allocationName: string; locator: VercelProviderLocator }
): Promise<DurableObjectStub<SandboxControlV2>> {
  const stub = await setup(provider, broker, {
    WORKER_URL: VERCEL_TARGET,
    KILOCODE_BACKEND_BASE_URL: VERCEL_TARGET,
    KILO_OPENROUTER_BASE: VERCEL_TARGET,
    KILO_SESSION_INGEST_URL: VERCEL_TARGET,
  });
  await runInDurableObject(stub, async instance => {
    await instance.ensureAllocation({
      provider: 'vercel',
      byoc: {
        userId: 'user_123',
        credentialId: '22222222-2222-4222-8222-222222222222',
      },
      allocationName: SANDBOX_ID,
      ...allocation,
      containment: WORKTREE_CREDENTIAL_CONTAINMENT,
    });
  });
  return stub;
}

/** A legacy isolated key: an egress allowlist needs an isolated sandbox. */
const RESTRICTED_SANDBOX_ID = 'ses-0123456789abcdef';

/** A Vercel sandbox whose pin holds an egress allowlist; the fake adapter stands in for the policy. */
async function setupRestrictedVercel(
  provider: FakeProvider,
  broker: FakeCredentialBroker
): Promise<DurableObjectStub<SandboxControlV2>> {
  const stub = await setup(
    provider,
    broker,
    {
      WORKER_URL: VERCEL_TARGET,
      KILOCODE_BACKEND_BASE_URL: VERCEL_TARGET,
      KILO_OPENROUTER_BASE: VERCEL_TARGET,
      KILO_SESSION_INGEST_URL: VERCEL_TARGET,
    },
    RESTRICTED_SANDBOX_ID
  );
  await runInDurableObject(stub, async instance => {
    await instance.ensureAllocation({
      provider: 'vercel',
      byoc: { userId: 'user_123', credentialId: '22222222-2222-4222-8222-222222222222' },
      allocationName: RESTRICTED_SANDBOX_ID,
      containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      egressMode: 'allowlist',
      egressAllowlist: ['example.com'],
    });
  });
  return stub;
}

/** The stop reasons of the allocation transitions that `action` causes. */
async function captureStopReasons(action: () => Promise<unknown>): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const spy = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
    const bounded = fields as unknown as Record<string, unknown>;
    if (bounded.diagnosticEvent === 'allocation_transition' && bounded.event === 'stop-requested') {
      reasons.push(bounded.stopReason);
    }
    return logger;
  });
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
  return reasons;
}

async function reconstructPreB(
  stub: DurableObjectStub<SandboxControlV2>,
  provider: FakeProvider,
  check: (
    instance: SandboxControlV2,
    updates: Array<{ sessionId: string; update: ControlPlaneRouteUpdate }>,
    state: DurableObjectState
  ) => Promise<void>
): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    const db = drizzle(state.storage);
    const rows = db.select().from(routesTable).all();
    const allocation = db.select().from(allocationTable).get();
    if (allocation === undefined) throw new Error('missing allocation fixture');
    const snapshots = rows.map(row => {
      const grant = row.grant === null ? null : readScopeGrant(db, row.grant);
      if (grant === null) throw new Error('missing grant fixture');
      return {
        ...row,
        grant: JSON.stringify({
          ...grant,
          members: grant.members.filter(member => member.sessionId === row.session_id),
          kilo: {
            ...grant.kilo,
            ...(row.session_id === SESSION
              ? {}
              : { alias: createControlPlaneCredential(SANDBOX_ID, 'kilo') }),
            capabilities: {},
            ...(grant.kilo.runtimeProxy === undefined
              ? {}
              : {
                  runtimeProxy: {
                    ...grant.kilo.runtimeProxy,
                    members: grant.kilo.runtimeProxy.members.filter(
                      member => member.sessionId === row.session_id
                    ),
                  },
                }),
          },
        }),
      };
    });
    const retained = await state.storage.list();
    await state.storage.deleteAll();
    const first = migrations.journal.entries[0];
    if (first === undefined) throw new Error('missing pre-B generated migration');
    await migrate(db, {
      journal: { entries: [first] },
      migrations: { m0000: migrations.migrations.m0000 },
    });
    for (const [key, value] of retained) await state.storage.put(key, value);
    expect(await state.storage.get('control_plane_generation')).toBe(2);
    // Raw SQL: the pre-B allocation table predates `create_attempt`.
    db.run(
      sql`INSERT INTO allocation (id, state, allocation_id, connection_id, provider_ref, wrapper_id,
              last_frame_at, last_activity_at, create_deadline_at, first_connect_deadline_at,
              stop_attempt, stop_pending, stop_at, unconfirmed_provider_ref, provider_pin)
          VALUES (${allocation.id}, ${allocation.state}, ${allocation.allocation_id},
              ${allocation.connection_id}, ${allocation.provider_ref}, ${allocation.wrapper_id},
              ${allocation.last_frame_at}, ${allocation.last_activity_at},
              ${allocation.create_deadline_at}, ${allocation.first_connect_deadline_at},
              ${allocation.stop_attempt}, ${allocation.stop_pending}, ${allocation.stop_at},
              ${allocation.unconfirmed_provider_ref}, ${allocation.provider_pin})`
    );
    // Raw SQL: the pre-B routes table predates `repo_key`, which the schema now carries.
    for (const snapshot of snapshots) {
      db.run(
        sql`INSERT INTO routes (session_id, spec, grant, credential_source, state, attempt_id, attempt_deadline_at, reason, updated_at)
            VALUES (${snapshot.session_id}, ${snapshot.spec}, ${snapshot.grant}, ${snapshot.credential_source},
                    ${snapshot.state}, ${snapshot.attempt_id}, ${snapshot.attempt_deadline_at}, ${snapshot.reason}, ${snapshot.updated_at})`
      );
    }
    const updates: Array<{ sessionId: string; update: ControlPlaneRouteUpdate }> = [];
    const reconstructed = new SandboxControlV2(state, instance.env);
    installFakeProvider(reconstructed, provider.adapter);
    Object.assign(reconstructed, {
      // A reconstructed instance keeps the fixture membership reader, so these
      // route tests run against a current member.
      organizationMembershipFor: async () => true,
      sessionPeerFor: (_ownerId: string, sessionId: string) => ({
        onRoute: async (update: ControlPlaneRouteUpdate) => {
          updates.push({ sessionId, update });
        },
        onEvents: async () => {},
        onOutcome: async () => {},
        getRuntimeProxyDelegationExpiresAt: async () => Date.now() + 24 * 60 * 60_000,
        issueRuntimeCredentialProxyGrant: async () => null,
      }),
    });
    await check(reconstructed, updates, state);
  });
}

afterEach(async () => {
  syntheticIdentity.contract = null;
  syntheticIdentity.credential = null;
  syntheticIdentity.key.mockReset();
  vi.restoreAllMocks();
  await reset();
});

const SCM_REPOSITORIES = {
  github: { type: 'github', repo: 'acme/widgets' },
  gitlab: { type: 'gitlab', url: 'https://gitlab.example/acme/widgets.git' },
  bitbucket: {
    type: 'bitbucket',
    url: 'https://bitbucket.org/acme/widgets.git',
    workspaceUuid: '11111111-1111-4111-8111-111111111111',
    repositoryUuid: '22222222-2222-4222-8222-222222222222',
    bitbucketIntegrationId: '33333333-3333-4333-8333-333333333333',
  },
} satisfies Record<string, ControlPlaneCredentialSource['repository']>;

async function setupSyntheticVercel(provider: FakeProvider) {
  syntheticIdentity.contract = {
    issuerForTeam: () => 'https://oidc.vercel.com/synthetic',
    sandboxIdForRef: ref => ref.sessionId,
  };
  const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
  syntheticIdentity.key.mockResolvedValue(signing.publicKey);
  syntheticIdentity.credential = {
    userId: 'user_123',
    credentialId: '22222222-2222-4222-8222-222222222222',
    setupStatus: 'ready',
    teamId: 'team-synthetic',
    projectId: 'project-synthetic',
    teamSlug: 'synthetic',
  } as byocCredentials.ByocVercelCredential;
  provider.adapter.create = async intent => {
    provider.intents.push(intent);
    const providerRef = JSON.stringify({
      sandboxName: intent.allocationName,
      sessionId: intent.intentId,
    });
    provider.refs.push(providerRef);
    return { providerRef };
  };
  const broker = createFakeCredentialBroker();
  const issue = broker.issueGitHubSessionCapability;
  Object.assign(broker, {
    getTokenForRepo: async () => ({
      success: true,
      token: 'synthetic-legacy-token',
      installationId: '1',
      accountLogin: 'acme',
      appType: 'standard',
    }),
    issueGitHubSessionCapability: async () => ({
      ...(await issue()),
      source: 'installation',
      permissionScope: 'repository',
    }),
    issueGitLabSessionCapability: async () => ({
      success: true,
      capability: 'kgl2.synthetic',
      instanceOrigin: 'https://gitlab.example',
      instanceHost: 'gitlab.example',
      projectPath: 'acme/widgets',
      integrationId: '33333333-3333-4333-8333-333333333333',
      authType: 'oauth',
      identity: { accountId: 'synthetic-account', accountLogin: null },
      glabIsOAuth2: true,
    }),
    issueBitbucketSessionCapability: async () => ({
      success: true,
      capability: 'kbb1.synthetic',
      gitUrl: SCM_REPOSITORIES.bitbucket.url,
    }),
  });
  const stub = await setupVercel(provider, broker, {
    allocationName: 'physical-synthetic',
    locator: {
      teamId: 'team-synthetic',
      projectId: 'project-synthetic',
      snapshotId: 'snapshot-synthetic',
      runtimeBuildId: 'runtime-synthetic',
      runtime: 'node24',
    },
  });
  const admission = async (
    url: string,
    authorization: { authorization?: string; privateToken?: string },
    claims: Record<string, unknown> = {},
    receiver: Pick<SandboxControlV2, 'getAllocationState' | 'admitScmForward'> = stub
  ) => {
    const state = await receiver.getAllocationState();
    const ref = JSON.parse(state.providerRef ?? '{}');
    return receiver.admitScmForward({
      oidcToken: jwt.sign(
        {
          iss: 'https://oidc.vercel.com/synthetic',
          aud: `${VERCEL_TARGET}/scm/vercel/${SANDBOX_ID}`,
          exp: Math.floor(Date.now() / 1000) + 600,
          team_id: 'team-synthetic',
          project_id: 'project-synthetic',
          sandbox_id: ref.sessionId,
          ...claims,
        },
        signing.privateKey,
        { algorithm: 'RS256', keyid: 'synthetic' }
      ),
      target: { url, method: 'GET' },
      authorization,
    });
  };
  return { stub, admission, broker };
}

describe.each(['cloudflare', 'vercel'] as const)(
  '%s shared admission persistence',
  providerName => {
    it('renews expired capability material through the real DO and preserves its alias', async () => {
      const provider = createFakeProvider();
      const nativeBroker = createFakeCredentialBroker();
      const setupResult =
        providerName === 'vercel'
          ? await setupSyntheticVercel(provider)
          : { stub: await setup(provider, nativeBroker), broker: nativeBroker, admission: null };
      const { stub, broker, admission } = setupResult;
      await prepareWarmRoute(stub, provider);
      const initial = sessionCredentialGrantSchema.parse(
        JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}')
      );
      if (!initial.scm?.alias || !initial.scm.capability || !initial.outboundContainerId)
        throw new Error('missing bound SCM grant');
      const alias = initial.scm.alias;
      await patchGrant(stub, SESSION, value => {
        const current = sessionCredentialGrantSchema.parse(value);
        if (!current.scm?.capability) throw new Error('missing capability');
        return {
          ...current,
          scm: {
            ...current.scm,
            capability: {
              ...current.scm.capability,
              issuedAt: Date.now() - 60_000,
              expiresAt: Date.now() - 1000,
            },
          },
        };
      });
      const beforeIssued = broker.githubIssued();
      const url = 'https://github.com/acme/widgets.git/info/refs';
      if (admission) {
        expect(await admission(url, { authorization: `Bearer ${alias}` })).toMatchObject({
          ok: true,
          authority: { type: 'managed', provider: 'github' },
        });
      } else {
        expect(
          await stub.resolveCredential({
            credential: alias,
            outboundContainerId: initial.outboundContainerId,
            url,
            method: 'GET',
          })
        ).not.toBeNull();
      }
      expect(broker.githubIssued()).toBe(beforeIssued + 1);
      await runInDurableObject(stub, async (instance, state) => {
        const reconstructed = new SandboxControlV2(state, instance.env);
        await reconstructed.getAllocationState();
        const persisted = listScopeGrants(drizzle(state.storage));
        expect(persisted).toHaveLength(1);
        expect(persisted[0].scm?.alias).toBe(alias);
        expect(persisted[0].scm?.capability?.credential).not.toBe(
          initial.scm?.capability?.credential
        );
        expect(persisted[0].scm?.capability?.expiresAt).toBeGreaterThan(Date.now());
      });
    });
  }
);

describe('bound Vercel SCM lifecycle with synthetic provider contracts', () => {
  it.each(['gitlab', 'bitbucket'] as const)(
    'keeps new %s preparation dormant without verified provider contracts',
    async purpose => {
      const provider = createFakeProvider();
      const { stub } = await setupSyntheticVercel(provider);
      syntheticIdentity.contract = null;
      expect(
        await stub.prepare(
          prepareInput(
            SESSION,
            credentialsSource(SESSION, { repository: SCM_REPOSITORIES[purpose] })
          )
        )
      ).toMatchObject({ state: 'failed', reason: 'provider_identity_mismatch' });
      expect(provider.policyCalls).toEqual([]);
      expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
      await runInDurableObject(stub, (_instance, state) =>
        expect(listScopeGrants(drizzle(state.storage))).toEqual([])
      );
    }
  );

  it.each(['github', 'gitlab', 'bitbucket'] as const)(
    'reconstructs %s authority and admits every carrier through the real DO',
    async purpose => {
      const provider = createFakeProvider();
      const { stub, admission } = await setupSyntheticVercel(provider);
      const source = credentialsSource(SESSION, { repository: SCM_REPOSITORIES[purpose] });
      const { prepareFrame } = await prepareWarmRoute(
        stub,
        provider,
        prepareInput(SESSION, source)
      );
      if (prepareFrame?.type !== 'session.prepare' || !prepareFrame.credentials.git)
        throw new Error('missing SCM preparation');
      const alias = prepareFrame.credentials.git.token;
      const row = await readRouteRow(stub, SESSION);
      const grant = sessionCredentialGrantSchema.parse(JSON.parse(row?.grant ?? '{}'));
      if (!grant.scm?.capability) throw new Error('missing bound grant');
      expect(grant.outboundContainerId).toBe(SANDBOX_ID);
      expect(grant.scm?.nativeToken).toBeUndefined();
      expect(JSON.stringify(prepareFrame)).not.toContain(grant.scm?.capability?.credential);
      const malformed = [
        { ...grant, scm: { ...grant.scm, nativeToken: 'synthetic-mixed-token' } },
        { ...grant, outboundContainerId: undefined },
        {
          ...grant,
          scm: {
            ...grant.scm,
            capability: { ...grant.scm.capability, outboundContainerId: 'foreign-binding' },
          },
        },
        {
          ...grant,
          scm: {
            ...grant.scm,
            capability: {
              ...grant.scm.capability,
              credential: purpose === 'github' ? 'kgl2.wrong' : 'kgh2.wrong',
            },
          },
        },
        {
          ...grant,
          scm: { ...grant.scm, alias: createControlPlaneCredential(SANDBOX_ID, 'kilo') },
        },
        ...(purpose === 'github'
          ? [{ ...grant, repository: { ...grant.repository, authentication: 'explicit' } }]
          : [{ ...grant, scm: { ...grant.scm, githubAppType: 'standard' } }]),
        ...(purpose === 'gitlab'
          ? [
              { ...grant, scm: { ...grant.scm, gitlab: undefined } },
              ...['projectPath', 'integrationId', 'authType', 'identity'].map(key => ({
                ...grant,
                scm: { ...grant.scm, gitlab: { ...grant.scm?.gitlab, [key]: undefined } },
              })),
              {
                ...grant,
                scm: {
                  ...grant.scm,
                  gitlab: {
                    ...grant.scm.gitlab,
                    identity: { accountId: null, accountLogin: null },
                  },
                },
              },
            ]
          : []),
        ...(purpose === 'bitbucket'
          ? [
              { ...grant, orgId: undefined },
              { ...grant, repository: { ...grant.repository, repositoryUuid: undefined } },
            ]
          : []),
      ];
      for (const value of malformed) {
        expect(persistedSessionCredentialGrantSchema.safeParse(value).success).toBe(false);
        expect(sessionCredentialGrantSchema.safeParse(value).success).toBe(false);
      }
      await runInDurableObject(stub, async (instance, state) => {
        const reconstructed = new SandboxControlV2(state, instance.env);
        expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('ready');
        expect(listScopeGrants(drizzle(state.storage))).toEqual([grant]);
        expect(
          await reconstructed.resolveCredential({
            credential: alias,
            outboundContainerId: SANDBOX_ID,
            url: grant.scm?.gitUrl ?? '',
            method: 'GET',
          })
        ).toBeNull();
        expect(
          await admission(
            `${grant.scm?.gitUrl}/info/refs`,
            { authorization: `Bearer ${alias}` },
            {},
            reconstructed
          )
        ).toMatchObject({ ok: true, authority: { type: 'managed', provider: purpose } });
      });
      const url = `${grant.scm?.gitUrl}/info/refs?service=git-upload-pack`;
      const username = { github: 'x-access-token', gitlab: 'oauth2', bitbucket: 'x-token-auth' }[
        purpose
      ];
      for (const authorization of [
        {},
        { authorization: 'Bearer caller-owned' },
        { authorization: `Bearer ${alias}` },
        { authorization: `Basic ${btoa(`${username}:${alias}`)}` },
        ...(purpose === 'gitlab'
          ? [{ privateToken: alias }, { authorization: `Bearer ${alias}`, privateToken: alias }]
          : []),
      ]) {
        expect(await admission(url, authorization)).toEqual(expect.objectContaining({ ok: true }));
        expect(await admission(url, authorization, { team_id: 'foreign-team' })).toMatchObject({
          ok: false,
          status: 401,
        });
        expect(
          await admission(url, authorization, { sandbox_id: 'retired-instance' })
        ).toMatchObject({ ok: false, status: 401 });
        expect(
          await admission(url, authorization, { sandbox_name: 'wrong-physical-name' })
        ).toMatchObject({ ok: false, status: 401 });
        expect(await admission('https://off-list.example/repo', authorization)).toMatchObject({
          ok: false,
          code: 'target_denied',
        });
      }
      expect(
        await admission(url, {
          authorization: `Bearer ${createControlPlaneCredential(SANDBOX_ID, purpose)}`,
        })
      ).toMatchObject({ ok: false, code: 'credential_denied' });
      expect(
        await admission(url, {
          authorization: `Bearer ${createControlPlaneCredential('sbx_foreign', purpose)}`,
        })
      ).toMatchObject({ ok: false, code: 'credential_denied' });
      expect(
        await admission(url, { authorization: `Bearer ${alias}`, privateToken: 'caller-owned' })
      ).toMatchObject({ ok: false, code: 'credential_denied' });
      await stub.release({ sessionId: SESSION });
      expect(await admission(url, { authorization: `Bearer ${alias}` })).toMatchObject({
        ok: false,
      });
    }
  );

  it.each([
    ['capability', 'git'],
    ['git', 'capability'],
  ] as const)('composes %s and %s scopes and removes only retired forwarding', async (...order) => {
    const provider = createFakeProvider();
    const { stub, admission } = await setupSyntheticVercel(provider);
    const sessions = [SESSION, SESSION_NEXT];
    const sources = order.map((kind, index) => ({
      ...credentialsSource(sessions[index]),
      repository:
        kind === 'git'
          ? { type: 'git' as const, url: 'https://github.com/acme/public.git' }
          : { type: 'github' as const, repo: 'acme/widgets' },
    }));
    const first = await prepareWarmRoute(stub, provider, prepareInput(sessions[0], sources[0]));
    expect((await stub.prepare(prepareInput(sessions[1], sources[1]))).state).toBe('preparing');
    expect((await first.wrapper.next())?.type).toBe('session.prepare');
    const grants = await runInDurableObject(stub, (_instance, state) =>
      listScopeGrants(drizzle(state.storage))
    );
    expect(grants).toHaveLength(2);
    for (const grant of grants)
      expect(sessionCredentialGrantSchema.safeParse(grant).success).toBe(true);
    const capability = grants.find(grant => grant.scm?.capability);
    if (!capability?.scm?.alias) throw new Error('missing managed scope');
    const installed = provider.policyCalls.at(-1) as ReturnType<typeof buildControlNetworkPolicy>;
    expect(installed.allow['api.github.com']?.at(-1)).toEqual({
      forwardURL: `${VERCEL_TARGET}/scm/vercel/${SANDBOX_ID}`,
    });
    expect(
      await admission('https://github.com/acme/widgets.git/info/refs', {
        authorization: `Bearer ${capability.scm.alias}`,
      })
    ).toMatchObject({ ok: true, authority: { type: 'managed' } });
    await stub.release({ sessionId: capability.members[0].sessionId });
    expect(JSON.stringify(provider.policyCalls.at(-1))).not.toContain('forwardURL');
    expect(
      await admission('https://github.com/acme/widgets.git/info/refs', {
        authorization: `Bearer ${capability.scm.alias}`,
      })
    ).toMatchObject({ ok: false });
    await runInDurableObject(stub, async (instance, state) => {
      const reconstructed = new SandboxControlV2(state, instance.env);
      const retained = listScopeGrants(drizzle(state.storage));
      expect(retained).toHaveLength(1);
      for (const grant of retained)
        expect(
          (await reconstructed.status({ sessionId: grant.members[0].sessionId })).view.state
        ).not.toBe('failed');
    });
  });

  it('publishes neither a managed scope nor session.credentials after failed policy installation', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION))
    );
    provider.framesSeen = () => wrapper.receivedFrames();
    const before = (await readRouteRow(stub, SESSION))?.grant;
    provider.failPolicy = true;
    const view = await stub.prepare(prepareInput(SESSION_NEXT));
    expect(view.state).toBe('failed');
    expect((await readRouteRow(stub, SESSION_NEXT))?.grant).toBeNull();
    expect((await readRouteRow(stub, SESSION))?.grant).toBe(before);
    expect(await wrapper.next(50)).toBeNull();
    await runInDurableObject(stub, (_instance, state) =>
      expect(listScopeGrants(drizzle(state.storage))).toHaveLength(1)
    );
  });
});

describe('SandboxControlV2 credentials (B3)', () => {
  it.each(['create', 'launch'] as const)(
    'admits a fail-closed probe while provider %s remains pending outside the lifecycle queue',
    async stage => {
      const provider = createFakeProvider();
      const gate = createDeferred();
      let pending = false;
      if (stage === 'create') {
        const create = provider.adapter.create;
        provider.adapter.create = async intent => {
          pending = true;
          await gate.promise;
          return create(intent);
        };
      } else {
        const launch = provider.adapter.launch;
        provider.adapter.launch = async (ref, input) => {
          pending = true;
          await gate.promise;
          return launch(ref, input);
        };
      }
      const stub = await setupVercel(provider, createFakeCredentialBroker());
      try {
        await waitFor(() => expect(pending).toBe(true));
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const admission = await Promise.race([
            stub.admitScmForward({
              oidcToken: 'synthetic-probe',
              target: {
                url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
                method: 'GET',
              },
              authorization: {},
            }),
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(
                () => reject(new Error('Admission waited on provider work')),
                1000
              );
            }),
          ]);
          expect(admission).toEqual({ ok: false, status: 403, code: 'allocation_unavailable' });
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        gate.resolve();
        await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      }
    }
  );

  it('fails new managed Vercel preparation specifically when provider contracts are unverified, without injection fallback or grant publication', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability;
    Object.assign(broker, {
      issueGitHubSessionCapability: async () => ({
        ...(await issue()),
        source: 'installation',
        permissionScope: 'repository',
      }),
    });
    const stub = await setupVercel(provider, broker);
    const view = await stub.prepare(
      prepareInput(SESSION, {
        ...credentialsSource(SESSION),
        createdOnPlatform: 'cloud-agent-web',
      })
    );
    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'provider_identity_mismatch',
    });
    expect(provider.policyCalls).toEqual([]);
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    await runInDurableObject(stub, (_instance, state) => {
      expect(listScopeGrants(drizzle(state.storage))).toEqual([]);
    });
  });

  it('retires a saved direct allocation before replacing it with containment', async () => {
    const provider = createFakeProvider();
    let stops = 0;
    provider.adapter.stop = async () => {
      stops += 1;
      return 'terminal';
    };
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const allocation = db.select().from(allocationTable).get();
      if (!allocation?.provider_pin) throw new Error('Missing provider pin');
      const pin = JSON.parse(allocation.provider_pin);
      db.update(allocationTable)
        .set({
          provider_pin: JSON.stringify({ ...pin, containment: { kilocode: false, github: false } }),
        })
        .where(eq(allocationTable.id, 'current'))
        .run();
      const reconstructed = new SandboxControlV2(state, instance.env);
      installFakeProvider(reconstructed, provider.adapter);
      Object.assign(reconstructed, {
        organizationMembershipFor: async () => true,
        sessionPeerFor: () => ({
          onRoute: async () => {},
          onEvents: async () => {},
          onOutcome: async () => {},
        }),
      });
      expect((await reconstructed.getAllocationState()).kind).toBe('stopping');
      expect(db.select().from(scopeGrants).all()).toEqual([]);
      expect(
        await reconstructed.deliver({
          sessionId: SESSION,
          messages: [promptPayload('msg_direct_upgrade')],
        })
      ).toBe('not_ready');
      expect(stops).toBe(0);
      await reconstructed.alarm();
      await waitFor(async () =>
        expect((await reconstructed.getAllocationState()).kind).toBe('stopped')
      );
      await reconstructed.prepare(prepareInput(SESSION));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
      expect(stops).toBe(1);
      expect(provider.intents[1]?.containment).toEqual({
        kilocode: true,
        github: true,
        worktreeScoped: true,
      });
    });
  });

  it('retires pre-B generation-2 JSON grants and recovers modern shared sends', async () => {
    const provider = createFakeProvider();
    let stopCalls = 0;
    provider.adapter.stop = async () => {
      stopCalls += 1;
      return 'terminal';
    };
    const stub = await setup(provider, createFakeCredentialBroker(), {
      WORKER_URL: VERCEL_TARGET,
    });
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        {
          ...credentialsSource(sessionId),
          scopeId: 'upgrade_shared',
        },
        {
          ...routeSpec(sessionId),
          directory: '/workspace/upgrade_shared',
          runtimeIsolation: 'per-session' as const,
        }
      );
    const { wrapper, prepareFrame } = await prepareWarmRoute(stub, provider, input(SESSION));
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing old preparation');
    await stub.prepare(input(SESSION_NEXT));
    expect((await wrapper.next())?.type).toBe('session.prepare');
    await reconstructPreB(stub, provider, async (reconstructed, updates, state) => {
      expect(
        await reconstructed.deliver({
          sessionId: SESSION,
          messages: [promptPayload('msg_upgrade')],
        })
      ).toBe('not_ready');
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('failed');
      expect((await reconstructed.status({ sessionId: SESSION_NEXT })).view.state).toBe('failed');
      expect((await reconstructed.getAllocationState()).kind).toBe('stopping');
      expect(stopCalls).toBe(0);
      const retiredState = await reconstructed.getAllocationState();
      expect(retiredState).toMatchObject({ stopAttempt: 1, stopPending: true });
      const db = drizzle(state.storage);
      expect(db.select().from(scopeGrants).all()).toEqual([]);
      expect(
        db
          .select()
          .from(routesTable)
          .all()
          .every(route => route.grant === null && route.state === 'failed')
      ).toBe(true);
      const resumed = await restart(reconstructed, state, fresh =>
        installFakeProvider(fresh, provider.adapter)
      );
      expect(await resumed.getAllocationState()).toEqual(retiredState);
      await waitFor(() =>
        expect(updates.map(entry => [entry.sessionId, entry.update.state])).toEqual([
          [SESSION, 'lost'],
          [SESSION_NEXT, 'failed'],
        ])
      );
      expect(
        updates.every(
          entry => 'reason' in entry.update && entry.update.reason === 'agent_restarted'
        )
      ).toBe(true);
      expect(
        await reconstructed.resolveCredential({
          credential: prepareFrame.credentials.kilo.token,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          url: 'https://api.kilo.ai/api/openrouter/chat/completions',
          method: 'POST',
        })
      ).toBeNull();
      expect(
        await reconstructed.getRuntimeCredentialProxyFence({
          ownerId: 'user_123',
          sessionId: SESSION,
          kiloSessionId: kiloSessionIdFor(SESSION),
          directory: '/workspace/upgrade_shared',
        })
      ).toBeNull();
      const view = await reconstructed.prepare(input(SESSION));
      expect(view.state).toBe('preparing');
      await reconstructed.alarm();
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
      expect(stopCalls).toBe(1);
      expect((await reconstructed.getAllocationState()).kind).toBe('starting');
    });
    const launch = provider.launchEnvs[1];
    if (launch === undefined) throw new Error('missing upgraded launch');
    const replacement = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    await replacement.hello({
      wrapperId: 'wr_upgrade',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
    });
    const reconnectedFrames = [await replacement.next(), await replacement.next()];
    expect(reconnectedFrames.find(frame => frame?.type === 'session.release')).toEqual({
      type: 'session.release',
      sessionId: SESSION_NEXT,
    });
    const first = reconnectedFrames.find(frame => frame?.type === 'session.prepare');
    if (first?.type !== 'session.prepare') throw new Error('missing upgraded preparation');
    expect(first.credentials.kilo.token === prepareFrame.credentials.kilo.token).toBe(false);
    expect(Boolean(first.credentials.proxy?.handle)).toBe(true);
    replacement.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready')
    );
    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [promptPayload('msg_upgrade_recovered')],
      })
    ).toBe('sent');
    expect((await replacement.next())?.type).toBe('session.prompt');
    expect((await stub.prepare(input(SESSION_NEXT))).state).toBe('preparing');
    const second = await replacement.next();
    if (second?.type !== 'session.prepare') throw new Error('missing upgraded sibling preparation');
    expect(second.credentials.kilo.token === first.credentials.kilo.token).toBe(true);
    replacement.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION_NEXT })).view.state).toBe('ready')
    );
    const resolve = (url: string, credential = first.credentials.kilo.token, method = 'POST') =>
      stub.resolveCredential({
        credential,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url,
        method,
      });
    expect(first.credentials.proxy?.handle === second.credentials.proxy?.handle).toBe(false);
    expect(await resolve('https://api.kilo.ai/api/openrouter/chat/completions')).toBeNull();
    await stub.release({ sessionId: SESSION });
    expect((await stub.getAllocationState()).kind).toBe('connected');
    expect(
      await resolve(
        'https://github.com/acme/widgets.git/info/refs',
        first.credentials.git?.token,
        'GET'
      )
    ).not.toBeNull();
    await runInDurableObject(stub, async (instance, state) => {
      const again = new SandboxControlV2(state, instance.env);
      expect((await again.status({ sessionId: SESSION_NEXT })).view.state).toBe('ready');
      expect(await state.storage.get('control_plane_generation')).toBe(2);
      expect(drizzle(state.storage).select().from(scopeGrants).all()).toHaveLength(1);
    });
  });

  it('retires a credential-bearing ready route with a missing canonical owner', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const row = db.select().from(routesTable).get();
      if (row?.grant == null) throw new Error('missing route reference');
      db.delete(scopeGrants).where(eq(scopeGrants.id, row.grant)).run();
      const reconstructed = new SandboxControlV2(state, instance.env);
      installFakeProvider(reconstructed, provider.adapter);
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('failed');
      expect(
        await reconstructed.deliver({
          sessionId: SESSION,
          messages: [promptPayload('msg_missing_owner')],
        })
      ).toBe('not_ready');
    });
  });

  it('does not retire a healthy canonical sibling for an already-failed retired scope reference', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const row = db.select().from(routesTable).get();
      if (row === undefined) throw new Error('missing route fixture');
      db.insert(routesTable)
        .values({
          ...row,
          session_id: SESSION_NEXT,
          spec: JSON.stringify(routeSpec(SESSION_NEXT)),
          grant: 'retired_scope:legacy',
          state: 'failed',
          reason: 'agent_unavailable',
          credential_source: JSON.stringify(credentialsSource(SESSION_NEXT)),
        })
        .run();
      const reconstructed = new SandboxControlV2(state, instance.env);
      installFakeProvider(reconstructed, provider.adapter);
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('ready');
      expect((await reconstructed.getAllocationState()).kind).toBe('connected');
      expect(db.select().from(scopeGrants).all()).toHaveLength(1);
    });
  });

  it('does not publish a runtime handle whose Vercel policy update failed', async () => {
    const provider = createFakeProvider();
    const stub = await setupVercel(provider, createFakeCredentialBroker());
    await prepareWarmRoute(stub, provider, prepareInput(SESSION, vercelSource(SESSION)));
    const before = (await readRouteRow(stub, SESSION))?.grant;
    const fence = await stub.getRuntimeCredentialProxyFence({
      ownerId: 'user_123',
      sessionId: SESSION,
      kiloSessionId: kiloSessionIdFor(SESSION),
      directory: routeSpec(SESSION).directory,
      originProof: await fakeRuntimeProxyOrigin(SANDBOX_ID, 'vercel'),
    });
    if (fence === null) throw new Error('missing proxy fence');
    const peer = createRuntimeProxyMintingPeer(env, sessionId => ({
      userId: 'user_123',
      kiloSessionId: kiloSessionIdFor(sessionId),
    }));
    const handle = await peer(SESSION).issueRuntimeCredentialProxyGrant(fence);
    if (typeof handle !== 'string') throw new Error('missing handle');
    provider.failPolicy = true;
    const failed = await runInDurableObject(stub, async instance => {
      try {
        await instance.bindRuntimeCredentialProxyHandle({
          ownerId: 'user_123',
          sessionId: SESSION,
          kiloSessionId: kiloSessionIdFor(SESSION),
          directory: routeSpec(SESSION).directory,
          handle,
        });
        return false;
      } catch {
        return true;
      }
    });
    expect(failed).toBe(true);
    expect((await readRouteRow(stub, SESSION))?.grant === before).toBe(true);
  });

  it('does not publish sibling ingestion membership when its Vercel policy update failed', async () => {
    const provider = createFakeProvider();
    const stub = await setupVercel(provider, createFakeCredentialBroker());
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        {
          ...credentialsSource(sessionId, {
            repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
          }),
          scopeId: 'shared_legacy',
        },
        { ...routeSpec(sessionId), directory: '/workspace/shared_legacy' }
      );
    await prepareWarmRoute(stub, provider, input(SESSION));
    const before = (await readRouteRow(stub, SESSION))?.grant;
    provider.failPolicy = true;
    expect((await stub.prepare(input(SESSION_NEXT))).state).toBe('failed');
    expect((await readRouteRow(stub, SESSION))?.grant === before).toBe(true);
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    await runInDurableObject(stub, (_instance, state) => {
      const rows = drizzle(state.storage).select().from(scopeGrants).all();
      expect(rows).toHaveLength(1);
      expect(
        JSON.parse(rows[0]?.grant ?? '{}').members.map(
          (member: { sessionId: string }) => member.sessionId
        )
      ).toEqual([SESSION]);
    });
  });

  it('reconstructs one persisted scope owner without credential copies on its routes', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        { ...credentialsSource(sessionId), scopeId: 'shared_worktree' },
        { ...routeSpec(sessionId), directory: '/workspace/shared_worktree' }
      );
    await prepareWarmRoute(stub, provider, input(SESSION));
    await stub.prepare(input(SESSION_NEXT));
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(scopeGrants).all()).toHaveLength(1);
      expect(db.select({ grant: routesTable.grant }).from(routesTable).all()).toEqual([
        { grant: 'shared_worktree:runtime' },
        { grant: 'shared_worktree:runtime' },
      ]);
      const grant = readScopeGrant(db, 'shared_worktree:runtime');
      if (!grant?.scm?.alias) throw new Error('missing canonical grant');
      const reconstructed = new SandboxControlV2(state, instance.env);
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('ready');
      expect(
        await reconstructed.resolveCredential({
          credential: grant.scm.alias,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          url: 'https://github.com/acme/widgets.git/info/refs',
          method: 'POST',
        })
      ).not.toBeNull();
      expect(db.select().from(scopeGrants).all()).toHaveLength(1);
    });
  });

  it('keeps modern scope handles per session and removes only the released member', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        { ...vercelSource(sessionId), scopeId: 'shared_modern' },
        {
          ...routeSpec(sessionId),
          directory: '/workspace/shared_modern',
          runtimeIsolation: 'per-session',
        }
      );
    const { wrapper, prepareFrame } = await prepareWarmRoute(stub, provider, input(SESSION));
    await stub.prepare(input(SESSION_NEXT));
    const second = await wrapper.next();
    if (prepareFrame?.type !== 'session.prepare' || second?.type !== 'session.prepare')
      throw new Error('missing modern preparation');
    expect(Boolean(prepareFrame.credentials.proxy?.handle)).toBe(true);
    expect(Boolean(second.credentials.proxy?.handle)).toBe(true);
    expect(prepareFrame.credentials.proxy?.handle === second.credentials.proxy?.handle).toBe(false);
    const before = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}');
    expect(before.members).toHaveLength(2);
    expect(before.kilo.runtimeProxy.members).toHaveLength(2);
    await stub.release({ sessionId: SESSION });
    const originProof = await fakeRuntimeProxyOrigin(SANDBOX_ID, 'vercel');
    const fence = (sessionId: string) =>
      stub.getRuntimeCredentialProxyFence({
        ownerId: 'user_123',
        sessionId,
        kiloSessionId: kiloSessionIdFor(sessionId),
        directory: '/workspace/shared_modern',
        originProof,
      });
    expect(await fence(SESSION)).toBeNull();
    expect(await fence(SESSION_NEXT)).not.toBeNull();
    const after = JSON.parse((await readRouteRow(stub, SESSION_NEXT))?.grant ?? '{}');
    expect(
      after.kilo.runtimeProxy.members.map((member: { sessionId: string }) => member.sessionId)
    ).toEqual([SESSION_NEXT]);
    expect(
      JSON.stringify(provider.policyCalls.at(-1)).includes(
        prepareFrame.credentials.proxy?.handle ?? 'absent'
      )
    ).toBe(false);
    expect(
      JSON.stringify(provider.policyCalls.at(-1)).includes(
        second.credentials.proxy?.handle ?? 'absent'
      )
    ).toBe(true);
    expect((await stub.getAllocationState()).kind).toBe('connected');
  });

  it.each(['organization', 'repository', 'legacy backing authorization'])(
    'fails incompatible same-scope %s closed without changing the live owner',
    async kind => {
      const provider = createFakeProvider();
      const stub = await setup(provider, createFakeCredentialBroker(), {
        WORKER_URL: VERCEL_TARGET,
      });
      const input = (sessionId: string) =>
        prepareInput(
          sessionId,
          { ...credentialsSource(sessionId), scopeId: 'shared_worktree' },
          { ...routeSpec(sessionId), directory: '/workspace/shared_worktree' }
        );
      await prepareWarmRoute(stub, provider, input(SESSION));
      const before = (await readRouteRow(stub, SESSION))?.grant;
      const next = input(SESSION_NEXT);
      if (kind === 'organization') next.credentials.orgId = 'org_other';
      if (kind === 'repository')
        next.credentials.repository = { type: 'github', repo: 'acme/private' };
      if (kind === 'legacy backing authorization')
        next.credentials.kiloToken = 'different-user-authority';
      expect((await stub.prepare(next)).state).toBe('failed');
      expect((await readRouteRow(stub, SESSION))?.grant === before).toBe(true);
      expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    }
  );

  it('retires physical aliases and rebinds a preparing route without resetting its attempt', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const first = await prepareWarmRoute(stub, provider);
    if (first.prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare');
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(routesTable)
        .set({ state: 'preparing' })
        .where(eq(routesTable.session_id, SESSION))
        .run();
    });
    const before = await readRouteRow(stub, SESSION);
    first.wrapper.close();
    await expireAllocation(stub);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
    expect(
      await stub.resolveCredential({
        credential: first.prepareFrame.credentials.git?.token ?? 'missing-alias',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).toBeNull();
    const launch = provider.launchEnvs[1];
    if (!launch) throw new Error('missing replacement launch');
    const replacement = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    expect(
      (
        await replacement.hello({
          wrapperId: 'wr_replacement',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        })
      )?.type
    ).toBe('welcome');
    const prepared = await replacement.next();
    if (prepared?.type !== 'session.prepare') throw new Error('missing replacement prepare');
    expect(prepared.credentials.kilo.token === first.prepareFrame.credentials.kilo.token).toBe(
      false
    );
    const after = await readRouteRow(stub, SESSION);
    expect(after?.attempt_id).toBe(before?.attempt_id);
    expect(after?.attempt_deadline_at).toBe(before?.attempt_deadline_at);
    expect(
      await stub.resolveCredential({
        credential: prepared.credentials.git?.token ?? 'missing-alias',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).not.toBeNull();
  });

  it('keeps old preparation aliases when an expired attempt retries before the old wrapper finishes', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper, prepareFrame } = await prepareWarmRoute(stub, provider);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    await runInDurableObject(stub, async (instance, state) => {
      drizzle(state.storage)
        .update(routesTable)
        .set({ state: 'preparing', attempt_deadline_at: Date.now() - 1 })
        .where(eq(routesTable.session_id, SESSION))
        .run();
      await instance.alarm();
    });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view.state).toBe('failed')
    );
    expect(await wrapper.next()).toEqual({ type: 'session.release', sessionId: SESSION });
    await stub.prepare(prepareInput(SESSION));
    const next = await wrapper.next();
    if (next?.type !== 'session.prepare') throw new Error('missing retry prepare');
    expect(next.spec.attemptId).not.toBe(prepareFrame.spec.attemptId);
    expect(next.credentials.kilo.token === prepareFrame.credentials.kilo.token).toBe(true);
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view).toEqual({
        state: 'ready',
        attemptId: next.spec.attemptId,
      })
    );
    expect(
      await stub.resolveCredential({
        credential: prepareFrame.credentials.git?.token ?? 'missing-alias',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).not.toBeNull();
  });

  it('cold prepare on the default provider issues a grant and starts the sandbox', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });

    // The route and its grant exist before the sandbox is created, and the cold
    // prepare must not throw on the missing provider ref (B3 review 1).
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('preparing');
    expect(row?.grant).not.toBeNull();
    const grant = JSON.parse(row?.grant ?? '{}') as { outboundContainerId?: string };
    expect(grant.outboundContainerId).toBe(OUTBOUND_CONTAINER_ID);

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const state = await stub.getAllocationState();
    expect(state.kind).not.toBe('stopped');
  });

  it('denies a containment-off selection with a legacy user token', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const source = credentialsSource(SESSION, {
      kiloToken: NATIVE_KILO_TOKEN,
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    const view = await stub.prepare({
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });

    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(row)).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('rejects preparation when mandatory containment namespaces are missing', async () => {
    // Reproduces the deployed e2e Worker: containment is off and the containment
    // container classes are stripped from the config. A session-bound runtime
    // proxy is the only safe Kilo credential path here.
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker, {
      WORKER_URL: 'https://api.kilo.ai',
    });
    await runInDurableObject(stub, instance => {
      const mutableEnv = instance.env as Record<string, unknown>;
      delete mutableEnv.SANDBOX_CONTAINERS;
    });
    const source = credentialsSource(SESSION, {
      kiloToken: runtimeAuthorizedKiloToken(),
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    const input = {
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        containment: { kilocode: false, github: false },
      },
    };
    const view = await stub.prepare(input);
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect(provider.intents).toHaveLength(0);
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
  });

  it('stays contained when the selection carries containment on', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const source = credentialsSource(SESSION, {
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    await stub.prepare({
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: true, github: true },
      },
    });

    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      containmentEnabled?: boolean;
      kilo?: { alias?: string };
    };
    expect(grant.containmentEnabled).toBeUndefined();
    expect(grant.kilo?.alias).toBeDefined();
    await waitFor(() => expect(provider.intents).toHaveLength(1));
    expect(provider.intents[0]?.containment).toEqual({
      kilocode: true,
      github: true,
      worktreeScoped: true,
    });
  });

  it('denies the containment default with a legacy user token instead of issuing direct credentials', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const source = credentialsSource(SESSION, {
      kiloToken: NATIVE_KILO_TOKEN,
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    const view = await stub.prepare(prepareInput(SESSION, source));

    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    // Containment off must not resolve a containment proxy container, which the
    // e2e Worker does not bind, and must not fall back to a native user token.
    expect(row?.grant?.containmentEnabled).toBeUndefined();
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(row)).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('rejects legacy authorization even when containment is enabled', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const input = prepareInput(
      SESSION,
      credentialsSource(SESSION, { kiloToken: NATIVE_KILO_TOKEN })
    );
    expect(await stub.prepare(input)).toMatchObject({
      state: 'failed',
      reason: 'credential_upgrade_required',
    });
    expect(provider.intents).toHaveLength(0);
    expect(broker.githubIssued()).toBe(0);
  });

  it('rejects a persisted ready legacy grant and keeps reads and cleanup available', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper } = await prepareWarmRoute(stub, provider);
    await patchGrant(stub, SESSION, grant => {
      const kilo = grant.kilo as Record<string, unknown>;
      const { runtimeProxy: _runtimeProxy, ...oldKilo } = kilo;
      return { ...grant, kilo: { ...oldKilo, token: NATIVE_KILO_TOKEN } };
    });
    // Legacy grants use the legacy scope key, including contained grants.
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      db.update(scopeGrants)
        .set({ id: SESSION + ':legacy' })
        .where(eq(scopeGrants.id, SESSION + ':runtime'))
        .run();
      db.update(routesTable)
        .set({ grant: SESSION + ':legacy' })
        .where(eq(routesTable.session_id, SESSION))
        .run();
    });
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('old_ready')] })).toBe(
      'not_ready'
    );
    expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({
      state: 'failed',
      reason: 'credential_upgrade_required',
    });
    expect(await wrapper.next(50)).toBeNull();
    await stub.abort({ sessionId: SESSION });
    await stub.release({ sessionId: SESSION });
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('unknown');
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(scopeGrants).all()).toEqual([]);
    });
  });

  it('reads, lists, and cleans up a persisted legacy containment-off grant', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    const legacy = legacyGrant({
      sessionId: LEGACY_SESSION,
      kiloSessionId: LEGACY_KILO_SESSION,
      scopeId: LEGACY_SCOPE,
      directory: '/workspace/legacy',
      targets: LOCAL_KILO_TARGETS,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();

      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).toMatchObject({
        containmentEnabled: false,
        scopeId: LEGACY_SCOPE,
      });
      expect(listScopeGrants(db).map(grant => grant.scopeId)).toEqual(
        expect.arrayContaining([LEGACY_SCOPE])
      );

      await deleteRoute(db, state.storage.kv, LEGACY_SESSION);

      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).toBeNull();
      expect(listScopeGrants(db).map(grant => grant.scopeId)).not.toContain(LEGACY_SCOPE);
    });
  });

  it('fails a persisted legacy containment-off grant with the upgrade stage', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    const spec = { ...routeSpec(SESSION), directory: '/workspace/legacy' };
    const legacy = legacyGrant({
      sessionId: SESSION,
      kiloSessionId: kiloSessionIdFor(SESSION),
      scopeId: LEGACY_SCOPE,
      directory: spec.directory,
      targets: LOCAL_KILO_TARGETS,
    });
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();
    });
    const source = {
      ...credentialsSource(SESSION, {
        kiloToken: NATIVE_KILO_TOKEN,
        repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
      }),
      scopeId: LEGACY_SCOPE,
    };
    const diagnostics: Record<string, unknown>[] = [];
    const spy = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') diagnostics.push(bounded);
      return logger;
    });
    const view = await stub.prepare({
      ...prepareInput(SESSION, source, spec),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    spy.mockRestore();

    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ stage: 'credential_upgrade_required' })
    );
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('excludes a persisted legacy grant from the Vercel policy for unrelated routes', async () => {
    const provider = createFakeProvider();
    const stub = await setupVercel(provider, createFakeCredentialBroker());
    await prepareWarmRoute(stub, provider, prepareInput(SESSION, vercelSource(SESSION)));
    const policyCalls = provider.policyCalls.length;
    const legacy = legacyGrant({
      sessionId: LEGACY_SESSION,
      kiloSessionId: LEGACY_KILO_SESSION,
      scopeId: LEGACY_SCOPE,
      directory: '/workspace/legacy',
      targets: {
        backendBaseUrl: VERCEL_TARGET,
        providerBaseUrl: VERCEL_TARGET,
        sessionIngestBaseUrl: VERCEL_TARGET,
      },
      provider: 'vercel',
    });
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();
    });

    expect((await stub.prepare(prepareInput(SESSION_NEXT, vercelSource(SESSION_NEXT)))).state).toBe(
      'preparing'
    );
    expect(provider.policyCalls.length).toBeGreaterThan(policyCalls);
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).not.toBeNull();
    });
  });

  it('derives the outbound container id from the logical sandbox key while stopped', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    // A pin whose allocation name differs from the sandbox id (cutover/explicit
    // ensure), then a stop leaves the DO stopped with that pin.
    await runInDurableObject(stub, instance =>
      instance.ensureAllocation({ allocationName: 'custom_alloc' })
    );
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    await expireAllocation(stub);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    // The native outbound id follows the logical key, not the pin's allocation
    // name: the containers provider must address the same sandbox identity.
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(SANDBOX_ID));
  });

  it('sends issued aliases in session.prepare and never the credential source', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION),
      createdOnPlatform: 'code-review',
    });
    input.spec.env = { GH_TOKEN: 'profile-token', GITHUB_TOKEN: 'profile-github-token' };
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);

    expect(prepareFrame?.type).toBe('session.prepare');
    const serialized = JSON.stringify(prepareFrame);
    expect(serialized).not.toContain(NATIVE_KILO_TOKEN);
    expect(serialized).not.toContain(NATIVE_GIT_TOKEN);
    expect(serialized).not.toContain('user_123');
    expect(serialized).not.toContain('repository');
    expect(serialized).not.toContain('"userId"');

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.createdOnPlatform).toBe('code-review');
    expect(prepareFrame.credentials?.kilo.token).toMatch(/^kcp1\./);
    expect(prepareFrame.credentials?.git?.token).toMatch(/^kcp1\./);
    expect(prepareFrame.credentials?.git?.platform).toBe('github');
    expect(prepareFrame.spec.kilo?.token).toBe(prepareFrame.credentials?.kilo.token);
    expect(prepareFrame.spec.env?.KILOCODE_TOKEN).toMatch(/^kcp1\./);
    expect(prepareFrame.spec.env?.GH_TOKEN).toMatch(/^kcp1\./);
    expect(prepareFrame.spec.env?.GH_TOKEN).toBe(prepareFrame.credentials?.git?.token);
    expect(prepareFrame.credentials?.sessionId).toBe(SESSION);

    const row = await readRouteRow(stub, SESSION);
    expect(row?.credential_source).toContain(kiloSessionIdFor(SESSION));
    const grant = JSON.parse(row?.grant ?? '{}') as {
      kilo: { alias: string; token: string };
    };
    expect(grant.kilo.token).toBe(runtimeAuthorizedKiloToken());
    expect(grant.kilo.alias).toBe(prepareFrame.credentials?.kilo.token);
    expect(broker.githubIssued()).toBe(1);
  });

  it.each([
    { appType: 'standard', runtimeContract: 'legacy' },
    { appType: 'lite', runtimeContract: 'legacy' },
    { appType: 'standard', runtimeContract: 'worktree' },
    { appType: 'lite', runtimeContract: 'worktree' },
  ] as const)(
    'derives the $appType publisher for $runtimeContract allocations from the issued app and preserves review permissions through projection and refresh',
    async ({ appType, runtimeContract }) => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker(appType);
      const stub = await setup(provider, broker);
      await runInDurableObject(stub, instance => {
        setEnv(instance, {
          GITHUB_APP_SLUG: 'review',
          GITHUB_APP_BOT_USER_ID: '123',
          GITHUB_LITE_APP_SLUG: 'review-lite',
          GITHUB_LITE_APP_BOT_USER_ID: '456',
        });
      });
      const input = prepareInput(SESSION, {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 42 },
        }),
        createdOnPlatform: 'code-review',
      });
      input.spec.permission = { question: 'deny', edit: 'deny', bash: { 'git push': 'deny' } };
      input.spec.runtimeIsolation = 'per-session';
      const { prepareFrame, wrapper } = await prepareWarmRoute(
        stub,
        provider,
        input,
        runtimeContract
      );
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      const expectedTarget = {
        repo: 'acme/widgets',
        pullRequestNumber: 42,
        appType,
        botUserId: appType === 'standard' ? '123' : '456',
      };
      expect(prepareFrame.spec.githubReviewTarget).toEqual(expectedTarget);
      expect(prepareFrame.spec.permission).toEqual({
        ...input.spec.permission,
        schedule_wakeup: 'deny',
        cancel_wakeup: 'deny',
      });
      expect(prepareFrame.spec.runtimeIsolation).toBe(
        runtimeContract === 'legacy' ? 'per-session' : undefined
      );
      await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
      expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
        'sent'
      );
      expect(broker.githubIssued()).toBe(2);
      expect((await wrapper.next())?.type).toBe('session.credentials');
      expect((await wrapper.next())?.type).toBe('session.prompt');
      const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(refreshed.githubReviewTarget).toEqual(expectedTarget);
      expect(refreshed.permission).toEqual(input.spec.permission);
    }
  );

  it('projects and preserves the trusted GitLab publication target for a code review', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      reviewPublication: true,
    });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    const expectedTarget = {
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    };
    expect(prepareFrame.spec.reviewPublicationTarget).toEqual(expectedTarget);
    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(refreshed.reviewPublicationTarget).toEqual(expectedTarget);
  });

  it('carries the trusted Bitbucket review target in the released environment', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const reviewTarget = {
      pullRequestId: 7,
      expectedHeadSha: 'a'.repeat(40),
    };
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { ...SCM_REPOSITORIES.bitbucket, reviewTarget },
        }),
        createdOnPlatform: 'code-review',
      },
      routeSpec(SESSION)
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree');
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(JSON.parse(prepareFrame.spec.env?.KILO_BITBUCKET_REVIEW_TARGET ?? 'null')).toEqual(
      reviewTarget
    );
    // The wrapper reads the released environment, so no frame-only target field is added.
    expect(prepareFrame.spec).not.toHaveProperty('reviewPublicationTarget');
  });

  it('omits the publication target from a pre-deploy wrapper but keeps it stored', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).not.toHaveProperty('reviewPublicationTarget');
    // The stored route always retains the trusted target; only the wire projection
    // is capability-gated, so an absent capability never fails the route.
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.reviewPublicationTarget).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    });
  });

  it('sends the expected review head commit to a capable wrapper and keeps it stored', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
        }),
        createdOnPlatform: 'code-review',
      },
      { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      reviewExpectedHead: true,
    });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.expectedHeadSha).toBe(expectedHeadSha);
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.expectedHeadSha).toBe(expectedHeadSha);
  });

  it('omits the expected review head commit from a pre-deploy wrapper but keeps it stored', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
        }),
        createdOnPlatform: 'code-review',
      },
      { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).not.toHaveProperty('expectedHeadSha');
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.expectedHeadSha).toBe(expectedHeadSha);
  });

  it.each([
    ['capable', true],
    ['pre-deploy', false],
  ] as const)(
    'projects the expected review head commit on session.attach only for a %s wrapper',
    async (_label, capable) => {
      const provider = createFakeProvider();
      const { stub } = await setupSyntheticVercel(provider);
      const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
      const input = prepareInput(
        SESSION,
        {
          ...credentialsSource(SESSION, {
            repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
          }),
          createdOnPlatform: 'code-review',
        },
        { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
      );
      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        workspaceConfiguration: true,
        ...(capable ? { reviewExpectedHead: true } : {}),
      });
      if (prepareFrame?.type !== 'session.attach') throw new Error('missing attach frame');
      if (capable) {
        expect(prepareFrame.spec.expectedHeadSha).toBe(expectedHeadSha);
      } else {
        expect(prepareFrame.spec).not.toHaveProperty('expectedHeadSha');
      }
      const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(stored.expectedHeadSha).toBe(expectedHeadSha);
    }
  );

  it('sends the publication target on an attach to a capable wrapper', async () => {
    const provider = createFakeProvider();
    const { stub } = await setupSyntheticVercel(provider);
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      workspaceConfiguration: true,
      reviewPublication: true,
    });
    if (prepareFrame?.type !== 'session.attach') throw new Error('missing attach frame');
    expect(prepareFrame.spec.reviewPublicationTarget).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    });
  });

  it('re-issues below one hour with fresh tokens and sends session.credentials before prompts', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);

    const first = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    const firstAlias = first.kilo.alias;

    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    const result = await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });
    expect(result).toBe('sent');

    const credentialsFrame = await wrapper.next();
    expect(credentialsFrame?.type).toBe('session.credentials');
    const promptFrame = await wrapper.next();
    expect(promptFrame?.type).toBe('session.prompt');

    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
      expiresAt: number;
    };
    expect(refreshed.kilo.alias === firstAlias).toBe(true);
    expect(broker.githubIssued()).toBe(2);
    expect(refreshed.expiresAt - Date.now()).toBeGreaterThan(TIMERS.credentialGrantReissueBelowMs);
    if (credentialsFrame?.type !== 'session.credentials') throw new Error('missing frame');
    expect(credentialsFrame.kilo.token).toBe(refreshed.kilo.alias);
    expect(credentialsFrame.sessionId).toBe(SESSION);
  });

  it('renews a due grant from the alarm without a message and keeps the sandbox-visible values', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);
    const before = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string; runtimeProxy?: unknown };
    };
    const issuedBefore = broker.githubIssued();
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    // A long execution sends no message, so only the alarm can renew the lease.
    await runInDurableObject(stub, instance => instance.alarm());

    const frame = await wrapper.next();
    if (frame?.type !== 'session.credentials') throw new Error('expected session.credentials');
    const renewed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string; runtimeProxy?: unknown };
      expiresAt: number;
    };
    expect(renewed.kilo.alias === before.kilo.alias).toBe(true);
    expect(
      JSON.stringify(renewed.kilo.runtimeProxy) === JSON.stringify(before.kilo.runtimeProxy)
    ).toBe(true);
    expect(frame.kilo.token === renewed.kilo.alias).toBe(true);
    expect(renewed.expiresAt - Date.now()).toBeGreaterThan(TIMERS.credentialGrantReissueBelowMs);
    expect(broker.githubIssued()).toBe(issuedBefore + 1);
    expect(await wrapper.next(50)).toBeNull();
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({ view: { state: 'ready' } });

    // The renewed grant is outside the window, so the next alarm does nothing.
    await runInDurableObject(stub, instance => instance.alarm());
    expect(broker.githubIssued()).toBe(issuedBefore + 1);
  });

  it('retries a failed alarm renewal after a pause and fails the route when the grant expires', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    const framesBefore = wrapper.receivedFrames();
    let attempts = 0;
    const update = provider.adapter.applyContainedCredentials!.bind(provider.adapter);
    provider.adapter.applyContainedCredentials = async (ref, grants) => {
      attempts += 1;
      return update(ref, grants);
    };
    provider.failPolicy = true;

    // The grant is still valid: no frame, and the route stays ready.
    await runInDurableObject(stub, instance => instance.alarm());
    expect(attempts).toBe(1);
    expect(wrapper.receivedFrames()).toBe(framesBefore);
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({ view: { state: 'ready' } });

    // Before the retry time, a second alarm does not attempt again.
    await runInDurableObject(stub, instance => instance.alarm());
    expect(attempts).toBe(1);

    // At expiry, the pending retry does not delay the attempt, and the route fails.
    await setGrantExpiry(stub, SESSION, Date.now() - 1);
    await runInDurableObject(stub, instance => instance.alarm());
    expect(attempts).toBe(2);
    expect(await stub.status({ sessionId: SESSION })).toEqual({
      sessionId: SESSION,
      view: { state: 'failed', attemptId: expect.any(String), reason: 'workspace_setup_failed' },
      workspacePreparing: false,
      workspaceStopEpoch: 0,
      workspaceStopAt: 0,
    });
    expect(await wrapper.next(50)).toBeNull();
    expect(wrapper.receivedFrames()).toBe(framesBefore);
  });

  it('attempts a failed shared-scope renewal once for all members', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        { ...vercelSource(sessionId), scopeId: 'shared_modern' },
        {
          ...routeSpec(sessionId),
          directory: '/workspace/shared_modern',
          runtimeIsolation: 'per-session',
        }
      );
    const { wrapper } = await prepareWarmRoute(stub, provider, input(SESSION));
    await stub.prepare(input(SESSION_NEXT));
    if ((await wrapper.next())?.type !== 'session.prepare') throw new Error('missing prepare');
    wrapper.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () => {
      expect((await stub.status({ sessionId: SESSION_NEXT })).view.state).toBe('ready');
    });
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    let attempts = 0;
    const update = provider.adapter.applyContainedCredentials!.bind(provider.adapter);
    provider.adapter.applyContainedCredentials = async (ref, grants) => {
      attempts += 1;
      return update(ref, grants);
    };
    provider.failPolicy = true;

    // Both members share one grant, so one failed attempt sets one retry.
    await runInDurableObject(stub, instance => instance.alarm());
    expect(attempts).toBe(1);
    await runInDurableObject(stub, instance => instance.alarm());
    expect(attempts).toBe(1);

    // At expiry, one more attempt fails both members.
    await setGrantExpiry(stub, SESSION, Date.now() - 1);
    await runInDurableObject(stub, instance => instance.alarm());
    expect(attempts).toBe(2);
    for (const sessionId of [SESSION, SESSION_NEXT]) {
      expect(await stub.status({ sessionId })).toMatchObject({
        view: { state: 'failed', reason: 'workspace_setup_failed' },
      });
    }
  });

  it('replaces scoped MCP credentials on normal warm credential renewal without persisting them', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const mcpGrant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'renewed-parent-mcp-scope',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = async () => mcpGrant;
    });
    const { wrapper } = await prepareWarmRoute(stub, provider);
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    const frame = await wrapper.next();
    expect(frame).toMatchObject({ type: 'session.credentials', cloudAgentMcp: mcpGrant });
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(mcpGrant.token);
  });

  it('checks for an MCP credential before prompts of a non-interactive workspace', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const issueMcpGrant = vi.fn(async () => undefined);
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = issueMcpGrant;
    });
    const { wrapper } = await prepareWarmRoute(stub, provider);
    const atPrepare = issueMcpGrant.mock.calls.length;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(issueMcpGrant).toHaveBeenCalledTimes(atPrepare + 1);
  });

  it('offers a renewed workspace MCP credential before a prompt without re-issuing the route grant', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiring = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'expiring-workspace-mcp-grant',
      expiresAt: nowSeconds + 60,
    };
    const renewed = {
      ...expiring,
      token: 'renewed-workspace-mcp-grant',
      expiresAt: nowSeconds + 24 * 3600,
    };
    let current: typeof expiring | undefined = expiring;
    const issueMcpGrant = vi.fn(async () => current);
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = issueMcpGrant;
    });
    const { wrapper, prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, { ...credentialsSource(SESSION), createdOnPlatform: 'cloud-agent-web' })
    );
    if (prepareFrame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(prepareFrame.credentials?.cloudAgentMcp).toEqual(expiring);
    const issuedBefore = broker.githubIssued();

    // The workspace authority is unavailable: the prompt is delivered without a credentials frame.
    current = undefined;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');

    // The owner renewed the workspace: the next prompt carries the new credential first.
    current = renewed;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] })).toBe(
      'sent'
    );
    expect(await wrapper.next()).toMatchObject({
      type: 'session.credentials',
      sessionId: SESSION,
      cloudAgentMcp: renewed,
    });
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(broker.githubIssued()).toBe(issuedBefore);

    // A current credential is not offered again.
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m3')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(issueMcpGrant).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(renewed.token);
  });

  it.each(['rejection', 'timeout'] as const)(
    'renews expired ordinary credentials despite optional MCP issuance %s and retries on later renewal',
    async failure => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker();
      const stub = await setup(provider, broker);
      const { wrapper } = await prepareWarmRoute(stub, provider);
      const mcpGrant = {
        url: 'https://mcp.kiloapps.io/mcp',
        token: 'recovered-optional-renewal-mcp-grant',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };
      let failIssuance = true;
      const issueMcpGrant = vi.fn(async () => {
        if (!failIssuance) return mcpGrant;
        if (failure === 'rejection') throw new Error(`MCP failure containing ${mcpGrant.token}`);
        return new Promise<typeof mcpGrant>(() => {});
      });
      const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await runInDurableObject(stub, instance => {
          instance.cloudAgentMcpGrantFor = issueMcpGrant;
          setTimers(instance, { grantIssueMs: 100 });
        });
        await setGrantExpiry(stub, SESSION, Date.now() - 1);
        expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
          'sent'
        );
        const frame = await wrapper.next();
        if (frame?.type !== 'session.credentials') throw new Error('expected session.credentials');
        expect(frame.cloudAgentMcp).toBeUndefined();
        expect((await wrapper.next())?.type).toBe('session.prompt');
        const renewed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}');
        expect(frame.kilo.token).toBe(renewed.kilo.alias);
        expect(renewed.expiresAt - Date.now()).toBeGreaterThan(
          TIMERS.credentialGrantReissueBelowMs
        );
        expect(broker.githubIssued()).toBe(2);
        expect(await stub.status({ sessionId: SESSION })).toMatchObject({
          view: { state: 'ready' },
        });
        expect(issueMcpGrant).toHaveBeenCalledTimes(1);
        expect(fields).toHaveBeenCalledWith({
          sandboxId: SANDBOX_ID,
          sessionId: SESSION,
          workspaceSessionId: SESSION,
        });
        expect(warn).toHaveBeenCalledWith(
          'Optional Cloud Agent MCP grant unavailable; continuing without it'
        );
        expect(JSON.stringify([fields.mock.calls, warn.mock.calls])).not.toContain(mcpGrant.token);

        failIssuance = false;
        await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
        expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] })).toBe(
          'sent'
        );
        expect(await wrapper.next()).toMatchObject({
          type: 'session.credentials',
          cloudAgentMcp: mcpGrant,
        });
        expect((await wrapper.next())?.type).toBe('session.prompt');
        expect(issueMcpGrant).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(mcpGrant.token);
      } finally {
        fields.mockRestore();
        warn.mockRestore();
      }
    }
  );

  /** Starts a cold prepare and connects its wrapper. Returns the frame types the wrapper receives. */
  async function connectPreparingWrapper(
    stub: DurableObjectStub<SandboxControlV2>,
    provider: FakeProvider
  ): Promise<string[]> {
    expect(await stub.prepare(prepareInput(SESSION))).toMatchObject({ state: 'preparing' });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const credential = provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = provider.launchEnvs[0]?.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');
    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const frameTypes: string[] = [];
    wrapper.onFrame(frame => frameTypes.push(frame.type));
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    return frameTypes;
  }

  it('logs only the schema issue paths when a prepare frame fails to parse', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const mcpGrant = {
      url: 'https://mcp.example.com/mcp',
      token: 'unparseable-workspace-mcp-grant',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = async () => mcpGrant;
    });
    const logged: Record<string, unknown>[] = [];
    const fields = vi.spyOn(logger, 'withFields').mockImplementation(value => {
      logged.push(value as unknown as Record<string, unknown>);
      return logger;
    });
    try {
      const frameTypes = await connectPreparingWrapper(stub, provider);
      await waitFor(async () => {
        expect(await stub.status({ sessionId: SESSION })).toMatchObject({
          view: { state: 'failed', reason: 'workspace_setup_failed' },
        });
      });
      expect(frameTypes).not.toContain('session.prepare');
    } finally {
      fields.mockRestore();
    }
    expect(logged).toContainEqual({
      sandboxId: SANDBOX_ID,
      sessionId: SESSION,
      attemptId: expect.any(String),
      errorName: 'ZodError',
      issues: [{ path: 'cloudAgentMcp.url', code: 'invalid_union' }],
    });
    expect(JSON.stringify(logged)).not.toContain(mcpGrant.token);
    expect(JSON.stringify(logged)).not.toContain('mcp.example.com');
  });

  it('fails a prepare with invalid_configuration when the MCP URL override is not accepted', async () => {
    const provider = createFakeProvider();
    const override = 'https://mcp.example.com/mcp';
    const stub = await setup(provider);
    await runInDurableObject(stub, instance => {
      setEnv(instance, { CLOUD_AGENT_MCP_URL_OVERRIDE: override });
    });
    const issueMcpGrant = vi.fn(async () => undefined);
    const logged: Record<string, unknown>[] = [];
    const fields = vi.spyOn(logger, 'withFields').mockImplementation(value => {
      logged.push(value as unknown as Record<string, unknown>);
      return logger;
    });
    try {
      await runInDurableObject(stub, instance => {
        instance.cloudAgentMcpGrantFor = issueMcpGrant;
      });
      const frameTypes = await connectPreparingWrapper(stub, provider);
      await waitFor(async () => {
        expect(await stub.status({ sessionId: SESSION })).toMatchObject({
          view: { state: 'failed', reason: 'invalid_configuration' },
        });
      });
      expect(frameTypes).not.toContain('session.prepare');
    } finally {
      fields.mockRestore();
    }
    expect(issueMcpGrant).not.toHaveBeenCalled();
    expect(logged).toContainEqual(
      expect.objectContaining({ sessionId: SESSION, envKey: 'CLOUD_AGENT_MCP_URL_OVERRIDE' })
    );
    expect(logged).toContainEqual(
      expect.objectContaining({ stage: 'cloud_agent_mcp_url_invalid' })
    );
    expect(JSON.stringify(logged)).not.toContain('mcp.example.com');
  });

  it('keeps reviews usable when the selected app bot identity is not configured', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker('lite'), {
      GITHUB_LITE_APP_SLUG: '',
      GITHUB_LITE_APP_BOT_USER_ID: '',
    });
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 42 },
      }),
      createdOnPlatform: 'code-review',
    });
    input.spec.runtimeIsolation = 'per-session';
    input.spec.permission = { question: 'deny', edit: 'deny' };
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.githubReviewTarget).toBeUndefined();
    expect(prepareFrame.spec.permission).toEqual({
      ...input.spec.permission,
      schedule_wakeup: 'deny',
      cancel_wakeup: 'deny',
    });
  });

  it('resolves Git credentials and rejects unknown, expired, and mutated aliases', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}');
    const alias = grant.scm.alias;
    const resolve = (credential: string, outboundContainerId = OUTBOUND_CONTAINER_ID) =>
      stub.resolveCredential({
        credential,
        outboundContainerId,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      });
    expect((await resolve(alias))?.credential).toMatch(/^kgh2\./);
    expect(await resolve('kcp1.unknown.scope.github.xyz')).toBeNull();
    expect(await resolve(alias + 'mutated')).toBeNull();
    expect(await resolve(alias, 'other-container')).toBeNull();
    await setGrantExpiry(stub, SESSION, Date.now() - 1000);
    expect(await resolve(alias)).toBeNull();
  });

  it('never redeems Kilo aliases through the credential broker', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { prepareFrame } = await prepareWarmRoute(stub, provider);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('Missing prepare frame');
    expect(prepareFrame.credentials.proxy?.handle).toBeDefined();
    for (const url of [
      'https://api.kilo.ai/api/user',
      'https://api.kilo.ai/api/openrouter/chat/completions',
      'https://ingest.kilosessions.ai/api/session/' + kiloSessionIdFor(SESSION) + '/ingest',
    ]) {
      expect(
        await stub.resolveCredential({
          credential: prepareFrame.credentials.kilo.token,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          url,
          method: 'POST',
        })
      ).toBeNull();
    }
  });

  it('revokes the grant on release and rejects the stale alias afterwards', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);

    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      scm: { alias: string };
    };
    const alias = grant.scm.alias;
    const url = 'https://github.com/acme/widgets.git/info/refs';
    expect(
      await stub.resolveCredential({
        credential: alias,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url,
        method: 'GET',
      })
    ).not.toBeNull();

    await stub.release({ sessionId: SESSION });

    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({
      sessionId: SESSION,
      view: { state: 'unknown' },
    });
    expect(
      await stub.resolveCredential({
        credential: alias,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url,
        method: 'GET',
      })
    ).toBeNull();
    expect(await wrapper.next()).toEqual({ type: 'session.release', sessionId: SESSION });
  });

  it('rebuilds the Vercel policy when a workspace Stop retires the last route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );
    const policyBefore = provider.policyCalls.length;

    await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });

    expect(provider.policyCalls.length).toBeGreaterThan(policyBefore);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('unknown');
  });

  it('re-issues Vercel grants with the runtime-proxy members and applies policy before credentials', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );

    const member = {
      sessionId: SESSION,
      kiloSessionId: kiloSessionIdFor(SESSION),
      handle: 'handle_1',
    };
    await patchGrant(stub, SESSION, grant => ({
      ...grant,
      kilo: {
        ...(grant.kilo as Record<string, unknown>),
        runtimeProxy: {
          ...((grant.kilo as Record<string, unknown>).runtimeProxy as Record<string, unknown>),
          members: [member],
        },
      },
    }));
    const first = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    const firstAlias = first.kilo.alias;
    provider.policyCalls.length = 0;
    provider.policyFrameCounts.length = 0;
    // Count frames received so the policy timing is observable.
    provider.framesSeen = () => wrapper.receivedFrames();
    const framesBeforeDeliver = wrapper.receivedFrames();

    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    // Block the policy application: no credential frame may arrive until it is
    // applied (proves the order, not just that a frame eventually appeared).
    const gate = createDeferred();
    provider.policyGate = gate;
    const deliverPromise = stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });
    await waitFor(() => expect(provider.policyBlocked).toBe(true));
    expect(await wrapper.next(100)).toBeNull();
    gate.resolve();
    provider.policyGate = null;
    expect(await deliverPromise).toBe('sent');

    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: {
        alias: string;
        runtimeProxy?: { members: Array<{ handle: string }> };
      };
    };
    expect(refreshed.kilo.alias === firstAlias).toBe(true);
    expect(refreshed.kilo.runtimeProxy?.members).toEqual([member]);
    // The policy was rebuilt from the candidate grant (with the carried
    // runtime-proxy handle) before the `session.credentials` frame.
    expect(provider.policyCalls.length).toBe(1);
    expect(JSON.stringify(provider.policyCalls[0])).toContain('handle_1');

    const credentialsFrame = await wrapper.next();
    expect(credentialsFrame?.type).toBe('session.credentials');
    expect(
      credentialsFrame && 'kilo' in credentialsFrame ? credentialsFrame.kilo.token : null
    ).toBe(refreshed.kilo.alias);
    // R1: the runtime-proxy handle and facade targets travel in the
    // `session.credentials` payload too, not the route spec.
    expect(credentialsFrame && 'proxy' in credentialsFrame ? credentialsFrame.proxy : null).toEqual(
      {
        handle: 'handle_1',
        targets: expect.objectContaining({ backendBaseUrl: VERCEL_TARGET }),
      }
    );
    // credentials + the one prompt.
    expect(wrapper.receivedFrames()).toBe(framesBeforeDeliver + 2);
  });

  it('keeps a Vercel route ready and delivers on the old grant when re-issue policy fails', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    const framesBefore = wrapper.receivedFrames();
    const grantBefore = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };

    provider.failPolicy = true;
    const result = await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });

    // The still-due previous grant carries the prompts: no `session.credentials`
    // frame is sent, the prompt is delivered, and the route stays `ready` so the
    // next send retries the re-issue.
    expect(result).toBe('sent');
    expect(await wrapper.next()).toMatchObject({ type: 'session.prompt', sessionId: SESSION });
    expect(wrapper.receivedFrames()).toBe(framesBefore + 1);
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({
      sessionId: SESSION,
      view: { state: 'ready', attemptId: expect.any(String) },
    });
    // The failed policy did not persist the unsent grant (N4).
    const grantAfterFailure = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    expect(grantAfterFailure.kilo.alias).toBe(grantBefore.kilo.alias);

    // Recovery: a later send retries the re-issue and sends the fresh frame
    // before the prompt.
    provider.failPolicy = false;
    const retry = await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] });
    expect(retry).toBe('sent');
    const credentialsFrame = await wrapper.next();
    expect(credentialsFrame?.type).toBe('session.credentials');
    const grantAfterRetry = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    expect(grantAfterRetry.kilo.alias === grantBefore.kilo.alias).toBe(true);
    if (credentialsFrame?.type !== 'session.credentials') throw new Error('missing frame');
    expect(credentialsFrame.kilo.token).toBe(grantAfterRetry.kilo.alias);
  });

  it('fails the route as workspace_setup_failed when re-issue policy fails and the old grant expired', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );
    // The re-issue window is only entered while the previous grant is still due;
    // push it past expiry so the failure has no usable grant to fall back on.
    await setGrantExpiry(stub, SESSION, Date.now() - 1);
    const framesBefore = wrapper.receivedFrames();
    const grantBefore = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    provider.policyCalls.length = 0;

    provider.failPolicy = true;
    const result = await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });

    // No usable grant and no frame: the route leaves `ready` so the Session DO
    // fails its queued messages with the real reason instead of waiting for the
    // queued backstop.
    expect(result).toBe('not_ready');
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({
      sessionId: SESSION,
      view: {
        state: 'failed',
        attemptId: expect.any(String),
        reason: 'workspace_setup_failed',
      },
    });
    expect((await stub.getAllocationState()).kind).toBe('connected');
    expect(provider.policyCalls.length).toBe(0);
    expect(await wrapper.next(50)).toBeNull();
    expect(wrapper.receivedFrames()).toBe(framesBefore);
    // The previous (already-applied) grant is kept; the failed policy did not
    // persist the unsent grant (N4).
    const grantAfterFailure = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    expect(grantAfterFailure.kilo.alias).toBe(grantBefore.kilo.alias);
  });

  it('stops the sandbox as a platform failure when a Vercel release cannot apply the policy', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );

    provider.failPolicy = true;
    const reasons = await captureStopReasons(() => stub.release({ sessionId: SESSION }));

    // The alias could not be removed, so the sandbox must stop (fail closed as
    // `sandbox_lost`, a platform failure).
    const state = await stub.getAllocationState();
    expect(state.kind === 'stopping' || state.kind === 'stopped').toBe(true);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(reasons).toEqual(['sandbox_lost']);
  });

  it('stops a restricted Vercel sandbox as network_policy_failed when a release cannot apply the policy', async () => {
    const provider = createFakeProvider();
    const stub = await setupRestrictedVercel(provider, createFakeCredentialBroker());
    await stub.prepare(prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION)));
    await waitFor(async () => expect((await stub.getAllocationState()).providerRef).not.toBeNull());

    provider.failPolicy = true;
    const reasons = await captureStopReasons(() => stub.release({ sessionId: SESSION }));

    const state = await stub.getAllocationState();
    expect(state.kind === 'stopping' || state.kind === 'stopped').toBe(true);
    expect(reasons).toEqual(['network_policy_failed']);
  });

  it('stops a restricted Vercel sandbox as network_policy_failed when a workspace Stop cannot apply the policy', async () => {
    const provider = createFakeProvider();
    const stub = await setupRestrictedVercel(provider, createFakeCredentialBroker());
    await stub.prepare(prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION)));
    await waitFor(async () => expect((await stub.getAllocationState()).providerRef).not.toBeNull());

    provider.failPolicy = true;
    const reasons = await captureStopReasons(() =>
      stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() })
    );

    const state = await stub.getAllocationState();
    expect(state.kind === 'stopping' || state.kind === 'stopped').toBe(true);
    expect(reasons).toEqual(['network_policy_failed']);
  });

  it('fails the route as network_policy_failed when a restricted policy cannot be built at create', async () => {
    const provider = createFakeProvider();
    provider.adapter.create = async () => {
      throw new SandboxNetworkPolicyError();
    };
    const stub = await setupRestrictedVercel(provider, createFakeCredentialBroker());

    await stub.prepare(prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION)));

    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({
        state: 'failed',
        reason: 'network_policy_failed',
      })
    );
    expect(provider.launchEnvs).toHaveLength(0);
    expect((await stub.getAllocationState()).providerRef).toBeNull();
  });

  it('releases a session without a route and keeps the shared policy', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );
    const policyCalls = provider.policyCalls.length;
    const framesBefore = wrapper.receivedFrames();

    // The session holds no alias, so its release keeps the shared policy and
    // the live route connected.
    provider.failPolicy = true;
    await stub.release({ sessionId: SESSION_NEXT });

    expect(provider.policyCalls.length).toBe(policyCalls);
    expect((await stub.getAllocationState()).kind).toBe('connected');
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    expect(await readRouteRow(stub, SESSION_NEXT)).toBeNull();
    expect(wrapper.receivedFrames()).toBe(framesBefore);
    expect(await wrapper.next(50)).toBeNull();
    wrapper.close();
  });

  it('stops a live Vercel sandbox when the provider adapter lacks the policy hook', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );

    // A live Vercel adapter without `applyContainedCredentials` cannot remove the
    // released alias, so the reachable interface fails closed exactly like a
    // throwing hook instead of reporting a false success.
    provider.adapter.applyContainedCredentials = undefined;
    await stub.release({ sessionId: SESSION });

    const state = await stub.getAllocationState();
    expect(state.kind === 'stopping' || state.kind === 'stopped').toBe(true);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
  });

  it('rejects prepare without a credential source and never emits raw material', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    expect(controlPlanePrepareInputSchema.safeParse({ spec: routeSpec(SESSION) }).success).toBe(
      false
    );
    // N3: the input spec must not carry `git.token` or `kilo`. The shared schema
    // documents the contract, but the live `stub.prepare` path is authoritative:
    // this is what catches a DO that stops applying the shared schema.
    const specWithGitToken = {
      ...routeSpec(SESSION),
      git: { url: 'https://github.com/acme/widgets.git', token: NATIVE_GIT_TOKEN },
    };
    expect(
      controlPlanePrepareInputSchema.safeParse({
        spec: specWithGitToken,
        credentials: credentialsSource(SESSION),
      }).success
    ).toBe(false);
    const specWithKilo = {
      ...routeSpec(SESSION),
      kilo: {
        scopeId: SESSION,
        token: NATIVE_KILO_TOKEN,
        targets: {
          backendBaseUrl: 'https://api.kilo.ai',
          providerBaseUrl: 'https://api.kilo.ai',
          sessionIngestBaseUrl: 'https://ingest.kilosessions.ai',
        },
      },
    };
    expect(
      controlPlanePrepareInputSchema.safeParse({
        spec: specWithKilo,
        credentials: credentialsSource(SESSION),
      }).success
    ).toBe(false);

    // Call inside the DO so the expected rejection does not surface as an
    // unhandled RPC rejection in the Workers test runtime.
    const rejects = (spec: unknown, credentials?: unknown) =>
      runInDurableObject(stub, async instance => {
        try {
          await instance.prepare({
            spec,
            ...(credentials === undefined ? {} : { credentials }),
          } as unknown as ControlPlanePrepareInput);
          return false;
        } catch {
          return true;
        }
      });
    expect(await rejects(specWithGitToken, credentialsSource(SESSION))).toBe(true);
    expect(await rejects(specWithKilo, credentialsSource(SESSION))).toBe(true);
    // Missing credentials is rejected by the same live path.
    expect(await rejects(routeSpec(SESSION))).toBe(true);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('rejects a different owner and fails a cross-scope directory collision', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);

    const rejected = await runInDurableObject(stub, async instance => {
      try {
        await instance.prepare(
          prepareInput(SESSION_NEXT, credentialsSource(SESSION_NEXT, { userId: 'user_other' }))
        );
        return false;
      } catch {
        return true;
      }
    });
    expect(rejected).toBe(true);
    expect(await readRouteRow(stub, SESSION_NEXT)).toBeNull();

    // Same working directory under a different credential scope must fail.
    const colliding = { ...routeSpec(SESSION_NEXT), directory: `/workspace/${SESSION}` };
    const view = await stub.prepare(
      prepareInput(SESSION_NEXT, credentialsSource(SESSION_NEXT), colliding)
    );
    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    const row = await readRouteRow(stub, SESSION_NEXT);
    expect(row?.state).toBe('failed');
  });

  it('fails only the route whose issuance fails and still prepares a later route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const original = broker.issueGitHubSessionCapability.bind(broker);
    // Fail issuance for the first route only; issuance is not retried.
    let failing = true;
    broker.issueGitHubSessionCapability = () => {
      if (failing) return Promise.reject(new Error('git-token-service unavailable'));
      return original();
    };
    const stub = await setup(provider, broker);

    const failed = await stub.prepare(prepareInput(SESSION));
    expect(failed).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    const failedRow = await readRouteRow(stub, SESSION);
    expect(failedRow?.state).toBe('failed');
    expect(failedRow?.grant).toBeNull();

    // The next route still gets an attempt and a grant.
    failing = false;
    const next = await stub.prepare(prepareInput(SESSION_NEXT));
    expect(next).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const nextRow = await readRouteRow(stub, SESSION_NEXT);
    expect(nextRow?.state).toBe('preparing');
    expect(nextRow?.grant).not.toBeNull();
  });

  it('retries a transient policy failure inside the attempt instead of failing the route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    // Warm the sandbox so the next attempt's policy is applied against a running
    // provider; a cold prepare has no provider ref to update.
    await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );

    // The provider credential policy refresh fails once, then succeeds.
    provider.failPolicy = true;
    const update = provider.adapter.applyContainedCredentials!.bind(provider.adapter);
    provider.adapter.applyContainedCredentials = async (ref, grants) => {
      if (provider.failPolicy) {
        provider.failPolicy = false;
        throw new Error('network policy update failed');
      }
      return update(ref, grants);
    };

    const { prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION_NEXT, vercelSource(SESSION_NEXT), routeSpec(SESSION_NEXT))
    );
    expect(prepareFrame?.type).toBe('session.prepare');
  });

  it('bounds the credential-policy retry to one retry (two attempts)', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setupVercel(provider, broker);
    await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, vercelSource(SESSION), routeSpec(SESSION))
    );

    // A persistent policy failure is retried once, then fails the route. Each
    // attempt is one policy update, so two attempts means exactly two updates.
    let policyUpdates = 0;
    provider.adapter.applyContainedCredentials = async () => {
      policyUpdates += 1;
      throw new Error('network policy update failed');
    };

    const failed = await stub.prepare(
      prepareInput(SESSION_NEXT, vercelSource(SESSION_NEXT), routeSpec(SESSION_NEXT))
    );
    expect(failed).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(policyUpdates).toBe(2);
  });

  it('fails the route at once when grant issuance throws, without retrying', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    // A permanent/validation issuance error: retrying a hung issuer would hold
    // the serial queue, so issuance is attempted exactly once.
    let issueCalls = 0;
    broker.issueGitHubSessionCapability = () => {
      issueCalls += 1;
      return Promise.reject(new Error('git-token-service unavailable'));
    };
    const stub = await setup(provider, broker);

    const failed = await stub.prepare(prepareInput(SESSION));
    expect(failed).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(issueCalls).toBe(1);
  });

  it('bounds a hung grant issuance and releases the queue when it times out', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const original = broker.issueGitHubSessionCapability.bind(broker);
    let hang = true;
    broker.issueGitHubSessionCapability = () => {
      if (hang) return new Promise<never>(() => {});
      return original();
    };
    const stub = await setup(provider, broker);
    // Production uses the 30 s provider-stop bound; shorten it for the test.
    await runInDurableObject(stub, instance => {
      setTimers(instance, { grantIssueMs: 200 });
    });

    const started = Date.now();
    const view = await stub.prepare(prepareInput(SESSION));
    const elapsed = Date.now() - started;
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(5_000);
    expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');

    // The serial queue is free: deliver, a later prepare, and alarm are prompt.
    hang = false;
    const queueStarted = Date.now();
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'not_ready'
    );
    expect((await stub.prepare(prepareInput(SESSION_NEXT))).state).toBe('preparing');
    await runInDurableObject(stub, instance => instance.alarm());
    expect(Date.now() - queueStarted).toBeLessThan(5_000);
  });

  it('does not persist raw issuer material on a failed route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    broker.issueGitHubSessionCapability = () =>
      Promise.reject(new Error('git-token-service unavailable'));
    const stub = await setup(provider, broker);

    await stub.prepare(prepareInput(SESSION));
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(JSON.stringify(row?.spec)).not.toContain(NATIVE_KILO_TOKEN);
    expect(JSON.stringify(row?.spec)).not.toContain(NATIVE_GIT_TOKEN);
    expect(row?.credential_source).toBeNull();
  });

  it('continues the restart loop when refresh fails for one expiring route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper, credential, allocationId } = await prepareWarmRoute(stub, provider);

    // A sibling route is already preparing on the same sandbox.
    await stub.prepare(prepareInput(SESSION_NEXT));
    const siblingPrepare = await wrapper.next();
    expect(siblingPrepare?.type).toBe('session.prepare');
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    // Fail the next issuance (the ready route's restart re-mint).
    broker.issueGitHubSessionCapability = () =>
      Promise.reject(new Error('git-token-service unavailable'));
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const wrapper2 = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await wrapper2.hello({ wrapperId: 'wr_2', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });

    // The failing route is marked failed; the loop still serves the sibling.
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('failed'));
    const next = await wrapper2.next();
    expect(next?.type).toBe('session.prepare');
    if (next?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(next.spec.sessionId).toBe(SESSION_NEXT);
  });
});

const SUPER_SECRET_TOKEN = 'SUPER_SECRET_TOKEN';
const USER_SECRET = 'user_secret_991';
const SECRET_REPO_URL = 'https://secret.example/acme/widgets.git';
const REPO_SECRET = 'repo_secret_442';
const CONTENT_SECRET = 'content_secret_773';
const GITHUB_INTEGRATION_ID = '11111111-1111-4111-8111-111111111111';

type GrantBrokerCalls = { github: number; gitlab: number; authorize: number };

/**
 * The broker seam: the object bound to `GIT_TOKEN_SERVICE` carries only service
 * methods, so a method failure is never confused with a binding failure. Call
 * counters live on the sibling test object.
 */
type GrantBrokerService = {
  issueGitHubSessionCapability: () => Promise<unknown>;
  issueGitLabSessionCapability: () => Promise<unknown>;
  authorizeCloudAgentGitHubRepo: () => Promise<unknown>;
  /** Present only in the cold-grant GitHub resolution cases below. */
  getCloudAgentAuthForRepo?: (params: Record<string, unknown>) => Promise<unknown>;
};

function createGrantBroker(): { calls: GrantBrokerCalls; service: GrantBrokerService } {
  const calls: GrantBrokerCalls = { github: 0, gitlab: 0, authorize: 0 };
  const service: GrantBrokerService = {
    async issueGitHubSessionCapability() {
      calls.github += 1;
      return {
        success: true,
        capability: `kgh2.${calls.github}`,
        installationId: 1,
        accountLogin: 'acme',
        appType: 'standard',
        source: 'managed',
      };
    },
    async issueGitLabSessionCapability() {
      calls.gitlab += 1;
      return { success: false, reason: 'no_token' };
    },
    async authorizeCloudAgentGitHubRepo() {
      calls.authorize += 1;
      return { success: true };
    },
  };
  return { calls, service };
}

async function installGrantBroker(
  stub: DurableObjectStub<SandboxControlV2>,
  service: GrantBrokerService,
  mutate?: (env: Record<string, unknown>) => void
): Promise<void> {
  await runInDurableObject(stub, instance => {
    const mutableEnv = instance.env as Record<string, unknown>;
    mutableEnv.GIT_TOKEN_SERVICE = service;
    mutate?.(mutableEnv);
  });
}

function captureRouteFailed(): {
  events: Record<string, unknown>[];
  restore: () => void;
  forAttempt: (attemptId: string) => Record<string, unknown>[];
} {
  const events: Record<string, unknown>[] = [];
  const spy = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
    const bounded = fields as unknown as Record<string, unknown>;
    if (bounded.diagnosticEvent === 'route_failed') events.push(bounded);
    return logger;
  });
  return {
    events,
    restore: () => spy.mockRestore(),
    forAttempt: (attemptId: string) => events.filter(event => event.attemptId === attemptId),
  };
}

function failedAttemptId(view: ControlPlaneRouteView): string {
  if (view.state !== 'failed') throw new Error(`expected a failed route, got ${view.state}`);
  return view.attemptId;
}

describe('SandboxControlV2 cold grant rejection diagnostics', () => {
  it('rechecks provenance at the final log picker and does not attach it to another decision', () => {
    for (const provenance of [
      'synthetic-private-value',
      { token: 'synthetic-secret' },
      null,
      404,
    ]) {
      expect(
        pickGrantDiagnosticFields({
          grantPhase: 'broker_issuance',
          grantFailureReason: 'no_installation_found',
          grantRejectionProvenance: provenance,
        } as GrantDiagnosticSnapshot)
      ).not.toHaveProperty('grantRejectionProvenance');
    }
    expect(
      pickGrantDiagnosticFields({
        grantPhase: 'broker_authorization',
        grantFailureReason: 'no_installation_found',
        grantRejectionProvenance: 'managed_lookup_miss',
      })
    ).not.toHaveProperty('grantRejectionProvenance');
  });

  it.each([
    ['managed_lookup_miss', 'github_repository_access_denied'],
    ['ambiguous_eligible_installations', 'workspace_setup_failed'],
    ['installation_token_http404', 'github_repository_access_denied'],
    [undefined, 'github_repository_access_denied'],
    ['secret-repository-name', 'github_repository_access_denied'],
    [{ token: 'secret-token' }, 'github_repository_access_denied'],
    [404, 'github_repository_access_denied'],
  ] as const)(
    'retains only closed final broker provenance: %j',
    async (rejectionProvenance, expectedReason) => {
      const broker = createGrantBroker();
      broker.service.issueGitHubSessionCapability = async () => {
        broker.calls.github += 1;
        return { success: false, reason: 'no_installation_found', rejectionProvenance } as never;
      };
      const stub = await setup(createFakeProvider());
      await installGrantBroker(stub, broker.service);
      const capture = captureRouteFailed();
      const view = await stub.prepare(prepareInput(SESSION));
      const events = capture.forAttempt(failedAttemptId(view));
      capture.restore();
      expect(view).toEqual({
        state: 'failed',
        attemptId: expect.any(String),
        reason: expectedReason,
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        grantPhase: 'broker_issuance',
        grantFailureReason: 'no_installation_found',
      });
      if (typeof rejectionProvenance === 'string' && !rejectionProvenance.startsWith('secret')) {
        expect(events[0]?.grantRejectionProvenance).toBe(rejectionProvenance);
      } else {
        expect(events[0]).not.toHaveProperty('grantRejectionProvenance');
      }
      expect(broker.calls).toEqual({ github: 1, gitlab: 0, authorize: 0 });
      const serialized = JSON.stringify(events[0]);
      expect(serialized.length).toBeLessThanOrEqual(2048);
      expect(serialized).not.toContain('secret-');
      const row = await readRouteRow(stub, SESSION);
      expect(row?.state).toBe('failed');
      expect(row?.attempt_deadline_at).toBe(0);
    }
  );

  it('fails the route when the native containers namespace is unbound', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    // The native containers namespace is missing, not redirected to a
    // stand-in that throws. The original idFromName call still raises.
    await installGrantBroker(stub, broker.service, env => {
      delete env.SANDBOX_CONTAINERS;
    });

    const capture = captureRouteFailed();
    const view = await stub.prepare(prepareInput(SESSION));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      diagnosticEvent: 'route_failed',
      stage: 'credential_grant_failed',
      reason: 'workspace_setup_failed',
      provider: 'cloudflare-containers',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(row?.attempt_deadline_at).toBe(0);
  });

  it('labels a missing runtime proxy target as configuration with the token class', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    // The local test config binds WORKER_URL; this case needs it absent so the
    // runtime proxy has no target.
    await installGrantBroker(stub, broker.service, env => {
      env.WORKER_URL = undefined;
    });

    const capture = captureRouteFailed();
    const view = await stub.prepare(
      prepareInput(SESSION, credentialsSource(SESSION, { kiloToken: runtimeAuthorizedKiloToken() }))
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'configuration',
      grantFailureReason: 'runtime_proxy_targets_unavailable',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
  });

  it('labels an invalid Kilo token as validation and omits the token class', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    const view = await stub.prepare(
      prepareInput(
        SESSION,
        credentialsSource(SESSION, { userId: USER_SECRET, kiloToken: `kka1.${SUPER_SECRET_TOKEN}` })
      )
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'validation',
      grantFailureReason: 'invalid_token',
    });
    // The helper rejects before its repository and decode steps, so neither the
    // repository kind nor the token class is set on this attempt. The Sandbox DO
    // has already decoded the token for its own decision; the helper has not.
    expect(events[0]).not.toHaveProperty('repositoryKind');
    expect(events[0]).not.toHaveProperty('tokenClass');
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
    expect(JSON.stringify(events)).not.toContain(SUPER_SECRET_TOKEN);
    expect(JSON.stringify(events)).not.toContain(USER_SECRET);
  });

  it('labels declared GitHub issuance with the broker reason and bounds the payload', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    broker.service.issueGitHubSessionCapability = async () => {
      broker.calls.github += 1;
      return { success: false, reason: 'repository_not_installed' };
    };
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    // Markers in every input class that must never reach the payload: token,
    // user id, repository identity (which becomes the clone URL) and content
    // (the session directory).
    const source = credentialsSource(SESSION, {
      userId: USER_SECRET,
      kiloToken: runtimeAuthorizedKiloToken(SUPER_SECRET_TOKEN),
      repository: { type: 'github', repo: `acme/widgets_${REPO_SECRET}` },
    });
    const view = await stub.prepare(
      prepareInput(SESSION, source, {
        ...routeSpec(SESSION),
        directory: `/workspace/${CONTENT_SECRET}`,
      })
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      diagnosticEvent: 'route_failed',
      stage: 'credential_grant_failed',
      reason: 'github_repository_access_denied',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'repository_not_installed',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    expect(broker.calls).toEqual({ github: 1, gitlab: 0, authorize: 0 });
    const serialized = JSON.stringify(events[0]);
    expect(serialized.length).toBeLessThanOrEqual(2048);
    for (const marker of [SUPER_SECRET_TOKEN, USER_SECRET, REPO_SECRET, CONTENT_SECRET]) {
      expect(serialized).not.toContain(marker);
    }
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(row?.attempt_deadline_at).toBe(0);
  });

  it('fails a route with the bounded installation-token denial and lets the session retry', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    broker.service.issueGitHubSessionCapability = async () => {
      broker.calls.github += 1;
      return { success: false, reason: 'github_installation_token_rejected' };
    };
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    const view = await stub.prepare(prepareInput(SESSION));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'github_installation_token_rejected',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      diagnosticEvent: 'route_failed',
      stage: 'credential_grant_failed',
      reason: 'github_installation_token_rejected',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_installation_token_rejected',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    expect(broker.calls).toEqual({ github: 1, gitlab: 0, authorize: 0 });

    // The failed attempt issued no credential: the route never held a grant.
    const failedRow = await readRouteRow(stub, SESSION);
    expect(failedRow?.state).toBe('failed');
    expect(failedRow?.grant).toBeNull();

    // The denial is not permanent: a later prepare for the same session is a
    // new attempt, and the provider's next answer issues the capability.
    broker.service.issueGitHubSessionCapability = async () => {
      broker.calls.github += 1;
      return {
        success: true,
        capability: `kgh2.${broker.calls.github}`,
        installationId: 1,
        accountLogin: 'acme',
        appType: 'standard',
        source: 'managed',
      };
    };
    const retry = await stub.prepare(prepareInput(SESSION));
    expect(retry).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    if (retry.state !== 'preparing') throw new Error('expected a preparing retry');
    expect(retry.attemptId).not.toBe(view.attemptId);
    expect(broker.calls.github).toBe(2);
    const retryRow = await readRouteRow(stub, SESSION);
    expect(retryRow?.state).toBe('preparing');
    expect(retryRow?.grant).not.toBeNull();
  });

  it('labels declared GitHub authorization before any capability issue', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    broker.service.authorizeCloudAgentGitHubRepo = async () => {
      broker.calls.authorize += 1;
      return { success: false, reason: 'integration_mismatch' };
    };
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    const view = await stub.prepare(
      prepareInput(
        SESSION,
        credentialsSource(SESSION, {
          repository: {
            type: 'github',
            repo: 'acme/widgets',
            githubIntegrationId: GITHUB_INTEGRATION_ID,
          },
        })
      )
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'broker_authorization',
      grantFailureReason: 'integration_mismatch',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 1 });
  });

  it('labels a missing whole service binding as configuration', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    // The whole binding is gone, not just one method: a present binding whose
    // method is absent would be `rpc_error`, not `service_not_configured`.
    await installGrantBroker(stub, broker.service, env => {
      delete env.GIT_TOKEN_SERVICE;
    });

    const capture = captureRouteFailed();
    const view = await stub.prepare(prepareInput(SESSION));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'configuration',
      grantFailureReason: 'service_not_configured',
      stage: 'credential_grant_failed',
      reason: 'workspace_setup_failed',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(row?.attempt_deadline_at).toBe(0);
  });

  it('allowlists GitLab reasons and collapses a raw string to unknown', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);
    const source = (sessionId: string) =>
      credentialsSource(sessionId, { repository: { type: 'gitlab', url: SECRET_REPO_URL } });

    broker.service.issueGitLabSessionCapability = async () => {
      broker.calls.gitlab += 1;
      return { success: false, reason: 'no_token' };
    };
    const capture = captureRouteFailed();
    const first = await stub.prepare(prepareInput(SESSION, source(SESSION)));
    const firstEvents = capture.forAttempt(failedAttemptId(first));

    broker.service.issueGitLabSessionCapability = async () => {
      broker.calls.gitlab += 1;
      return { success: false, reason: 'https://secret.example/leak' };
    };
    const second = await stub.prepare(prepareInput(SESSION_NEXT, source(SESSION_NEXT)));
    const secondEvents = capture.forAttempt(failedAttemptId(second));
    capture.restore();

    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]).toMatchObject({
      grantPhase: 'broker_issuance',
      grantFailureReason: 'no_token',
    });
    expect(secondEvents).toHaveLength(1);
    expect(secondEvents[0]).toMatchObject({
      grantPhase: 'broker_issuance',
      grantFailureReason: 'unknown',
    });
    expect(JSON.stringify(secondEvents)).not.toContain('https://secret.example');
  });

  it('labels a cross-scope directory collision as compatibility', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);

    const capture = captureRouteFailed();
    const collidingSpec: ControlPlaneRouteSpec = {
      ...routeSpec(SESSION_NEXT),
      directory: `/workspace/${SESSION}`,
    };
    const view = await stub.prepare(
      prepareInput(SESSION_NEXT, credentialsSource(SESSION_NEXT), collidingSpec)
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'compatibility',
      grantFailureReason: 'scope_mismatch',
      stage: 'credential_grant_failed',
    });
  });

  it('seals a timed-out attempt against a late rejection and lets a sibling proceed', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);
    // Production uses the provider-stop bound; shorten it for the test.
    await runInDurableObject(stub, instance => {
      setTimers(instance, { grantIssueMs: 200 });
    });

    let hanging = true;
    let rejectGitHub: (error: Error) => void = () => {};
    const issueGitHub = broker.service.issueGitHubSessionCapability;
    broker.service.issueGitHubSessionCapability = () => {
      if (hanging) {
        broker.calls.github += 1;
        return new Promise<never>((_resolve, reject) => {
          rejectGitHub = reject;
        });
      }
      return issueGitHub();
    };

    const capture = captureRouteFailed();
    const started = Date.now();
    const view = await stub.prepare(prepareInput(SESSION));
    const elapsed = Date.now() - started;
    const attemptId = failedAttemptId(view);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(5_000);
    const timeoutEvents = capture.forAttempt(attemptId);
    expect(timeoutEvents).toHaveLength(1);
    expect(timeoutEvents[0]).toMatchObject({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      stage: 'credential_grant_failed',
      reason: 'workspace_setup_failed',
      provider: 'cloudflare-containers',
      containment: 'enabled',
    });
    const eventBeforeLateSettlement = structuredClone(timeoutEvents[0]);
    const rowBeforeLateSettlement = await readRouteRow(stub, SESSION);
    expect(rowBeforeLateSettlement?.state).toBe('failed');
    expect(rowBeforeLateSettlement?.attempt_deadline_at).toBe(0);

    // The serial queue is free, so the sibling still prepares.
    hanging = false;
    expect((await stub.prepare(prepareInput(SESSION_NEXT))).state).toBe('preparing');

    // The late rejection lands on the sealed attempt and cannot rewrite it.
    rejectGitHub(new Error(SUPER_SECRET_TOKEN));
    await new Promise(resolve => setTimeout(resolve, 50));
    capture.restore();

    expect(capture.forAttempt(attemptId)).toHaveLength(1);
    expect(capture.events.filter(event => event.attemptId === attemptId)).toHaveLength(1);
    expect(capture.forAttempt(attemptId)[0]).toEqual(eventBeforeLateSettlement);
    const rowAfterLateSettlement = await readRouteRow(stub, SESSION);
    expect(rowAfterLateSettlement).toEqual(rowBeforeLateSettlement);
    expect(rowAfterLateSettlement?.state).toBe('failed');
    expect(rowAfterLateSettlement?.attempt_deadline_at).toBe(0);
    expect((await stub.status({ sessionId: SESSION_NEXT })).view.state).toBe('preparing');
    expect(JSON.stringify(capture.events)).not.toContain(SUPER_SECRET_TOKEN);
  });

  it('passes the original thrown reference to the stage owner', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);

    const frozenError = Object.freeze(new Error('held frozen error'));
    const typedError = Object.freeze(new scopeHandleAdoption.ScopeMemberLimitError());
    const stageSpy = vi.spyOn(scopeHandleAdoption, 'admissionFailureStage');
    const capture = captureRouteFailed();

    const run = async (thrown: unknown): Promise<void> => {
      await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const ctx = {
          db,
          now: () => 1_000,
          routePreparationMs: 1_000,
          sendPrepare: () => {},
          notify: async () => {},
          issueGrant: async (): Promise<never> => {
            throw thrown;
          },
          applyPolicy: async () => true,
          publishGrant: () => {},
          announceRestart: () => {},
        } as unknown as RouteContext;
        await startAttempt(ctx, routeSpec(SESSION), credentialsSource(SESSION), null);
      });
    };

    await run(frozenError);
    await run(SUPER_SECRET_TOKEN);
    await run(typedError);
    capture.restore();

    const calls = stageSpy.mock.calls;
    stageSpy.mockRestore();
    // The stage owner still receives the exact reference the issuer threw.
    expect(calls[0]?.[0]).toBe(frozenError);
    expect(calls[1]?.[0]).toBe(SUPER_SECRET_TOKEN);
    expect(calls[2]?.[0]).toBe(typedError);

    expect(Object.isFrozen(frozenError)).toBe(true);
    expect(frozenError.message).toBe('held frozen error');
    expect(typedError).toBeInstanceOf(scopeHandleAdoption.ScopeMemberLimitError);

    expect(capture.events).toHaveLength(3);
    expect(capture.events.map(event => event.stage)).toEqual([
      'credential_grant_failed',
      'credential_grant_failed',
      'scope_member_limit',
    ]);
    expect(capture.events.every(event => event.reason === 'workspace_setup_failed')).toBe(true);
    // The catch never reads the thrown value, so the unset context stays unknown.
    expect(
      capture.events.every(
        event => event.grantPhase === 'unknown' && event.grantFailureReason === 'unknown'
      )
    ).toBe(true);
  });

  it('bounds the real route_failed diagnostic payload from its producer', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    // An arbitrary broker reason the allowlist cannot name; it must collapse to
    // `unknown` and never reach the emitted event.
    const sentinelReason = 'sentinel_reason_not_in_any_allowlist';
    // A synthetic marker the broker returns alongside its decision. Production
    // reads only `success`/`reason`, so the raw response must not be echoed.
    const brokerSecretMarker = 'broker_payload_secret_marker_8675309';
    let brokerCalls = 0;
    broker.service.issueGitHubSessionCapability = async () => {
      brokerCalls += 1;
      return { success: false, reason: sentinelReason, secret: brokerSecretMarker };
    };
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    await installGrantBroker(stub, broker.service);
    // A synthetic user secret genuinely carried through the credential source.
    const source = credentialsSource(SESSION, { userId: USER_SECRET });
    const containmentOff = {
      provider: 'cloudflare-containers' as const,
      containment: { kilocode: false, github: false },
    };
    // Past the 128-char production string cap and still all allowed-charset
    // characters, so only the length cap can bound it.
    const oversizedSessionId = `workspace_${'a'.repeat(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH + 64)}`;
    expect(oversizedSessionId.length).toBeGreaterThan(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);

    const capture = captureRouteFailed();
    let brokerEvent: Record<string, unknown> | undefined;
    let oversizedEvent: Record<string, unknown> | undefined;
    try {
      // (1) Normal identity: the real Sandbox DO reaches the SCM broker through
      // the grant owner and the broker rejects.
      const brokerView = await stub.prepare({
        ...prepareInput(SESSION, source),
        sandboxSelection: containmentOff,
      });
      expect(brokerView).toEqual({
        state: 'failed',
        attemptId: expect.any(String),
        reason: 'workspace_setup_failed',
      });
      const brokerEvents = capture.forAttempt(failedAttemptId(brokerView));
      expect(brokerEvents).toHaveLength(1);
      brokerEvent = brokerEvents[0];

      // (2) Oversized session id: the real member validation rejects before any
      // broker call, and the producer redacts the too-long value.
      const oversizedView = await stub.prepare({
        ...prepareInput(SESSION, source, {
          ...routeSpec(SESSION),
          sessionId: oversizedSessionId,
        }),
        sandboxSelection: containmentOff,
      });
      expect(oversizedView).toEqual({
        state: 'failed',
        attemptId: expect.any(String),
        reason: 'workspace_setup_failed',
      });
      const oversizedEvents = capture.forAttempt(failedAttemptId(oversizedView));
      expect(oversizedEvents).toHaveLength(1);
      oversizedEvent = oversizedEvents[0];
    } finally {
      capture.restore();
    }
    if (brokerEvent === undefined || oversizedEvent === undefined) {
      throw new Error('missing captured route_failed events');
    }

    // (1) The closed twelve-key owner payload: four failRoute keys, the six
    // pickable grant fields, and the two fixed logger keys. Nothing else.
    expect(Object.keys(brokerEvent).sort()).toEqual(
      [
        'sessionId',
        'attemptId',
        'reason',
        'stage',
        'grantPhase',
        'grantFailureReason',
        'provider',
        'containment',
        'repositoryKind',
        'tokenClass',
        'logTag',
        'diagnosticEvent',
      ].sort()
    );
    expect(brokerEvent).toMatchObject({
      diagnosticEvent: 'route_failed',
      logTag: 'sandbox_control',
      reason: 'workspace_setup_failed',
      stage: 'credential_grant_failed',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'unknown',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    // The route failure is unchanged: failed state with no armed deadline.
    const brokerRow = await readRouteRow(stub, SESSION);
    expect(brokerRow?.state).toBe('failed');
    expect(brokerRow?.attempt_deadline_at).toBe(0);

    // (2) Ten keys: the earlier member rejection has no repository/token facts,
    // and the oversized session id is redacted by the cap, never truncated.
    expect(Object.keys(oversizedEvent).sort()).toEqual(
      [
        'sessionId',
        'attemptId',
        'reason',
        'stage',
        'grantPhase',
        'grantFailureReason',
        'provider',
        'containment',
        'logTag',
        'diagnosticEvent',
      ].sort()
    );
    expect(oversizedEvent).toMatchObject({
      diagnosticEvent: 'route_failed',
      logTag: 'sandbox_control',
      reason: 'workspace_setup_failed',
      stage: 'credential_grant_failed',
      grantPhase: 'validation',
      grantFailureReason: 'invalid_member',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      sessionId: 'redacted',
    });
    expect(JSON.stringify(oversizedEvent)).not.toContain(oversizedSessionId);
    const oversizedRow = await readRouteRow(stub, oversizedSessionId);
    expect(oversizedRow?.state).toBe('failed');
    expect(oversizedRow?.attempt_deadline_at).toBe(0);
    // Only the first prepare reached the broker; validation stops the second.
    expect(brokerCalls).toBe(1);

    // No supplied marker reaches either payload: the collapsed broker reason, the
    // raw broker response's secret property, and the synthetic user secret
    // carried through the credential source.
    for (const marker of [sentinelReason, brokerSecretMarker, USER_SECRET]) {
      expect(JSON.stringify(brokerEvent)).not.toContain(marker);
      expect(JSON.stringify(oversizedEvent)).not.toContain(marker);
    }

    // Per-field cap and charset over the actual captured values: every emitted
    // string is bounded by the production cap and inside the allowed charset.
    for (const event of [brokerEvent, oversizedEvent]) {
      for (const [key, value] of Object.entries(event)) {
        expect(typeof value).toBe('string');
        expect(String(value).length, key).toBeLessThanOrEqual(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
        expect(CONTROL_DIAGNOSTIC_STRING_CHARSET.test(String(value)), key).toBe(true);
      }
    }

    // A conservative byte ceiling derived from the actual captured keys and the
    // producer's rules: every variable string value is capped at
    // CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH, and only `logTag`/`diagnosticEvent`
    // carry the two fixed producer values. It bounds this route_failed payload,
    // not the surrounding logger envelope (inherited tags/ids are unbounded).
    const fixedValueLengths: Record<string, number> = {
      logTag: 'sandbox_control'.length,
      diagnosticEvent: 'route_failed'.length,
    };
    const ceilingFor = (event: Record<string, unknown>): number => {
      const keys = Object.keys(event);
      const fieldBytes = keys.reduce(
        (total, key) =>
          total + key.length + (fixedValueLengths[key] ?? CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH) + 5,
        0
      );
      return fieldBytes + (keys.length - 1) + 2;
    };
    const actualBytes = (event: Record<string, unknown>): number =>
      new TextEncoder().encode(JSON.stringify(event)).length;

    // Locally derived fixed-literal ceiling per captured key set: each value is
    // capped at CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH except the two fixed producer
    // values, so the twelve-key owner payload bounds at 1501 bytes and the
    // ten-key validation payload at 1209.
    expect(ceilingFor(brokerEvent)).toBe(1501);
    expect(ceilingFor(oversizedEvent)).toBe(1209);
    // Measured UTF-8 bytes of the captured payloads. `attemptId` is a fixed-length
    // UUID and every other value is pinned above, so these are deterministic.
    expect(actualBytes(brokerEvent)).toBe(422);
    expect(actualBytes(oversizedEvent)).toBe(326);
    expect(actualBytes(brokerEvent)).toBeLessThan(ceilingFor(brokerEvent));
    expect(actualBytes(brokerEvent)).toBeLessThanOrEqual(2048);
    expect(actualBytes(oversizedEvent)).toBeLessThan(ceilingFor(oversizedEvent));
    expect(actualBytes(oversizedEvent)).toBeLessThanOrEqual(2048);
  });

  it('seals facts and the decision once the timeout flag is set', () => {
    // Late writes, from a brokered promise that lost the race, must not change
    // the snapshot, and each snapshot is detached from the live context.
    const sealed = createGrantDiagnostic();
    sealed.fact({ provider: 'cloudflare', containment: 'enabled' });
    sealed.markTimeout();
    sealed.fact({ provider: 'vercel', repositoryKind: 'gitlab', tokenClass: 'legacy' });
    sealed.record({ grantPhase: 'validation', grantFailureReason: 'invalid_token' });
    const snapshot = sealed.snapshot();
    expect(snapshot).toEqual({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      provider: 'cloudflare',
      containment: 'enabled',
    });
    snapshot.repositoryKind = 'bitbucket';
    expect(sealed.snapshot()).toEqual({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      provider: 'cloudflare',
      containment: 'enabled',
    });

    // A recorded decision before the flag still yields the timeout phase.
    const decided = createGrantDiagnostic();
    decided.fact({ tokenClass: 'legacy' });
    decided.record({ grantPhase: 'broker_issuance', grantFailureReason: 'invalid_targets' });
    decided.markTimeout();
    decided.record({ grantPhase: 'validation', grantFailureReason: 'invalid_token' });
    expect(decided.snapshot()).toEqual({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      tokenClass: 'legacy',
    });
  });

  it('rejects an explicit native GitHub token without calling the broker', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const authCalls: Record<string, unknown>[] = [];
    broker.service.getCloudAgentAuthForRepo = async params => {
      authCalls.push(params);
      return { success: false, reason: 'unexpected' };
    };
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    await installGrantBroker(stub, broker.service);
    const explicitToken = 'ghp_explicit_native_token_value';
    const source = credentialsSource(SESSION, {
      repository: { type: 'github', repo: 'acme/widgets', token: explicitToken },
    });

    const view = await stub.prepare({
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
    expect(authCalls).toHaveLength(0);
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
  });
});

describe('SandboxControlV2 placed sandbox keys', () => {
  const PLACED_ID = `sbx-${'d'.repeat(48)}`;

  function setupPlaced(provider: FakeProvider) {
    return setup(provider, createFakeCredentialBroker(), {}, PLACED_ID);
  }

  function readPin(stub: DurableObjectStub<SandboxControlV2>) {
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db
        .select({ pin: allocationTable.provider_pin })
        .from(allocationTable)
        .where(eq(allocationTable.id, 'current'));
      return JSON.parse(rows[0]?.pin ?? 'null') as { sandboxKind?: unknown } | null;
    });
  }

  it('pins the kind and names the outbound container from the logical key', async () => {
    const provider = createFakeProvider();
    const stub = await setupPlaced(provider);

    await stub.prepare({
      ...prepareInput(SESSION),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        sandboxKind: 'isolated',
        containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      },
    });

    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    // A placed key names the container directly; it never falls through to a
    // sandbox-id prefix pool.
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(PLACED_ID));
    expect((await readPin(stub))?.sandboxKind).toBe('isolated');
  });

  it('keeps the pinned kind when a later prepare names another', async () => {
    const provider = createFakeProvider();
    const stub = await setupPlaced(provider);
    await stub.prepare({
      ...prepareInput(SESSION),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        sandboxKind: 'isolated',
        containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));

    await stub.prepare({
      ...prepareInput(SESSION_NEXT),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        sandboxKind: 'code-review',
        containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      },
    });

    const grant = JSON.parse((await readRouteRow(stub, SESSION_NEXT))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(PLACED_ID));
    expect((await readPin(stub))?.sandboxKind).toBe('isolated');
  });

  it('rejects a placed key selection without its kind', async () => {
    const provider = createFakeProvider();
    const stub = await setupPlaced(provider);

    // In-DO call: the rejection is asserted without crossing the RPC boundary.
    await runInDurableObject(stub, instance =>
      expect(
        instance.prepare({
          ...prepareInput(SESSION),
          sandboxSelection: {
            provider: 'cloudflare-containers',
            containment: WORKTREE_CREDENTIAL_CONTAINMENT,
          },
        })
      ).rejects.toThrow('Sandbox selection kind does not match the sandbox key')
    );
    expect(provider.intents).toHaveLength(0);
  });

  it('rejects a kind for a legacy prefixed key', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);

    await runInDurableObject(stub, instance =>
      expect(
        instance.prepare({
          ...prepareInput(SESSION),
          sandboxSelection: {
            provider: 'cloudflare-containers',
            sandboxKind: 'isolated',
            containment: WORKTREE_CREDENTIAL_CONTAINMENT,
          },
        })
      ).rejects.toThrow('Sandbox selection kind does not match the sandbox key')
    );
  });
});

describe('SandboxControlV2 environment repository credentials', () => {
  const ENVIRONMENT_ID = '33333333-3333-4333-8333-333333333333';
  const WIDGETS = 'acme/widgets';
  const GADGETS = 'acme/gadgets';
  const LIBRARY = 'Other/Lib';

  function environmentOf(repositories: string[]) {
    return {
      environmentId: ENVIRONMENT_ID,
      owner: { type: 'user' as const, id: 'user_123' },
      configurationRevision: 1,
      repositories: repositories.map(repoFullName => ({
        identity: { platform: 'github' as const, repoFullName },
        repoFullName,
        leaf: repoFullName.slice(repoFullName.indexOf('/') + 1),
        branch: 'kilo/session',
      })),
    };
  }

  /** The prepare input of a V2 session that launches on `acme/widgets`. */
  function environmentInput(repositories: string[]): ControlPlanePrepareInput {
    return {
      ...prepareInput(SESSION),
      environment: environmentOf(repositories),
    } as ControlPlanePrepareInput;
  }

  async function readGrant(stub: DurableObjectStub<SandboxControlV2>) {
    return JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      scm: { alias: string; capability: { credential: string; outboundContainerId: string } };
      additionalRepositories?: Array<{
        repository: { type: string; repo: string };
        scm: { alias: string; capability: { credential: string; outboundContainerId: string } };
      }>;
    };
  }

  function redeem(
    stub: DurableObjectStub<SandboxControlV2>,
    alias: string,
    url: string,
    outboundContainerId = OUTBOUND_CONTAINER_ID
  ) {
    return stub.resolveCredential({ credential: alias, outboundContainerId, url, method: 'GET' });
  }

  it('names every member in the grant and holds one alias for the host', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      environmentInput([WIDGETS, GADGETS, LIBRARY])
    );

    const grant = await readGrant(stub);
    expect(grant.additionalRepositories?.map(entry => entry.repository.repo)).toEqual([
      GADGETS,
      LIBRARY,
    ]);
    // One alias for the purpose, and a different capability for each member.
    for (const entry of grant.additionalRepositories ?? []) {
      expect(entry.scm.alias).toBe(grant.scm.alias);
    }
    const capabilities = [
      grant.scm.capability.credential,
      ...(grant.additionalRepositories ?? []).map(entry => entry.scm.capability.credential),
    ];
    expect(new Set(capabilities).size).toBe(3);
    expect([...capabilities].map(c => broker.githubCapabilityRepositories().get(c))).toEqual([
      WIDGETS,
      GADGETS,
      LIBRARY,
    ]);
    // The wrapper receives the alias for the launch host only: the other
    // members share that host, so no second record is needed.
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.credentials.git?.token).toBe(grant.scm.alias);
    expect(prepareFrame.credentials.gitCredentials).toBeUndefined();
    expect(JSON.stringify(prepareFrame)).not.toContain('kgh2.');
  });

  it('delivers the roots in the frame and grants at the route directory, which is the cwd', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const input = environmentInput([WIDGETS, GADGETS]);
    const roots = [WIDGETS, GADGETS].map(repoFullName => ({
      directory: `/workspace/${repoFullName.slice(repoFullName.indexOf('/') + 1)}`,
      repoFullName,
      git: { url: `https://github.com/${repoFullName}.git`, platform: 'github' as const },
      branch: 'kilo/session',
      branchMode: 'working' as const,
    }));
    const { prepareFrame } = await prepareWarmRoute(stub, provider, {
      ...input,
      spec: { ...input.spec, directory: '/workspace', roots },
    });

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.directory).toBe('/workspace');
    expect(prepareFrame.spec.roots).toEqual(roots);
    // A root names a repository and its branch; it holds no credential.
    expect(JSON.stringify(prepareFrame.spec.roots)).not.toMatch(/token|alias/i);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.grant ?? '{}')).toMatchObject({ directory: '/workspace' });
  });

  it('grants a one-repository V2 route at its repository directory, which is the cwd', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker());
    const input = environmentInput([WIDGETS]);
    const roots = [
      {
        directory: '/workspace/widgets',
        repoFullName: WIDGETS,
        git: { url: 'https://github.com/acme/widgets.git', platform: 'github' as const },
        branch: 'kilo/session',
        branchMode: 'working' as const,
      },
    ];
    const { prepareFrame } = await prepareWarmRoute(stub, provider, {
      ...input,
      spec: { ...input.spec, directory: '/workspace/widgets', roots },
    });

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.directory).toBe('/workspace/widgets');
    expect(prepareFrame.spec.roots).toEqual(roots);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.grant ?? '{}')).toMatchObject({ directory: '/workspace/widgets' });
  });

  it('sends a V1 route a frame with no roots, at its own directory', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker());
    const { prepareFrame } = await prepareWarmRoute(stub, provider, prepareInput(SESSION));

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect('roots' in prepareFrame.spec).toBe(false);
    expect(prepareFrame.spec.directory).toBe(`/workspace/${SESSION}`);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.grant ?? '{}')).toMatchObject({ directory: `/workspace/${SESSION}` });
  });

  it('delivers a stacked base in the prepare frame', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker());
    const baseSha = 'a'.repeat(40);
    const { prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branch: 'kilo/stacked',
        branchMode: 'working',
        baseBranch: 'feature/parent',
        baseSha,
      })
    );

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).toMatchObject({
      branch: 'kilo/stacked',
      branchMode: 'working',
      baseBranch: 'feature/parent',
      baseSha,
    });
  });

  it('redeems the capability of the member that the request URL names', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider, environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const { scm } = await readGrant(stub);
    const repositoryOf = async (url: string) => {
      const resolved = await redeem(stub, scm.alias, url);
      return resolved ? broker.githubCapabilityRepositories().get(resolved.credential) : null;
    };

    expect(await repositoryOf('https://github.com/acme/gadgets.git/info/refs')).toBe(GADGETS);
    expect(await repositoryOf('https://github.com/acme/gadgets/git-receive-pack')).toBe(GADGETS);
    // Case and the `.git` suffix do not matter.
    expect(await repositoryOf('https://github.com/OTHER/lib.git/info/refs')).toBe(LIBRARY);
    expect(await repositoryOf('https://api.github.com/repos/Acme/Gadgets/pulls')).toBe(GADGETS);
    // The launch repository, and every request that names no member, use the
    // launch capability.
    expect(await repositoryOf('https://github.com/acme/widgets.git/info/refs')).toBe(WIDGETS);
    expect(await repositoryOf('https://api.github.com/graphql')).toBe(WIDGETS);
    expect(await repositoryOf('https://github.com/acme/unknown.git/info/refs')).toBe(WIDGETS);
    // A name that only starts like a member is not that member.
    expect(await repositoryOf('https://github.com/acme/gadgets-extra.git/info/refs')).toBe(WIDGETS);
    // Selection changes nothing about who may redeem.
    expect(await redeem(stub, scm.alias + 'x', 'https://github.com/acme/gadgets.git/')).toBeNull();
    expect(
      await redeem(stub, scm.alias, 'https://github.com/acme/gadgets.git/', 'other-container')
    ).toBeNull();
    // No redeem issued a new capability: the cached ones served every request.
    expect(broker.githubIssued()).toBe(3);
  });

  it('renews only the member whose capability names another container', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider, environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const before = await readGrant(stub);
    await patchGrant(stub, SESSION, grant => {
      const entries = grant.additionalRepositories as Array<{
        scm: { capability: Record<string, unknown> };
      }>;
      const [first, ...rest] = entries;
      if (!first) throw new Error('missing additional member');
      return {
        ...grant,
        additionalRepositories: [
          {
            ...first,
            scm: {
              ...first.scm,
              capability: { ...first.scm.capability, outboundContainerId: 'old' },
            },
          },
          ...rest,
        ],
      };
    });

    const resolved = await redeem(stub, before.scm.alias, 'https://github.com/acme/gadgets.git/');
    expect(resolved?.credential).not.toBe(
      before.additionalRepositories?.[0]?.scm.capability.credential
    );
    expect(broker.githubCapabilityRepositories().get(resolved?.credential ?? '')).toBe(GADGETS);
    expect(broker.githubIssued()).toBe(4);

    const after = await readGrant(stub);
    expect(after.additionalRepositories?.[0]?.scm.capability).toMatchObject({
      credential: resolved?.credential,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
    });
    expect(after.scm.capability).toEqual(before.scm.capability);
    expect(after.additionalRepositories?.[1]).toEqual(before.additionalRepositories?.[1]);
  });

  it('re-issues every member under the same alias before the grant expires', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      environmentInput([WIDGETS, GADGETS, LIBRARY])
    );
    const before = await readGrant(stub);

    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.credentials');

    const after = await readGrant(stub);
    expect(after.scm.alias).toBe(before.scm.alias);
    expect(after.additionalRepositories?.map(entry => entry.scm.alias)).toEqual([
      before.scm.alias,
      before.scm.alias,
    ]);
    expect(broker.githubIssued()).toBe(6);
    expect(after.scm.capability.credential).not.toBe(before.scm.capability.credential);
    for (const [index, entry] of (after.additionalRepositories ?? []).entries()) {
      expect(entry.scm.capability.credential).not.toBe(
        before.additionalRepositories?.[index]?.scm.capability.credential
      );
    }
  });

  it('sends one alias for each purpose and one credential for each extra host', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    let gitlabIssued = 0;
    await runInDurableObject(stub, instance => {
      setEnv(instance, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          async issueGitLabSessionCapability() {
            gitlabIssued += 1;
            return {
              success: true,
              capability: `kgl2.${gitlabIssued}`,
              instanceOrigin: 'https://gitlab.com',
              instanceHost: 'gitlab.com',
              projectPath: 'group/sub/project',
              integrationId: 'integration-1',
              authType: 'pat',
              identity: { accountId: '42', accountLogin: 'group-bot' },
              glabIsOAuth2: false,
            };
          },
        },
      });
    });
    const input = {
      ...prepareInput(SESSION),
      environment: {
        ...environmentOf([WIDGETS]),
        repositories: [
          ...environmentOf([WIDGETS]).repositories,
          {
            identity: {
              platform: 'gitlab' as const,
              cloneUrl: 'https://gitlab.com/group/sub/project.git',
            },
            repoFullName: 'group/sub/project',
            leaf: 'project',
            branch: 'kilo/session',
          },
        ],
      },
    } as ControlPlanePrepareInput;
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);

    const grant = await readGrant(stub);
    const project = grant.additionalRepositories?.[0];
    expect(project?.scm.alias).toMatch(/^kcp1\..*\.gitlab\./);
    expect(project?.scm.alias).not.toBe(grant.scm.alias);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    // The launch host keeps `git`; the other host gets one credential, with the
    // alias and never a capability.
    expect(prepareFrame.credentials.git?.token).toBe(grant.scm.alias);
    expect(prepareFrame.credentials.gitCredentials).toEqual([
      {
        url: 'https://gitlab.com/group/sub/project.git',
        token: project?.scm.alias,
        platform: 'gitlab',
      },
    ]);
    // Provider CLI tokens carry the launch alias only; the GitLab CLI has none.
    expect(prepareFrame.spec.env?.GH_TOKEN).toBe(grant.scm.alias);
    expect(prepareFrame.spec.env?.GITLAB_TOKEN).toBeUndefined();
    expect(JSON.stringify(prepareFrame)).not.toMatch(/kgh2\.|kgl2\./);

    // Each alias redeems only for its own purpose.
    const gitlab = await redeem(
      stub,
      project?.scm.alias ?? '',
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject/merge_requests'
    );
    expect(gitlab?.credential).toBe('kgl2.1');
    const github = await redeem(
      stub,
      grant.scm.alias,
      'https://github.com/acme/widgets.git/info/refs'
    );
    expect(github?.credential).toBe(grant.scm.capability.credential);
  });

  it('keeps a V1 grant to one repository that serves every request', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);
    const grant = await readGrant(stub);
    expect(grant.additionalRepositories).toBeUndefined();

    const resolved = await redeem(stub, grant.scm.alias, 'https://github.com/acme/gadgets.git/');
    expect(resolved?.credential).toBe(grant.scm.capability.credential);
    expect(broker.githubIssued()).toBe(1);
  });

  it('issues a member capability without the launch integration pin', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const issued: Array<Record<string, unknown>> = [];
    const authorized: Array<Record<string, unknown>> = [];
    await runInDurableObject(stub, instance => {
      setEnv(instance, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          async issueGitHubSessionCapability(params: Record<string, unknown>) {
            issued.push(params);
            return broker.issueGitHubSessionCapability(params);
          },
          async authorizeCloudAgentGitHubRepo(params: Record<string, unknown>) {
            authorized.push(params);
            return { success: true };
          },
        },
      });
    });
    // The launch repository is pinned to one installation; the member may live in another.
    const input = {
      ...environmentInput([WIDGETS, GADGETS]),
      credentials: credentialsSource(SESSION, {
        repository: {
          type: 'github',
          repo: WIDGETS,
          githubIntegrationId: GITHUB_INTEGRATION_ID,
          githubAccessPurpose: 'agent',
        },
      }),
    } as ControlPlanePrepareInput;
    await prepareWarmRoute(stub, provider, input);

    const forRepo = (repo: string) => issued.find(params => params.githubRepo === repo);
    expect(forRepo(WIDGETS)).toMatchObject({
      expectedIntegrationId: GITHUB_INTEGRATION_ID,
      accessPurpose: 'agent',
    });
    expect(forRepo(GADGETS)).toMatchObject({ accessPurpose: 'agent' });
    expect(forRepo(GADGETS)).not.toHaveProperty('expectedIntegrationId');
    // Only the pinned launch repository is authorized against its installation.
    expect(authorized.map(params => params.githubRepo)).toEqual([WIDGETS]);
    expect(
      (await readGrant(stub)).additionalRepositories?.map(entry => entry.repository.repo)
    ).toEqual([GADGETS]);
  });

  it('fails the start with the repository that lost access after preflight', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === GADGETS
        ? (Promise.resolve({
            success: false,
            error: { reason: 'no_installation_found' },
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({ state: 'failed', reason: 'repository_access_failed' });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
    });
    // The launch capability was issued, but a failed grant persists nothing.
    expect(broker.githubIssued()).toBeGreaterThan(0);
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('keeps a member installation-token denial bounded and names the member', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === GADGETS
        ? (Promise.resolve({
            success: false,
            reason: 'github_installation_token_rejected',
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'github_installation_token_rejected',
    });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_installation_token_rejected',
    });
    // A failed grant persists nothing and launches no sandbox.
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('names an IP allow-list denial on the launch repository', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === WIDGETS
        ? (Promise.resolve({
            success: false,
            reason: 'github_ip_allow_list',
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'github_ip_allow_list',
    });
    expect(events[0]).toMatchObject({
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_ip_allow_list',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('names an IP allow-list denial for a member repository', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === GADGETS
        ? (Promise.resolve({
            success: false,
            reason: 'github_ip_allow_list',
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'github_ip_allow_list',
    });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_ip_allow_list',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('names the environment-first failing member when a later member rejects first', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    const gadgets = Promise.withResolvers<unknown>();
    const library = Promise.withResolvers<unknown>();
    const issued: string[] = [];
    broker.issueGitHubSessionCapability = params => {
      issued.push(params?.githubRepo ?? '');
      if (params?.githubRepo === GADGETS) return gadgets.promise as ReturnType<typeof issue>;
      if (params?.githubRepo === LIBRARY) return library.promise as ReturnType<typeof issue>;
      return issue(params);
    };
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const pending = stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));

    // Both member issuances are in flight; the later environment member answers first.
    await waitFor(() => expect(issued).toEqual(expect.arrayContaining([GADGETS, LIBRARY])));
    library.resolve({ success: false, reason: 'github_installation_token_rejected' });
    gadgets.resolve({ success: false, reason: 'repository_not_installed' });
    const view = await pending;
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'repository_access_failed',
    });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'repository_not_installed',
    });
    expect(events[0]).not.toMatchObject({
      grantFailureReason: 'github_installation_token_rejected',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('fails the start with the GitLab project that the integration cannot reach', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await runInDurableObject(stub, instance => {
      setEnv(instance, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          async issueGitLabSessionCapability() {
            return { success: false, reason: 'no_integration_found' };
          },
        },
      });
    });
    const input = {
      ...prepareInput(SESSION),
      environment: {
        ...environmentOf([WIDGETS]),
        repositories: [
          ...environmentOf([WIDGETS]).repositories,
          {
            identity: {
              platform: 'gitlab' as const,
              cloneUrl: 'https://gitlab.com/group/sub/project.git',
            },
            repoFullName: 'group/sub/project',
            leaf: 'project',
            branch: 'kilo/session',
          },
        ],
      },
    } as ControlPlanePrepareInput;
    const capture = captureRouteFailed();
    const view = await stub.prepare(input);
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({ state: 'failed', reason: 'repository_access_failed' });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:group_sub_project',
      grantPhase: 'broker_issuance',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
  });

  it('keeps the generic failure for a launch repository that cannot be issued', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    broker.issueGitHubSessionCapability = () =>
      Promise.reject(new Error('git-token-service unavailable'));
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect(events[0]).toMatchObject({ stage: 'credential_grant_failed' });
  });

  it('starts a contained V2 grant when selection asks to disable containment', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker, {
      WORKER_URL: 'https://api.kilo.ai',
    });
    const view = await stub.prepare({
      ...environmentInput([WIDGETS, GADGETS]),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        containment: { kilocode: false, github: false },
      },
    });

    expect(view).toMatchObject({ state: 'preparing' });
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      containmentEnabled?: boolean;
      scm?: { alias?: string };
      additionalRepositories?: unknown[];
    };
    expect(grant.containmentEnabled).toBeUndefined();
    expect(grant.scm?.alias).toEqual(expect.any(String));
    expect(grant.additionalRepositories).toHaveLength(1);
    expect(broker.githubIssued()).toBeGreaterThan(0);
  });

  it('starts a V2 session on a Vercel sandbox and forwards each member host to the Worker', async () => {
    const provider = createFakeProvider();
    const { stub, admission } = await setupSyntheticVercel(provider);
    const environment = environmentOf([WIDGETS, GADGETS]);
    const input = {
      ...prepareInput(SESSION),
      environment: {
        ...environment,
        repositories: [
          ...environment.repositories,
          {
            identity: {
              platform: 'gitlab' as const,
              cloneUrl: 'https://gitlab.example/acme/widgets.git',
            },
            repoFullName: 'acme/widgets',
            leaf: 'widgets-gitlab',
            branch: 'kilo/session',
          },
        ],
      },
    } as ControlPlanePrepareInput;
    await prepareWarmRoute(stub, provider, input);

    const grant = await readGrant(stub);
    const [gadgets, project] = grant.additionalRepositories ?? [];
    expect(gadgets?.repository.repo).toBe(GADGETS);
    expect(project?.repository.type).toBe('gitlab');
    // The policy sends every member host to the Worker, which selects the capability.
    const policy = provider.policyCalls.at(-1) as ReturnType<typeof buildControlNetworkPolicy>;
    const forward = { forwardURL: `${VERCEL_TARGET}/scm/vercel/${SANDBOX_ID}` };
    expect(policy.allow['github.com']?.at(-1)).toEqual(forward);
    expect(policy.allow['gitlab.example']?.at(-1)).toEqual(forward);
    const capabilityOf = async (url: string, alias = grant.scm.alias) => {
      const admitted = await admission(url, { authorization: `Bearer ${alias}` });
      return admitted.ok && admitted.authority.type === 'managed'
        ? admitted.authority.capability
        : null;
    };
    expect(await capabilityOf('https://github.com/acme/gadgets.git/info/refs')).toBe(
      gadgets?.scm.capability.credential
    );
    expect(await capabilityOf('https://api.github.com/repos/acme/widgets/pulls')).toBe(
      grant.scm.capability.credential
    );
    expect(
      await capabilityOf(
        'https://gitlab.example/api/v4/projects/acme%2Fwidgets/merge_requests',
        project?.scm.alias
      )
    ).toBe(project?.scm.capability.credential);
  });
});

describe('automatic git capability', () => {
  it.each([false, true])(
    'carries the default branch fields only to a capable wrapper: %s',
    async autoGit => {
      const provider = createFakeProvider();
      const stub = await setup(provider);
      const input = prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branchMode: 'default',
        requestedBranch: 'main',
      });

      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        autoGit,
      });
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      if (autoGit) {
        expect(prepareFrame.spec).toMatchObject({
          branchMode: 'default',
          requestedBranch: 'main',
        });
      } else {
        expect(prepareFrame.spec).not.toHaveProperty('branchMode');
        expect(prepareFrame.spec).not.toHaveProperty('requestedBranch');
      }
    }
  );

  it.each([false, true])(
    'keeps every explicit root branch and gates only the new root fields: %s',
    async autoGit => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker();
      const stub = await setup(provider, broker);
      const roots = [
        {
          directory: '/workspace/widgets',
          repoFullName: 'acme/widgets',
          git: { url: 'https://github.com/acme/widgets.git', platform: 'github' as const },
          branch: 'kilo/session',
          branchMode: 'working' as const,
          requestedBranch: 'main',
        },
        {
          directory: '/workspace/gadgets',
          repoFullName: 'acme/gadgets',
          git: { url: 'https://github.com/acme/gadgets.git', platform: 'github' as const },
          branch: 'main',
          branchMode: 'default' as const,
        },
      ];
      const input = {
        ...prepareInput(SESSION, credentialsSource(SESSION)),
        spec: { ...routeSpec(SESSION), directory: '/workspace', roots },
        environment: {
          environmentId: '33333333-3333-4333-8333-333333333333',
          owner: { type: 'user' as const, id: 'user_123' },
          configurationRevision: 1,
          repositories: ['acme/widgets', 'acme/gadgets'].map(repoFullName => ({
            identity: { platform: 'github' as const, repoFullName },
            repoFullName,
            leaf: repoFullName.slice(repoFullName.indexOf('/') + 1),
            branch: 'kilo/session',
          })),
        },
      };

      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        autoGit,
      });
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      if (autoGit) {
        expect(prepareFrame.spec.roots).toEqual(roots);
      } else {
        // A root's `branch` is required by every legacy prepare and attach
        // frame; the new mode and admission branch are the only dropped parts.
        expect(prepareFrame.spec.roots).toEqual([
          {
            directory: '/workspace/widgets',
            repoFullName: 'acme/widgets',
            git: { url: 'https://github.com/acme/widgets.git', platform: 'github' },
            branch: 'kilo/session',
            branchMode: 'working',
          },
          {
            directory: '/workspace/gadgets',
            repoFullName: 'acme/gadgets',
            git: { url: 'https://github.com/acme/gadgets.git', platform: 'github' },
            branch: 'main',
          },
        ]);
      }
    }
  );

  it.each([false, true])(
    'keeps auto-commit off for an observed branch on a non-capable wrapper: %s',
    async autoGit => {
      const provider = createFakeProvider();
      const stub = await setup(provider);
      const { wrapper } = await prepareWarmRoute(
        stub,
        provider,
        prepareInput(SESSION, credentialsSource(SESSION), {
          ...routeSpec(SESSION),
          branch: 'main',
          requestedBranch: 'main',
          branchMode: 'observed',
        }),
        'worktree',
        { autoGit }
      );

      expect(
        await stub.deliver({
          sessionId: SESSION,
          messages: [{ ...promptPayload('m1'), finalization: { autoCommit: true } }],
        })
      ).toBe('sent');

      const frame = await wrapper.nextSkipping(['session.credentials']);
      if (frame?.type !== 'session.prompt') throw new Error('missing prompt frame');
      expect(frame.payload.finalization).toEqual(
        autoGit ? { autoCommit: true } : { autoCommit: false }
      );
    }
  );

  it('keeps auto-commit for an explicit requested branch on a non-capable wrapper', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branch: 'main',
        requestedBranch: 'main',
      }),
      'worktree',
      { autoGit: false }
    );

    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [{ ...promptPayload('m1'), finalization: { autoCommit: true } }],
      })
    ).toBe('sent');

    const frame = await wrapper.nextSkipping(['session.credentials']);
    if (frame?.type !== 'session.prompt') throw new Error('missing prompt frame');
    expect(frame.payload.finalization).toEqual({ autoCommit: true });
  });

  it('keeps auto-commit off when the branch differs from the requested branch without a mode', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branch: 'feature/switched',
        requestedBranch: 'main',
      }),
      'worktree',
      { autoGit: false }
    );

    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [{ ...promptPayload('m1'), finalization: { autoCommit: true } }],
      })
    ).toBe('sent');

    const frame = await wrapper.nextSkipping(['session.credentials']);
    if (frame?.type !== 'session.prompt') throw new Error('missing prompt frame');
    expect(frame.payload.finalization).toEqual({ autoCommit: false });
  });
});
