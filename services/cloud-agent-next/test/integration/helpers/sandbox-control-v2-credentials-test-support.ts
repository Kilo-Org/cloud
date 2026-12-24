import { env, reset, runInDurableObject } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, expect, vi } from 'vitest';
import { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import { startAttempt, type RouteContext } from '../../../src/control-plane/sandbox/routes.js';
import * as scopeHandleAdoption from '../../../src/control-plane/sandbox/scope-handle-adoption.js';
import { logger } from '../../../src/logger.js';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
} from '../../../src/sandbox-control/diagnostics.js';
import {
  createGrantDiagnostic,
  pickGrantDiagnosticFields,
  type GrantDiagnosticSnapshot,
} from '../../../src/sandbox-control/grant-diagnostic.js';
import migrations from '../../../src/control-plane/sandbox/drizzle/migrations.js';
import {
  routes as routesTable,
  allocation as allocationTable,
  scopeGrants,
} from '../../../src/control-plane/sandbox/sqlite-schema.js';
import {
  readScopeGrant,
  listScopeGrants,
} from '../../../src/control-plane/sandbox/scope-grants.js';
import { deleteRoute } from '../../../src/control-plane/sandbox/routes.js';
import { createControlPlaneCredential } from '../../../src/sandbox-control/managed-credential.js';
import {
  credentialSourceFromMetadata,
  hasRuntimeCredentialProxy,
  sessionCredentialGrantSchema,
} from '../../../src/sandbox-control/session-credentials.js';
import { encodeCloudflareProviderRef } from '../../../src/sandbox-control/provider-ref.js';
import {
  type ProviderAdapter,
  type ProviderCreateIntent,
  type StopResult,
} from '../../../src/sandbox-control/provider.js';
import { WORKTREE_CREDENTIAL_CONTAINMENT } from '../../../src/sandbox-control/credential-containment.js';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import {
  controlPlanePrepareInputSchema,
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlaneCredentialSource,
  type ControlPlanePrepareInput,
  type ControlPlaneRouteSpec,
  type ControlPlaneRouteUpdate,
  type ControlPlaneRouteView,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  installFakeSandboxEnv,
  type FakeCredentialBroker,
} from './fake-credentials.js';
import { createRuntimeProxyMintingPeer } from './fake-session-peer.js';
import { FakeWrapper } from './fake-wrapper.js';
import { waitFor } from '../wait-for.js';
import { expireAllocation, restart, setEnv } from './sandbox-control.js';
import { installFakeProvider, setTimers } from './sandbox-seams.js';

const SANDBOX_ID = 'sbx__control_v2_credentials';
const SESSION = 'workspace_11111111-1111-1111-1111-111111111111';
const SESSION_NEXT = 'workspace_22222222-2222-2222-2222-222222222222';
const OUTBOUND_CONTAINER_ID = fakeOutboundContainerId(SANDBOX_ID);
const NATIVE_KILO_TOKEN = 'native-kilo-token-user';
const NATIVE_GIT_TOKEN = 'ghp_nativeGittoken0000000000000000000000';
const WORKER_TARGET = 'https://worker.example.com';
const TIMERS = CONTROL_PLANE_TIMERS.sandbox;

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

type FakeProvider = {
  adapter: ProviderAdapter;
  refs: string[];
  /** Create intents, in call order, so tests can assert the resolved containment. */
  intents: ProviderCreateIntent[];
  launchEnvs: Record<string, string>[];
};

function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = {
    adapter: null as unknown as ProviderAdapter,
    refs: [],
    intents: [],
    launchEnvs: [],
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

/** A Kilo token that decodes to `runtimeAuthorization`, enabling the runtime proxy. */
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
  provider?: 'cloudflare';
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
  // R1: a route with a runtime proxy mints a handle on the first connected
  // `session.prepare`; the fake Session peer mints a verifiable one.
  const sessionPeer = createRuntimeProxyMintingPeer(env, sessionId => ({
    userId: 'user_123',
    kiloSessionId: kiloSessionIdFor(sessionId),
  }));
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, {
      WORKER_URL: WORKER_TARGET,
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
    reviewBaseBranch?: boolean;
  } = {}
): Promise<{
  wrapper: FakeWrapper;
  prepareFrame: ControlPlaneWrapperFrame | null;
  credential: string;
  allocationId: string;
}> {
  const view = await stub.prepare(input);
  expect(view).toMatchObject({
    state: 'preparing',
    attemptId: expect.any(String) as unknown,
  });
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
      view: { state: 'ready', attemptId: expect.any(String) as unknown },
    });
  });
  return { wrapper, prepareFrame, credential, allocationId };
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

export function registerSandboxControlV2CredentialsCleanup(): void {
  afterEach(async () => {
    vi.restoreAllMocks();
    await reset();
  });
}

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

/** A broker that issues managed GitHub, GitLab and Bitbucket capabilities. */
function createScmBroker(): FakeCredentialBroker {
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
  return broker;
}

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

export {
  CONTENT_SECRET,
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
  CONTROL_PLANE_PROTOCOL_VERSION,
  CONTROL_PLANE_TIMERS,
  FakeWrapper,
  GITHUB_INTEGRATION_ID,
  LEGACY_KILO_SESSION,
  LEGACY_SCOPE,
  LEGACY_SESSION,
  LOCAL_KILO_TARGETS,
  NATIVE_GIT_TOKEN,
  NATIVE_KILO_TOKEN,
  OUTBOUND_CONTAINER_ID,
  REPO_SECRET,
  SANDBOX_ID,
  SCM_REPOSITORIES,
  SECRET_REPO_URL,
  SESSION,
  SESSION_NEXT,
  SUPER_SECRET_TOKEN,
  SandboxControlV2,
  TIMERS,
  USER_SECRET,
  WORKER_TARGET,
  WORKTREE_CREDENTIAL_CONTAINMENT,
  allocationTable,
  b64url,
  captureRouteFailed,
  controlPlanePrepareInputSchema,
  createControlPlaneCredential,
  createFakeCredentialBroker,
  createFakeProvider,
  createGrantBroker,
  createGrantDiagnostic,
  createRuntimeProxyMintingPeer,
  createScmBroker,
  credentialSourceFromMetadata,
  credentialsSource,
  deleteRoute,
  drizzle,
  encodeCloudflareProviderRef,
  env,
  eq,
  expireAllocation,
  failedAttemptId,
  fakeOutboundContainerId,
  hasRuntimeCredentialProxy,
  installFakeProvider,
  installFakeSandboxEnv,
  installGrantBroker,
  kiloSessionIdFor,
  legacyGrant,
  listScopeGrants,
  logger,
  migrate,
  patchGrant,
  pickGrantDiagnosticFields,
  prepareInput,
  prepareWarmRoute,
  promptPayload,
  readRouteRow,
  readScopeGrant,
  reconstructPreB,
  reset,
  restart,
  routeSpec,
  routesTable,
  runInDurableObject,
  runtimeAuthorizedKiloToken,
  sandboxNamespace,
  scopeGrants,
  scopeHandleAdoption,
  sessionCredentialGrantSchema,
  setEnv,
  setGrantExpiry,
  setTimers,
  setup,
  sql,
  startAttempt,
  waitFor,
};
export type {
  ControlPlaneCredentialSource,
  ControlPlanePrepareInput,
  ControlPlaneRouteSpec,
  ControlPlaneRouteUpdate,
  ControlPlaneRouteView,
  ControlPlaneWrapperFrame,
  FakeCredentialBroker,
  FakeProvider,
  GrantBrokerCalls,
  GrantBrokerService,
  GrantDiagnosticSnapshot,
  ProviderAdapter,
  ProviderCreateIntent,
  RouteContext,
  SandboxControlNamespace,
  StopResult,
};
