import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { readRuntimeContract } from '../../src/control-plane/sandbox/runtime-contract.js';
import {
  adoptWorkspaceSpec,
  workspaceSpecPayloadSchema,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import { createExecutionContext, runInDurableObject, env, reset } from 'cloudflare:test';
import { sealRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeHandleClaimsSchema,
  RuntimeHandleIssueSchema,
  RuntimeHandleVerifySchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_PATH,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_PATH,
} from '@kilocode/uts-contracts';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { routes } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { controlPlaneRouteSpecSchema } from '../../src/shared/control-plane-protocol.js';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import {
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
} from '../../src/runtime-credential-proxy.js';
import { RUNTIME_AUTHORIZATION_KEY } from '../../src/session/runtime-authorization-persistence.js';
import {
  ACCEPTED_HANDLES_MAX,
  addAcceptedHandleSync,
  digestRuntimeProxyHandle,
  type AcceptedHandleFence,
  type ScopeHandleResolution,
} from '../../src/control-plane/sandbox/accepted-handles.js';
import { readScopeGrant, writeScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import { SessionSyncAuthorization } from '../../src/session-sync-authorization.js';
import { SESSION_SYNC_LEASE_KEY } from '../../src/session-sync-hosted-lease.js';
import { hostedLeaseTransitionId } from '../../src/session-sync-hosted-lifecycle.js';
import type { ProviderAdapter, StopResult } from '../../src/sandbox-control/provider.js';
import type * as LocalCredentialTransport from '../../src/uts-local-credentials.js';

import {
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  fakeRuntimeProxyOrigin,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { createTestStsDouble } from './helpers/session-sync-double.js';
import { waitFor } from './wait-for.js';
import { expireAllocation } from './helpers/sandbox-control.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';

const { issueFaults } = vi.hoisted(() => ({
  issueFaults: new Map<string, { status: 'denied' | 'unavailable'; attempts: number }>(),
}));

vi.mock('../../src/uts-local-credentials.js', async importOriginal => {
  const real = await importOriginal<typeof LocalCredentialTransport>();
  const grants = new Map<string, { grantId: string; expiresAt: number }>();
  const requestUtsLocalCredential: typeof real.requestUtsLocalCredential = async (
    _env,
    path,
    _scope,
    body,
    _ctx,
    method
  ) => {
    if (path === UTS_RUNTIME_HANDLE_PATH) {
      const { binding } = RuntimeHandleIssueSchema.parse(body);
      const fault = issueFaults.get(binding.sessionId);
      if (fault && ++fault.attempts === 1) return { status: fault.status };
      const claims = {
        ...binding,
        aud: UTS_RUNTIME_HANDLE_AUDIENCE,
        userId: USER_ID,
        orgId: ORG_ID,
      };
      const header = Buffer.from(
        JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
      ).toString('base64url');
      const credential = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
      return { status: 'ok', body: { credential } };
    }
    if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
      const { credential } = RuntimeHandleVerifySchema.parse(body);
      return { status: 'ok', body: jwt.decode(credential) };
    }
    if (path === UTS_SANDBOX_GRANT_PATH) {
      if (method === 'DELETE') return { status: 'ok', body: {} };
      // The grant is keyed by session so a re-issue keeps its id and expiry: a rotated handle
      // preserves the canonical grant expiry.
      const rawSessionId = (body as { session_id?: unknown }).session_id;
      const key = typeof rawSessionId === 'string' ? rawSessionId : 'scope';
      let grant = grants.get(key);
      if (grant === undefined) {
        grant = {
          grantId: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 7_200,
        };
        grants.set(key, grant);
      }
      return { status: 'ok', body: { grant_id: grant.grantId, expires_at: grant.expiresAt } };
    }
    if (path === UTS_SANDBOX_TOKEN_PATH) {
      const { scope } = body as { scope?: string };
      return {
        status: 'ok',
        body: {
          access_token: 'synthetic-sandbox-grant-token',
          token_type: 'Bearer',
          expires_in: 600,
          audience: 'kilo-gateway',
          scope,
        },
      };
    }
    throw new Error('Unexpected fixture credential route');
  };
  return { ...real, requestUtsLocalCredential };
});

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_123';
const OTHER_USER_ID = 'user_other';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WORKER_URL = 'https://control.test';
const SECRET = env.NEXTAUTH_SECRET as string;

let sequence = 0;
function newSessionId(): string {
  sequence += 1;
  return `workspace_${crypto.randomUUID()}`;
}
function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}
function messageId(): string {
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function metadata(input: {
  sessionId: string;
  kiloSessionIdValue: string;
  sandboxId: string;
  kiloToken: string;
  worktreeId?: string;
}) {
  const directory = input.worktreeId ?? input.sessionId;
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionIdValue, kilocodeToken: input.kiloToken },
    agent: { mode: 'code', model: 'test/model' },
    repository: {
      type: 'git',
      url: 'https://github.com/acme/widgets.git',
      platform: 'github',
    },
    workspace: {
      ...(input.worktreeId === undefined ? {} : { worktreeId: input.worktreeId }),
      workspacePath: `/workspace/${directory}`,
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

async function sealedRuntimeAuthorization(
  sessionId: string,
  delegationMs = 24 * 60 * 60_000,
  tokenExpMs = 60 * 60_000
): Promise<{ seal: string; token: string; authorizationId: string; delegationExpiresAt: string }> {
  const now = Date.now();
  const delegationExpiresAt = new Date(now + delegationMs).toISOString();
  const authorizationId = crypto.randomUUID();
  const seal = await sealRuntimeAuthorization(
    {
      version: 1,
      id: authorizationId,
      resourceKind: 'cloud-agent-next',
      resourceId: sessionId,
      userId: USER_ID,
      authorizationUserId: USER_ID,
      organizationId: ORG_ID,
      issuedAt: new Date(now).toISOString(),
      delegationExpiresAt,
      state: 'active',
      bindings: {
        userPepperDigest: 'null',
        authorizationPepperDigest: 'null',
        userMembershipId: 'membership_1',
        authorizationUserMembershipId: 'membership_1',
      },
      source: { admissionSource: 'user' },
    },
    SECRET
  );
  const token = jwt.sign(
    {
      runtimeAuthorization: { id: authorizationId },
      // The combined audience the test Worker's default issuer mode reuses.
      aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
      exp: Math.floor((now + tokenExpMs) / 1000),
    },
    SECRET
  );
  return { seal, token, authorizationId, delegationExpiresAt };
}

type FakeProvider = { adapter: ProviderAdapter; launchEnvs: Record<string, string>[] };
function createProvider(): FakeProvider {
  const provider: FakeProvider = { adapter: null as unknown as ProviderAdapter, launchEnvs: [] };
  provider.adapter = {
    persistentWorkspace: false,
    destroysOnStop: true,
    async ensureBillingAdmission() {},
    async create(intent) {
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal' as StopResult;
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

async function installSandbox(
  sandboxId: string,
  provider: FakeProvider
): Promise<DurableObjectStub<SandboxControlV2>> {
  const sandboxStub = sandboxes.getByName(sandboxId);
  await runInDurableObject(sandboxStub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      WORKER_URL,
      KILOCODE_BACKEND_BASE_URL: WORKER_URL,
      KILO_OPENROUTER_BASE: WORKER_URL,
      KILO_SESSION_INGEST_URL: WORKER_URL,
    });
    installFakeProvider(instance, provider.adapter);
  });
  return sandboxStub;
}

async function createSession(input: {
  sessionId: string;
  kiloId: string;
  sandboxId: string;
  kiloToken: string;
  seal?: string;
  worktreeId?: string;
}): Promise<DurableObjectStub<SandboxSessionV2>> {
  const sessionStub = sessions.getByName(sessionDoName(USER_ID, input.sessionId));
  await runInDurableObject(sessionStub, instance => {
    instance.env.WORKER_URL = WORKER_URL;
  });
  await sessionStub.createSessionWithInitialAdmission({
    metadata: metadata({
      sessionId: input.sessionId,
      kiloSessionIdValue: input.kiloId,
      sandboxId: input.sandboxId,
      kiloToken: input.kiloToken,
      ...(input.worktreeId === undefined ? {} : { worktreeId: input.worktreeId }),
    }),
    message: {
      messageId: messageId(),
      turn: { type: 'prompt', prompt: 'hello' },
      agent: { mode: 'code', model: 'test/model' },
    },
    sandboxSelection: { provider: 'cloudflare-containers' },
    ...(input.seal ? { runtimeAuthorizationSeal: input.seal } : {}),
  });
  return sessionStub;
}

function launchIdentity(provider: FakeProvider): { credential: string; allocationId: string } {
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

type Member = {
  sessionId: string;
  kiloId: string;
  directory: string;
  runtimeIsolation: 'per-session' | undefined;
  stub: DurableObjectStub<SandboxSessionV2>;
  handle: string;
  token: string;
};

/**
 * A connected sandbox with a shared worktree scope. The creator is prepared
 * first, then each extra member joins the same scope on the same wrapper.
 */
async function createSharedScope(
  memberCount: number,
  options: { allocation?: 'existing'; wrapper?: 'legacy' | 'worktree' } = {}
) {
  const worktreeId = `worktree_${crypto.randomUUID()}`;
  const creatorId = newSessionId();
  const sandboxId = await generateSandboxId(creatorId);
  const provider = createProvider();
  const sandbox = await installSandbox(sandboxId, provider);
  const origin = await fakeRuntimeProxyOrigin(sandboxId);

  const memberIds = [creatorId];
  for (let index = 1; index < memberCount; index += 1) memberIds.push(newSessionId());
  const auths = await Promise.all(memberIds.map(id => sealedRuntimeAuthorization(id)));

  const creatorKiloId = kiloSessionId();
  const creator = await createSession({
    sessionId: creatorId,
    kiloId: creatorKiloId,
    sandboxId,
    kiloToken: auths[0]!.token,
    seal: auths[0]!.seal,
    worktreeId,
  });
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const { credential, allocationId } = launchIdentity(provider);
  if (options.allocation === 'existing') {
    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('allocation_runtime_contract');
    });
  }
  const wrapper = await FakeWrapper.connect({
    sandboxId,
    credential,
    runtimeContract: options.wrapper,
  });
  await wrapper.hello({ wrapperId: 'wr_1', allocationId });

  const members: Member[] = [];
  for (let index = 0; index < memberIds.length; index += 1) {
    const sessionId = memberIds[index]!;
    const kiloId = index === 0 ? creatorKiloId : kiloSessionId();
    const stub =
      index === 0
        ? creator
        : await createSession({
            sessionId,
            kiloId,
            sandboxId,
            kiloToken: auths[index]!.token,
            seal: auths[index]!.seal,
            worktreeId,
          });
    let frame = await wrapper.next();
    if (frame?.type === 'worktree.snapshot') {
      wrapper.send({
        type: 'worktree.result',
        requestId: frame.requestId,
        ok: false,
        error: { code: 'snapshot_unavailable', message: 'fixture', retryable: false },
      });
      frame = await wrapper.next();
    }
    if (frame?.type !== 'session.prepare') throw new Error(`expected prepare, got ${frame?.type}`);
    const handle = frame.credentials?.proxy?.handle ?? '';
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId })).view.state).toBe('ready')
    );
    await wrapper.next();
    members.push({
      sessionId,
      kiloId,
      directory: frame.spec.directory,
      runtimeIsolation: frame.spec.runtimeIsolation,
      stub,
      handle,
      token: auths[index]!.token,
    });
  }

  const scopeGrantId = `${worktreeId}:runtime`;
  return { sandbox, provider, wrapper, sandboxId, worktreeId, scopeGrantId, members, origin };
}

async function currentFence(
  sandbox: DurableObjectStub<SandboxControlV2>
): Promise<AcceptedHandleFence> {
  const state = await sandbox.getAllocationState();
  if (
    state.allocationId === null ||
    state.connectionId === null ||
    state.providerRef === null ||
    state.wrapperId === null
  ) {
    throw new Error('fence is not connected');
  }
  return {
    plane: 'control',
    allocationId: state.allocationId,
    providerInstanceId: state.providerRef,
    connectionId: state.connectionId,
    wrapperInstanceId: state.wrapperId,
  };
}

async function seedAccepted(
  sandbox: DurableObjectStub<SandboxControlV2>,
  scopeGrantId: string,
  handle: string,
  issuer: Member,
  fence: AcceptedHandleFence,
  exp = Date.now() + 3_600_000
): Promise<void> {
  const handleDigest = await digestRuntimeProxyHandle(handle);
  const scopeId = scopeGrantId.split(':')[0] ?? scopeGrantId;
  await runInDurableObject(sandbox, (_instance, state) => {
    addAcceptedHandleSync(state.storage.kv, scopeGrantId, {
      handleDigest,
      handle,
      issuerSessionId: issuer.sessionId,
      scopeId,
      exp,
      fence,
    });
  });
}

/**
 * Starts a fresh prepare attempt for `member` on the same wrapper, which runs the adopted-scope
 * claim again. With `mint`, the member's Session DO answers the canonical mint with that string,
 * so the claim sees it as its candidate.
 */
async function reprepare(
  sandbox: DurableObjectStub<SandboxControlV2>,
  member: Member,
  mint?: string
): Promise<void> {
  const input = await runInDurableObject(sandbox, async (instance, state) => {
    if (mint !== undefined) {
      const peerFor = instance.sessionPeerFor;
      instance.sessionPeerFor = (ownerId, sessionId, options) => {
        const peer = peerFor(ownerId, sessionId, options);
        if (peer === null || sessionId !== member.sessionId) return peer;
        // The peer is a Durable Object stub, whose methods are RPC stubs bound to it already.
        return new Proxy(peer, {
          get: (target, key) =>
            key === 'issueRuntimeCredentialProxyGrant'
              ? async () => mint
              : Reflect.get(target, key),
        });
      };
    }
    const db = drizzle(state.storage);
    const route = await readRoute(db, member.sessionId);
    if (!route?.credentialSource) throw new Error('missing route');
    db.update(routes).set({ state: 'failed' }).where(eq(routes.session_id, member.sessionId)).run();
    const { kilo: _kilo, ...spec } = route.spec;
    const git = spec.git;
    return {
      spec: {
        ...spec,
        ...(git
          ? { git: { url: git.url, ...(git.platform ? { platform: git.platform } : {}) } }
          : {}),
      },
      credentials: route.credentialSource,
    };
  });
  await sandbox.prepare(input);
}

/** The digests the accepted set holds, across every scope. */
async function acceptedDigests(sandbox: DurableObjectStub<SandboxControlV2>): Promise<string[]> {
  return runInDurableObject(sandbox, (_instance, state) => {
    const store = state.storage.kv.get<Record<string, Array<{ handleDigest: string }>>>(
      'runtime_proxy_accepted_handles'
    );
    return Object.values(store ?? {})
      .flat()
      .map(entry => entry.handleDigest);
  });
}

async function setAuthorizationState(
  stub: DurableObjectStub<SandboxSessionV2>,
  state: 'revoked' | 'active'
): Promise<void> {
  await runInDurableObject(stub, async instance => {
    const raw = await instance.ctx.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
    if (raw) await instance.ctx.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...raw, state });
  });
}

function resolveHandle(
  sandbox: DurableObjectStub<SandboxControlV2>,
  handle: string,
  originProof: string | undefined
): Promise<ScopeHandleResolution> {
  return sandbox.resolveScopeHandle({ handle, originProof });
}

afterEach(async () => {
  await reset();
});

describe('canonical handle adoption', () => {
  it('shares one adopted handle across siblings and the joiner carries the issuer session', async () => {
    const { members } = await createSharedScope(2);
    const [creator, sibling] = members;
    expect(sibling!.handle).toBe(creator!.handle);
    const claims = jwt.decode(creator!.handle) as { sessionId?: string } | null;
    expect(claims?.sessionId).toBe(creator!.sessionId);
  });
});

describe('rolling runtime compatibility', () => {
  it.each([
    { label: 'old wrapper', options: { wrapper: 'legacy' as const } },
    {
      label: 'existing allocation with a new wrapper',
      options: { allocation: 'existing' as const },
    },
  ])('keeps separate credentials for $label and admits siblings', async ({ options }) => {
    const { sandbox, provider, sandboxId, wrapper, members } = await createSharedScope(2, options);
    const [first, second] = members;
    expect(first!.runtimeIsolation).toBe('per-session');
    expect(second!.runtimeIsolation).toBe('per-session');
    expect(first!.handle).not.toBe(second!.handle);
    expect(jwt.decode(first!.handle)).toMatchObject({ sessionId: first!.sessionId });
    expect(jwt.decode(second!.handle)).toMatchObject({ sessionId: second!.sessionId });
    await runInDurableObject(sandbox, async (instance, state) => {
      const restored = new SandboxControlV2(state, instance.env);
      installFakeProvider(restored, provider.adapter);
      expect((await restored.getAllocationState()).kind).toBe('connected');
      for (const member of members) {
        expect((await restored.status({ sessionId: member.sessionId })).view.state).toBe('ready');
      }
    });
    const { credential, allocationId } = launchIdentity(provider);
    // A newer wrapper reconnecting to this allocation must not enable sharing.
    const replacement = await FakeWrapper.connect({ sandboxId, credential });
    expect((await replacement.hello({ wrapperId: 'wr_1', allocationId }))?.type).toBe('welcome');
    await runInDurableObject(sandbox, (_instance, state) => {
      expect(readRuntimeContract(state.storage.kv, allocationId)).toBe('legacy');
    });
    expect((await sandbox.status({ sessionId: first!.sessionId })).view.state).toBe('ready');
    expect((await sandbox.status({ sessionId: second!.sessionId })).view.state).toBe('ready');
    replacement.close();
    wrapper.close();
  });

  it('enables sharing when an old allocation ends through its normal lifecycle', async () => {
    const { sandbox, provider, wrapper, sandboxId, members } = await createSharedScope(2, {
      wrapper: 'legacy',
    });
    const inputs = await runInDurableObject(sandbox, async (_instance, state) => {
      const db = drizzle(state.storage);
      return Promise.all(
        members.map(async member => {
          const route = await readRoute(db, member.sessionId);
          if (!route?.credentialSource) throw new Error('missing route');
          const { kilo: _kilo, ...spec } = route.spec;
          const git = spec.git;
          return {
            spec: {
              ...spec,
              ...(git
                ? { git: { url: git.url, ...(git.platform ? { platform: git.platform } : {}) } }
                : {}),
            },
            credentials: route.credentialSource,
          };
        })
      );
    });
    wrapper.close();
    await expireAllocation(sandbox);
    await sandbox.prepare(inputs[0]!);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
    const launch = provider.launchEnvs[1]!;
    const replacement = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL!,
    });
    await replacement.hello({
      wrapperId: 'wr_2',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID!,
    });
    let canonical: string | undefined;
    for (const [index, input] of inputs.entries()) {
      if (index > 0) await sandbox.prepare(input);
      const frame = await replacement.nextSkipping(['worktree.snapshot']);
      if (frame?.type !== 'session.prepare')
        throw new Error(`expected prepare, got ${frame?.type}`);
      expect(frame.spec.runtimeIsolation).toBeUndefined();
      expect(frame.credentials?.proxy?.handle).toBeTruthy();
      if (index === 0) canonical = frame.credentials?.proxy?.handle;
      else expect(frame.credentials?.proxy?.handle).toBe(canonical);
      replacement.send({ type: 'session.ready', sessionId: input.spec.sessionId });
      await waitFor(async () =>
        expect((await sandbox.status({ sessionId: input.spec.sessionId })).view.state).toBe('ready')
      );
    }
    expect(canonical).not.toBe(members[0]!.handle);
    replacement.close();
  });

  it('rejects an older reconnect without replacing a working shared wrapper', async () => {
    const { sandbox, provider, sandboxId, members } = await createSharedScope(2);
    expect(members[0]!.runtimeIsolation).toBeUndefined();
    const { credential, allocationId } = launchIdentity(provider);
    const incompatible = await FakeWrapper.connect({
      sandboxId,
      credential,
      runtimeContract: 'legacy',
    });
    expect(await incompatible.hello({ wrapperId: 'old', allocationId })).toMatchObject({
      type: 'shutdown',
      reason: 'hello_rejected',
    });
    expect((await sandbox.getAllocationState()).wrapperId).toBe('wr_1');
    expect((await sandbox.status({ sessionId: members[0]!.sessionId })).view.state).toBe('ready');
    expect(members[0]!.handle).toBe(members[1]!.handle);
  });
});

it.each([
  { mode: 'shared', status: null },
  { mode: 'per-session', status: 'unavailable' },
  { mode: 'per-session', status: 'denied' },
] as const)(
  'rotates ready $mode credentials on a UTS reconnect with issuer outcome $status',
  async ({ mode, status }) => {
    const issuerEnv = env as {
      RUNTIME_HANDLE_ISSUER?: string;
      SANDBOX_GRANT_ISSUER?: string;
    };
    const priorRuntime = issuerEnv.RUNTIME_HANDLE_ISSUER;
    const priorGrant = issuerEnv.SANDBOX_GRANT_ISSUER;
    issuerEnv.RUNTIME_HANDLE_ISSUER = 'uts';
    issuerEnv.SANDBOX_GRANT_ISSUER = 'uts';
    try {
      const { sandbox, provider, sandboxId, wrapper, members } = await createSharedScope(
        1,
        mode === 'shared' ? {} : { wrapper: 'legacy' }
      );
      const [member] = members;
      if (!member) throw new Error('Expected a scope member');
      const original = jwt.decode(member.handle);
      const originalUts = RuntimeHandleClaimsSchema.safeParse(original);
      const ordinal =
        originalUts.success && originalUts.data.fence.plane === 'control'
          ? originalUts.data.fence.connectionOrdinal
          : 0;
      let activeWrapper = wrapper;
      let activeHandle = member.handle;
      const { credential, allocationId } = launchIdentity(provider);
      try {
        for (let offset = 1; offset <= 2; offset += 1) {
          const fault = status !== null && offset === 2 ? { status, attempts: 0 } : null;
          if (fault) issueFaults.set(member.sessionId, fault);
          activeWrapper.close();
          activeWrapper = await FakeWrapper.connect({
            sandboxId,
            credential,
            ...(mode === 'per-session' ? { runtimeContract: 'legacy' as const } : {}),
          });
          expect(await activeWrapper.hello({ wrapperId: 'wr_1', allocationId })).toMatchObject({
            type: 'welcome',
          });
          if (fault?.status === 'denied') {
            const frame = await activeWrapper.nextSkipping(['worktree.snapshot'], 2_500);
            expect(fault.attempts).toBe(1);
            expect(frame).toBeNull();
            continue;
          }
          const frame = await activeWrapper.nextSkipping(['worktree.snapshot'], 5_000);
          if (fault) expect(fault.attempts).toBe(2);
          if (frame?.type !== 'session.credentials' || !frame.proxy?.handle) {
            throw new Error(`Expected credentials, got ${frame?.type}`);
          }
          const current = await sandbox.getAllocationState();
          const previousExpiry =
            original !== null && typeof original === 'object' ? original.exp : undefined;
          expect(frame.proxy.handle).not.toBe(activeHandle);
          expect(jwt.decode(frame.proxy.handle)).toMatchObject({
            fence: { connectionId: current.connectionId, connectionOrdinal: ordinal + offset },
            exp: previousExpiry,
          });
          activeHandle = frame.proxy.handle;
        }
      } finally {
        issueFaults.delete(member.sessionId);
        activeWrapper.close();
      }
    } finally {
      if (priorRuntime === undefined) delete issuerEnv.RUNTIME_HANDLE_ISSUER;
      else issuerEnv.RUNTIME_HANDLE_ISSUER = priorRuntime;
      if (priorGrant === undefined) delete issuerEnv.SANDBOX_GRANT_ISSUER;
      else issuerEnv.SANDBOX_GRANT_ISSUER = priorGrant;
    }
  }
);

it('keeps ready credentials on a plain legacy reconnect', async () => {
  const { sandbox, provider, sandboxId, wrapper, members } = await createSharedScope(1);
  const [member] = members;
  if (!member) throw new Error('Expected a scope member');
  const { credential, allocationId } = launchIdentity(provider);
  let activeWrapper = wrapper;
  try {
    activeWrapper.close();
    activeWrapper = await FakeWrapper.connect({ sandboxId, credential });
    expect(await activeWrapper.hello({ wrapperId: 'wr_1', allocationId })).toMatchObject({
      type: 'welcome',
    });
    // A same-wrapper reconnect keeps the Worker-signed canonical grant: nothing is minted.
    const frame = await activeWrapper.nextSkipping(['worktree.snapshot'], 2_500);
    expect(frame).toBeNull();
    expect(await sandbox.getAllocationState()).toMatchObject({ kind: 'connected' });
  } finally {
    activeWrapper.close();
  }
});

describe('adopted-handle proxy scope view', () => {
  it('reads only member identities without parsing unrelated routes or credentials', async () => {
    const { sandbox, worktreeId, members, origin } = await createSharedScope(2);
    const [creator, sibling] = members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      db.insert(routes)
        .values({
          session_id: 'unrelated',
          spec: 'invalid JSON',
          credential_source: 'invalid JSON',
          state: 'ready',
          attempt_id: 'unrelated',
          updated_at: Date.now(),
        })
        .run();
      db.update(routes)
        .set({ credential_source: 'invalid JSON' })
        .where(eq(routes.session_id, sibling.sessionId))
        .run();
    });
    const fence = await sandbox.getRuntimeCredentialProxyFence({
      ownerId: USER_ID,
      sessionId: creator.sessionId,
      kiloSessionId: creator.kiloId,
      directory: creator.directory,
      handle: creator.handle,
      originProof: origin,
    });
    expect(fence?.scopeView).toEqual({
      scopeId: worktreeId,
      expectedOrganizationId: ORG_ID,
      memberRoots: [
        { kiloSessionId: creator.kiloId, cloudAgentSessionId: creator.sessionId },
        { kiloSessionId: sibling.kiloId, cloudAgentSessionId: sibling.sessionId },
      ],
    });
  });

  it.each(['failed', 'missing', 'wrong-kilo', 'wrong-directory'])(
    'excludes a %s member from the current scope view',
    async condition => {
      const { sandbox, members, origin } = await createSharedScope(2);
      const [creator, sibling] = members;
      if (!creator || !sibling) throw new Error('Expected two scope members');
      const input = {
        ownerId: USER_ID,
        sessionId: creator.sessionId,
        kiloSessionId: creator.kiloId,
        directory: creator.directory,
        handle: creator.handle,
        originProof: origin,
      };
      expect(
        (await sandbox.getRuntimeCredentialProxyFence(input))?.scopeView?.memberRoots.map(
          root => root.kiloSessionId
        )
      ).toEqual([creator.kiloId, sibling.kiloId]);
      await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage);
        const where = eq(routes.session_id, sibling.sessionId);
        if (condition === 'missing') db.delete(routes).where(where).run();
        else if (condition === 'failed')
          db.update(routes).set({ state: 'failed' }).where(where).run();
        else {
          const row = db.select({ spec: routes.spec }).from(routes).where(where).get();
          if (!row) throw new Error('Expected the member route');
          const spec = controlPlaneRouteSpecSchema.parse(JSON.parse(row.spec));
          db.update(routes)
            .set({
              spec: JSON.stringify({
                ...spec,
                kiloSessionId: condition === 'wrong-kilo' ? kiloSessionId() : sibling.kiloId,
                directory: condition === 'wrong-directory' ? '/workspace/other' : input.directory,
              }),
            })
            .where(where)
            .run();
        }
      });
      expect(
        (await sandbox.getRuntimeCredentialProxyFence(input))?.scopeView?.memberRoots.map(
          root => root.kiloSessionId
        )
      ).toEqual([creator.kiloId]);
    }
  );
});

describe('SandboxControlV2 scope-handle resolution', () => {
  it('denies a handle that is not in the accepted set', async () => {
    const { sandbox, members, origin } = await createSharedScope(2);
    const issuer = members[0]!;
    const fence = await currentFence(sandbox);
    const unattached = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: crypto.randomUUID(),
      sessionId: issuer.sessionId,
      kiloSessionId: issuer.kiloId,
      userId: USER_ID,
      orgId: ORG_ID,
      mode: 'direct',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
      leaseExpiresAt: Date.now() + 3_600_000,
      state: 'active',
    });
    const handle = await issueRuntimeCredentialProxyHandle(env, unattached);
    const outcome = await resolveHandle(sandbox, handle, origin);
    expect(outcome).toEqual({ type: 'denied' });
  });

  it('denies a handle for a different user without returning a sibling token', async () => {
    const { sandbox, members, scopeGrantId, origin } = await createSharedScope(2);
    const [issuer] = members;
    const fence = await currentFence(sandbox);
    const grant = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: crypto.randomUUID(),
      sessionId: issuer!.sessionId,
      kiloSessionId: issuer!.kiloId,
      userId: OTHER_USER_ID,
      orgId: ORG_ID,
      mode: 'direct',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
      leaseExpiresAt: Date.now() + 3_600_000,
      state: 'active',
    });
    const foreignHandle = await issueRuntimeCredentialProxyHandle(env, grant);
    const handleDigest = await digestRuntimeProxyHandle(foreignHandle);
    await runInDurableObject(sandbox, (_instance, state) => {
      addAcceptedHandleSync(state.storage.kv, scopeGrantId, {
        handleDigest,
        issuerSessionId: issuer!.sessionId,
        scopeId: scopeGrantId.split(':')[0] ?? scopeGrantId,
        exp: Date.now() + 3_600_000,
        fence,
      });
    });

    const outcome = await resolveHandle(sandbox, foreignHandle, origin);
    expect(outcome).toEqual({ type: 'denied' });
  });

  it('serves through a sibling when the issuer is locally revoked', async () => {
    const { sandbox, members, scopeGrantId, origin } = await createSharedScope(2);
    const [creator, sibling] = members;
    await seedAccepted(
      sandbox,
      scopeGrantId,
      creator!.handle,
      creator!,
      await currentFence(sandbox)
    );
    await setAuthorizationState(creator!.stub, 'revoked');

    const outcome = await resolveHandle(sandbox, creator!.handle, origin);
    expect(outcome.type).toBe('served');
    if (outcome.type !== 'served') throw new Error('expected served');
    expect(outcome.token).toBe(sibling!.token);
    expect(outcome.runtimeAuthorization.resourceId).toBe(sibling!.sessionId);
    expect(outcome.organizationId).toBe(ORG_ID);
  });

  it('does not fall back through a Factory workspace even with an accepted shared handle', async () => {
    const { sandbox, members, origin, worktreeId } = await createSharedScope(2);
    const [issuer] = members;
    if (!issuer) throw new Error('Expected a handle issuer');
    await setAuthorizationState(issuer.stub, 'revoked');
    await expect(resolveHandle(sandbox, issuer.handle, origin)).resolves.toMatchObject({
      type: 'served',
    });
    await runInDurableObject(sandbox, (_instance, state) => {
      adoptWorkspaceSpec(drizzle(state.storage), {
        workspaceId: worktreeId,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: workspaceSpecPayloadSchema.parse({
          factoryGrantId: crypto.randomUUID(),
          mode: 'repository',
          directory: worktreeId,
          owner: { userId: USER_ID, orgId: ORG_ID },
          payer: { type: 'org', id: ORG_ID },
          provider: 'kilo-managed',
          providerBinding: { kind: 'cloudflare-containers' },
          allocation: 'cloudflare-containers-standard-3',
          repositories: [{ fullName: 'acme/repo' }],
        }),
      });
    });
    await expect(resolveHandle(sandbox, issuer.handle, origin)).resolves.toEqual({
      type: 'denied',
    });
  });

  it('serves a scope handle only with this sandbox origin proof', async () => {
    const { sandbox, members, scopeGrantId, origin } = await createSharedScope(2);
    const [creator] = members;
    await seedAccepted(
      sandbox,
      scopeGrantId,
      creator!.handle,
      creator!,
      await currentFence(sandbox)
    );
    await setAuthorizationState(creator!.stub, 'revoked');
    const otherSandboxId = await generateSandboxId(newSessionId());
    const otherOrigin = await fakeRuntimeProxyOrigin(otherSandboxId);

    for (const proof of [undefined, otherOrigin]) {
      expect(await resolveHandle(sandbox, creator!.handle, proof)).toEqual({ type: 'denied' });
    }
    expect((await resolveHandle(sandbox, creator!.handle, origin)).type).toBe('served');
  });
});

/** Signs a handle for `session` under `fence`, as the Session DO's mint would. */
function signFenceHandle(
  session: Member,
  fence: AcceptedHandleFence,
  options: { userId?: string; leaseExpiresAt?: number } = {}
): Promise<string> {
  return issueRuntimeCredentialProxyHandle(
    env,
    createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: crypto.randomUUID(),
      sessionId: session.sessionId,
      kiloSessionId: session.kiloId,
      userId: options.userId ?? USER_ID,
      orgId: ORG_ID,
      mode: 'direct',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
      leaseExpiresAt: options.leaseExpiresAt ?? Date.now() + 3_600_000,
      state: 'active',
    })
  );
}

describe('adopted-handle claim and accepted-set consistency', () => {
  it('records and serves the handle the member rows already hold', async () => {
    const { sandbox, wrapper, scopeGrantId, members, origin } = await createSharedScope(2);
    const [creator, sibling] = members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    const fence = await currentFence(sandbox);

    // A live accepted entry for a string no member row holds keeps the scope
    // adopted under this fence while the rows' own string has no entry.
    const markerHandle = await signFenceHandle(creator, fence);
    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_accepted_handles');
    });
    await seedAccepted(sandbox, scopeGrantId, markerHandle, creator, fence);

    // A fresh attempt for the creator re-runs prepare on the same wrapper, so the
    // mint returns the fence's persisted grant: the string its row already holds.
    await reprepare(sandbox, creator);
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials']);
    if (frame?.type !== 'session.prepare') throw new Error(`expected prepare, got ${frame?.type}`);
    const served = frame.credentials?.proxy?.handle ?? '';
    expect(served).toBe(creator.handle);
    wrapper.send({ type: 'session.ready', sessionId: creator.sessionId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: creator.sessionId })).view.state).toBe('ready')
    );

    // The facade resolves the served string for this fence.
    await expect(resolveHandle(sandbox, served, origin)).resolves.toMatchObject({
      type: 'served',
    });

    // And the accepted set carries it, so a later resolution still works.
    const servedDigest = await digestRuntimeProxyHandle(served);
    const stored = await runInDurableObject(sandbox, (_instance, state) => {
      const store = state.storage.kv.get<
        Record<string, Array<{ handleDigest: string; exp: number }>>
      >('runtime_proxy_accepted_handles');
      return (store?.[scopeGrantId] ?? []).filter(
        entry => entry.handleDigest === servedDigest && entry.exp > Date.now()
      );
    });
    expect(stored).toHaveLength(1);
  });

  it('returns fail and serves nothing when the candidate handle does not verify for the owner', async () => {
    const { sandbox, wrapper, scopeGrantId, members } = await createSharedScope(2);
    const [member] = members;
    if (!member) throw new Error('Expected a scope member');
    const fence = await currentFence(sandbox);

    // A live accepted entry for a string no member row holds keeps the scope
    // adoptable under this fence, so the claim below reaches its candidate branch.
    const gateHandle = await signFenceHandle(member, fence);
    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_accepted_handles');
    });
    await seedAccepted(sandbox, scopeGrantId, gateHandle, member, fence);

    const foreign = await signFenceHandle(member, fence, { userId: OTHER_USER_ID });
    // The member's row holds no accepted string, so its prepare mints and claims the foreign one.
    await reprepare(sandbox, member, foreign);
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: member.sessionId })).view.state).toBe('failed')
    );
    // The claim failed the attempt and served nothing.
    expect(
      await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials'], 200)
    ).toBeNull();

    // Nothing was accepted for the rejected string.
    expect(await acceptedDigests(sandbox)).not.toContain(await digestRuntimeProxyHandle(foreign));
  });

  it('serves the canonical the row holds when a full accepted set rejects the candidate and the canonical issuer left', async () => {
    const { sandbox, wrapper, scopeGrantId, members } = await createSharedScope(2);
    const [creator, sibling] = members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    // Both rows already serve the same canonical, minted by the creator.
    expect(sibling.handle).toBe(creator.handle);
    const fence = await currentFence(sandbox);

    // The canonical's issuer stops being a scope member; the sibling's row keeps
    // it. The issuer leaves both member projections together, as membership
    // removal does, because the persisted grant requires a runtime-proxy member
    // to also be a scope member.
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      const grant = readScopeGrant(db, scopeGrantId);
      if (grant === null) throw new Error('missing scope grant');
      const proxy = grant.kilo.runtimeProxy;
      if (proxy === undefined) throw new Error('missing runtime proxy grant');
      writeScopeGrant(db, {
        ...grant,
        members: grant.members.filter(member => member.sessionId !== creator.sessionId),
        kilo: {
          ...grant.kilo,
          runtimeProxy: {
            ...proxy,
            members: proxy.members.filter(member => member.sessionId !== creator.sessionId),
          },
        },
      });
    });

    // A full accepted set that carries the canonical, so the fallback below can
    // keep serving it. The canonical's own entry sits a minute inside the reissue
    // threshold, which makes the claim adopt the later candidate rather than keep
    // the canonical, without relying on how long the fixture takes.
    await seedAccepted(
      sandbox,
      scopeGrantId,
      creator.handle,
      creator,
      fence,
      Date.now() + 3_540_000
    );
    for (let index = 1; index < ACCEPTED_HANDLES_MAX; index += 1) {
      const extra = await signFenceHandle(creator, fence);
      await seedAccepted(sandbox, scopeGrantId, extra, creator, fence);
    }
    // The set is at the cap, so the candidate cannot be appended.
    const acceptedCount = await runInDurableObject(sandbox, (_instance, state) => {
      const store = state.storage.kv.get<Record<string, unknown[]>>(
        'runtime_proxy_accepted_handles'
      );
      return (store?.[scopeGrantId] ?? []).length;
    });
    expect(acceptedCount).toBe(ACCEPTED_HANDLES_MAX);

    // The canonical is near its reissue threshold and the candidate outlives it,
    // so the claim adopts-candidate and the full set rejects the candidate.
    const candidate = await signFenceHandle(sibling, fence, {
      leaseExpiresAt: Date.now() + 5 * 3_600_000,
    });
    expect(candidate).not.toBe(sibling.handle);

    await reprepare(sandbox, sibling, candidate);
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials']);
    if (frame?.type !== 'session.prepare') throw new Error(`expected prepare, got ${frame?.type}`);

    // The row already serves the canonical, so the claim serves that string
    // rather than the rejected candidate or a failure.
    expect(frame.credentials?.proxy?.handle).toBe(sibling.handle);
  });

  it('returns fail for a candidate the member row already holds when the accepted set does not carry it', async () => {
    const { sandbox, wrapper, scopeGrantId, members, origin } = await createSharedScope(1);
    const [member] = members;
    if (!member) throw new Error('Expected a scope member');
    const fence = await currentFence(sandbox);

    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_accepted_handles');
    });
    // A live accepted entry for a string no member row holds keeps the scope
    // adoptable under this fence, so the claim below reaches its candidate branch.
    const markerHandle = await signFenceHandle(member, fence);
    await seedAccepted(sandbox, scopeGrantId, markerHandle, member, fence);

    // A string that verifies for this fence but belongs to another owner. Only the
    // accepted-set check stands between the row holding it and serving it; the
    // owner check behind that check refuses it.
    const unaccepted = await signFenceHandle(member, fence, { userId: OTHER_USER_ID });
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      const grant = readScopeGrant(db, scopeGrantId);
      if (grant === null) throw new Error('missing scope grant');
      const proxy = grant.kilo.runtimeProxy;
      if (proxy === undefined) throw new Error('missing runtime proxy grant');
      writeScopeGrant(db, {
        ...grant,
        kilo: {
          ...grant.kilo,
          runtimeProxy: {
            ...proxy,
            members: proxy.members.map(row =>
              row.sessionId === member.sessionId ? { ...row, handle: unaccepted } : row
            ),
          },
        },
      });
    });

    // The member row already carries the string its Session DO mints, but that
    // string is not registered for the current fence, so the prepare must fail
    // rather than serve a value the facade would not resolve.
    await reprepare(sandbox, member, unaccepted);
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: member.sessionId })).view.state).toBe('failed')
    );
    expect(
      await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials'], 200)
    ).toBeNull();

    // The facade denies the refused string for this fence.
    await expect(resolveHandle(sandbox, unaccepted, origin)).resolves.toEqual({ type: 'denied' });

    // Nothing was accepted for the refused string, anywhere.
    expect(await acceptedDigests(sandbox)).not.toContain(
      await digestRuntimeProxyHandle(unaccepted)
    );

    // And the claim changed no member row: the string is still there.
    const stored = await runInDurableObject(sandbox, (_instance, state) => {
      const grant = readScopeGrant(drizzle(state.storage), scopeGrantId);
      if (grant === null) throw new Error('missing scope grant');
      return grant.kilo.runtimeProxy?.members.find(row => row.sessionId === member.sessionId)
        ?.handle;
    });
    expect(stored).toBe(unaccepted);
  });
});

describe('wiped handle owner scope fallback', () => {
  it('still binds a surviving sibling to its own verified producer lease', async () => {
    const scope = await createSharedScope(2);
    const [creator, sibling] = scope.members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    const fence = await currentFence(scope.sandbox);
    await runInDurableObject(sibling.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: fence.wrapperInstanceId,
        producerEpoch: 4,
        incarnationSeq: 3,
      });
    });

    // The handle owner chat is deleted and wiped: no metadata, only its scope locator and the
    // accepted handle remain.
    await expect(creator.stub.deleteSession()).resolves.toBe('deleted');

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: sibling.kiloId,
      })
    ).resolves.toMatchObject({
      userID: USER_ID,
      allocationID: fence.allocationId,
      producerEpoch: 4,
    });
  });

  it('denies a surviving sibling whose own lease is from another incarnation', async () => {
    const scope = await createSharedScope(2);
    const [creator, sibling] = scope.members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    const fence = await currentFence(scope.sandbox);
    await runInDurableObject(sibling.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_from_another_incarnation',
        producerEpoch: 4,
        incarnationSeq: 3,
      });
    });
    await expect(creator.stub.deleteSession()).resolves.toBe('deleted');

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: sibling.kiloId,
      })
    ).resolves.toBeNull();
  });
});

describe('skipped restart lease bind recovery', () => {
  it('resolves a stale cached pair through the sandbox and attaches the live epoch', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    // The restart's hello bind was skipped or failed, so the Session DO still caches the wrapper
    // that ran before the restart.
    await runInDurableObject(creator.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_before_restart',
        producerEpoch: 1,
        incarnationSeq: 1,
      });
    });
    // The Sandbox DO knows the live incarnation; its bind commits epoch 5 for it.
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockResolvedValue({
        kind: 'bound',
        allocationID: fence.allocationId,
        wrapperInstanceID: fence.wrapperInstanceId,
        producerEpoch: 5,
      });
    });

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: creator.kiloId,
      })
    ).resolves.toMatchObject({
      userID: USER_ID,
      allocationID: fence.allocationId,
      producerEpoch: 5,
    });
  });

  it('denies an upload whose verified pair the sandbox has already replaced', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    await runInDurableObject(creator.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_before_restart',
        producerEpoch: 1,
        incarnationSeq: 1,
      });
    });
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockResolvedValue({
        kind: 'bound',
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_after_restart',
        producerEpoch: 5,
      });
    });

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: creator.kiloId,
      })
    ).resolves.toBeNull();
  });
});

describe('explicit Session Sync upload intent', () => {
  it('reads and binds a lease only for the Session Sync upload intent', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    const bind = vi.fn().mockResolvedValue({
      kind: 'bound',
      allocationID: fence.allocationId,
      wrapperInstanceID: fence.wrapperInstanceId,
      producerEpoch: 3,
    });
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockImplementation(bind);
    });

    // Legacy Session Ingest and root export grants never present a Session Sync upload intent.
    const legacy = await creator.stub.resolveRuntimeCredentialProxyGrant(
      creator.handle,
      scope.origin,
      'ingest-binding',
      false
    );
    expect(legacy).not.toBeNull();
    expect(legacy).not.toHaveProperty('hostedProducer');
    expect(bind).not.toHaveBeenCalled();

    const upload = await creator.stub.resolveRuntimeCredentialProxyGrant(
      creator.handle,
      scope.origin,
      'ingest-binding',
      false,
      creator.kiloId,
      'session-sync'
    );
    expect(upload).toMatchObject({
      hostedProducer: { allocationID: fence.allocationId, producerEpoch: 3 },
    });
    expect(bind).toHaveBeenCalledOnce();
  });
});

describe('identity exchange and named upload intent', () => {
  it('keeps identity exchange independent of the lease and binds only a named upload', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    const bind = vi.fn().mockResolvedValue({
      kind: 'bound',
      allocationID: fence.allocationId,
      wrapperInstanceID: fence.wrapperInstanceId,
      producerEpoch: 2,
    });
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockImplementation(bind);
    });

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);

    // An identity exchange names no transcript. It must succeed without asking the sandbox for
    // a lease, even when that dependency is unavailable.
    await expect(
      service.authorizeUpload({ handle: creator.handle, originProof: scope.origin })
    ).resolves.toMatchObject({ userID: USER_ID });
    expect(bind).not.toHaveBeenCalled();

    // A named upload asks the sandbox and carries the committed producer.
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: creator.kiloId,
      })
    ).resolves.toMatchObject({
      userID: USER_ID,
      allocationID: fence.allocationId,
      producerEpoch: 2,
    });
    expect(bind).toHaveBeenCalledOnce();
  });
});

describe('hosted precreate recovery', () => {
  it('recovers a failed sibling precreate on a settled registration replay', async () => {
    const scope = await createSharedScope(1);
    const siblingId = newSessionId();
    const siblingKiloId = kiloSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, siblingId));
    const precreateCalls: unknown[] = [];
    const auth = await sealedRuntimeAuthorization(siblingId);
    const input = {
      metadata: metadata({
        sessionId: siblingId,
        kiloSessionIdValue: siblingKiloId,
        sandboxId: scope.sandboxId,
        kiloToken: auth.token,
        worktreeId: scope.worktreeId,
      }),
      runtimeAuthorizationSeal: auth.seal,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };

    const first = await runInDurableObject(stub, async (instance, state) => {
      instance.env.WORKER_URL = WORKER_URL;
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async (
        _env: unknown,
        _ctx: unknown,
        request: unknown
      ) => {
        precreateCalls.push(request);
        return 'failed';
      };
      const registered = await instance.registerSessionFromMetadata(input);
      // The alarm is the public recovery path. The first pass keeps the pending flag.
      state.storage.kv.put('hosted_precreate_retry_at', 0);
      await instance.alarm();
      return {
        registered,
        pending: state.storage.kv.get('hosted_precreate_pending'),
      };
    });
    expect(first.registered).toEqual({ success: true });
    expect(first.pending).toBe(true);

    // The settled sibling replay runs through the shared registration step, which retries the
    // precreate with the same identity; no separate sibling handler is involved.
    const replay = await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async (
        _env: unknown,
        _ctx: unknown,
        request: unknown
      ) => {
        precreateCalls.push(request);
        return 'created';
      };
      const registered = await instance.registerSessionFromMetadata(input);
      state.storage.kv.put('hosted_precreate_retry_at', 0);
      await instance.alarm();
      return {
        registered,
        pending: state.storage.kv.get('hosted_precreate_pending'),
      };
    });
    expect(replay.registered).toEqual({ success: true });
    expect(replay.pending).toBeUndefined();
    expect(precreateCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of precreateCalls) {
      expect(call).toMatchObject({
        kiloSessionId: siblingKiloId,
        cloudAgentSessionId: siblingId,
        userId: USER_ID,
        organizationId: ORG_ID,
      });
    }
  });

  async function hostedRootFixture() {
    const scope = await createSharedScope(1);
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const auth = await sealedRuntimeAuthorization(sessionId);
    const input = {
      metadata: metadata({
        sessionId,
        kiloSessionIdValue: kiloId,
        sandboxId: scope.sandboxId,
        kiloToken: auth.token,
        worktreeId: scope.worktreeId,
      }),
      runtimeAuthorizationSeal: auth.seal,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    return { kiloId, stub, input };
  }

  it('stops after one budget refusal, then probes without precreate and binds a backfilled row', async () => {
    const { kiloId, stub, input } = await hostedRootFixture();
    const calls: string[] = [];
    const advanceBodies: unknown[] = [];
    const expectedTransitionId = await hostedLeaseTransitionId('alloc-a', 'wrapper-1');
    let hostedRow: { producerEpoch: number } | null = null;

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      instance.env.WORKER_URL = WORKER_URL;
      instance.env.SESSION_SYNC = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          calls.push(url.pathname);
          if (url.pathname.endsWith('/precreate')) {
            return Response.json(
              {
                error: {
                  code: 'tenant_budget_exceeded',
                  message: 'The tenant storage budget is exhausted',
                },
              },
              { status: 413 }
            );
          }
          if (url.pathname.endsWith('/advance-lease')) {
            const body = (await request.json()) as {
              expectedEpoch?: number;
            };
            advanceBodies.push(body);
            if (hostedRow === null)
              return Response.json(
                { error: { code: 'session_not_found', message: 'missing' } },
                { status: 404 }
              );
            // Model Session Sync's compare-and-set: the row is created at epoch 0, so the probe
            // commits epoch 1 only when it names exactly the stored epoch.
            if (body.expectedEpoch !== hostedRow.producerEpoch)
              return Response.json(
                { error: { code: 'epoch_conflict', message: 'moved' } },
                { status: 409 }
              );
            hostedRow = { producerEpoch: hostedRow.producerEpoch + 1 };
            return Response.json({
              producerEpoch: hostedRow.producerEpoch,
              allocationID: 'alloc-a',
            });
          }
          return new Response('route not modeled', { status: 501 });
        },
      } as unknown as Fetcher;
      instance.env.STS = createTestStsDouble();

      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
      const registered = await instance.registerSessionFromMetadata(input);
      const beforeRefusal = (await instance.getSessionMetadataSummary()).hostedStorageLimit;
      state.storage.kv.put('hosted_precreate_retry_at', 0);
      await instance.alarm();
      const afterRefusal = {
        registered,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
        precreates: calls.filter(path => path.endsWith('/precreate')).length,
        summary: (await instance.getSessionMetadataSummary()).hostedStorageLimit,
      };

      // The upload path probes an absent row and omits the producer; it never re-runs precreate.
      const first = await instance.ensureHostedLease({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        incarnationSeq: 1,
      });
      const afterProbe = {
        first,
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
        precreates: calls.filter(path => path.endsWith('/precreate')).length,
      };

      // A backfill creates the hosted row at epoch 0: the next upload binds it without another
      // precreate.
      hostedRow = { producerEpoch: 0 };
      const second = await instance.ensureHostedLease({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        incarnationSeq: 1,
      });
      const read = await instance.readHostedProducer({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
      });
      return {
        beforeRefusal,
        afterRefusal,
        afterProbe,
        second,
        read,
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
        summary: (await instance.getSessionMetadataSummary()).hostedStorageLimit,
        precreates: calls.filter(path => path.endsWith('/precreate')).length,
      };
    });

    expect(outcome.beforeRefusal).toBe(false);
    expect(outcome.afterRefusal.registered).toEqual({ success: true });
    expect(outcome.afterRefusal.pending).toBeUndefined();
    expect(outcome.afterRefusal.refusal).toBe('tenant_budget_exceeded');
    expect(outcome.afterRefusal.precreates).toBe(1);
    expect(outcome.afterRefusal.summary).toBe(true);
    expect(calls[0]).toContain(`/internal/sessions/${kiloId}/precreate`);
    expect(outcome.afterProbe.first).toEqual({ kind: 'not_hosted' });
    expect(outcome.afterProbe.refusal).toBe('tenant_budget_exceeded');
    expect(outcome.afterProbe.precreates).toBe(1);
    expect(outcome.second).toEqual({ kind: 'bound', producerEpoch: 1 });
    expect(outcome.read).toEqual({ kind: 'bound', producerEpoch: 1 });
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.summary).toBe(false);
    expect(outcome.precreates).toBe(1);
    expect(advanceBodies).toHaveLength(2);
    for (const body of advanceBodies) {
      expect(body).toMatchObject({
        expectedEpoch: 0,
        transitionId: expectedTransitionId,
      });
    }
  });

  it('makes one attempt when a lease bind overlaps the registration precreate', async () => {
    const { stub, input } = await hostedRootFixture();
    let releasePrecreate!: () => void;
    const heldPrecreate = new Promise<void>(resolve => {
      releasePrecreate = resolve;
    });
    let signalPrecreate!: () => void;
    const precreateStarted = new Promise<void>(resolve => {
      signalPrecreate = resolve;
    });
    let precreates = 0;

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      instance.env.WORKER_URL = WORKER_URL;
      instance.env.SESSION_SYNC = {
        fetch: async (request: RequestInfo | URL) => {
          const url = new URL(request instanceof Request ? request.url : String(request));
          if (url.pathname.endsWith('/precreate')) {
            precreates += 1;
            signalPrecreate();
            await heldPrecreate;
            return Response.json(
              {
                error: {
                  code: 'tenant_budget_exceeded',
                  message: 'The tenant storage budget is exhausted',
                },
              },
              { status: 413 }
            );
          }
          if (url.pathname.endsWith('/advance-lease')) {
            return Response.json(
              { error: { code: 'session_not_found', message: 'missing' } },
              { status: 404 }
            );
          }
          return new Response('route not modeled', { status: 501 });
        },
      } as unknown as Fetcher;
      instance.env.STS = createTestStsDouble();

      state.storage.kv.put('hosted_precreate_retry_at', 0);
      const registered = await instance.registerSessionFromMetadata(input);
      await precreateStarted;
      // The bind first announces a precreate recovery and then queues behind the in-flight
      // creation. Signal on the second serialized call, which is the bind itself, so the release
      // below cannot race the queue.
      let signalBindQueued!: () => void;
      const bindQueued = new Promise<void>(resolve => {
        signalBindQueued = resolve;
      });
      const creationHost = instance as unknown as {
        runHostedCreation: (work: () => Promise<unknown>) => Promise<unknown>;
      };
      const runHostedCreation = creationHost.runHostedCreation.bind(instance);
      let creationCalls = 0;
      creationHost.runHostedCreation = work => {
        creationCalls += 1;
        if (creationCalls === 2) signalBindQueued();
        return runHostedCreation(work);
      };
      // The sandbox hello starts a bind while the registration's precreate is still in flight.
      const binding = instance.ensureHostedLease({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        incarnationSeq: 1,
      });
      const settledBinding = binding.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error })
      );
      await bindQueued;
      releasePrecreate();
      const settled = await settledBinding;
      if (!settled.ok) throw settled.error;
      const bind = settled.value;
      return {
        registered,
        bind,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
      };
    });

    expect(outcome.registered).toEqual({ success: true });
    expect(outcome.bind).toEqual({ kind: 'not_hosted' });
    expect(outcome.pending).toBeUndefined();
    expect(outcome.refusal).toBe('tenant_budget_exceeded');
    expect(precreates).toBe(1);
  });

  it('keeps the 5s recovery deadline on registration and clears every key after precreate succeeds', async () => {
    const { stub, input } = await hostedRootFixture();
    const { promise: heldPrecreate, resolve: releasePrecreate } = Promise.withResolvers<void>();
    const { promise: precreateStarted, resolve: signalPrecreate } = Promise.withResolvers<void>();

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        signalPrecreate();
        await heldPrecreate;
        return 'created';
      };
      const before = Date.now();
      const registered = await instance.registerSessionFromMetadata(input);
      await precreateStarted;
      const inFlight = {
        alarmAt: await state.storage.getAlarm(),
        recoveryAt: state.storage.kv.get<number>('hosted_precreate_recovery_at'),
        pending: state.storage.kv.get('hosted_precreate_pending'),
        retryAt: state.storage.kv.get('hosted_precreate_retry_at'),
      };
      releasePrecreate();
      await waitFor(() => expect(state.storage.kv.get('hosted_precreate_pending')).toBeUndefined());
      return {
        registered,
        before,
        inFlight,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        retryAt: state.storage.kv.get('hosted_precreate_retry_at'),
        recoveryAt: state.storage.kv.get('hosted_precreate_recovery_at'),
      };
    });

    expect(outcome.registered).toEqual({ success: true });
    expect(outcome.inFlight.pending).toBe(true);
    expect(outcome.inFlight.retryAt).toBeUndefined();
    expect(outcome.inFlight.recoveryAt).toBeGreaterThanOrEqual(outcome.before + 4_500);
    expect(outcome.inFlight.alarmAt).toBe(outcome.inFlight.recoveryAt);
    expect(outcome.pending).toBeUndefined();
    expect(outcome.retryAt).toBeUndefined();
    expect(outcome.recoveryAt).toBeUndefined();
  });

  it('does not stall an early alarm behind a held precreate and runs once the recovery deadline is due', async () => {
    const { stub, input } = await hostedRootFixture();
    const { promise: heldPrecreate, resolve: releasePrecreate } = Promise.withResolvers<void>();
    const { promise: precreateStarted, resolve: signalPrecreate } = Promise.withResolvers<void>();

    const early = await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        signalPrecreate();
        await heldPrecreate;
        return 'created';
      };
      const registered = await instance.registerSessionFromMetadata(input);
      await precreateStarted;
      const recoveryAt = state.storage.kv.get<number>('hosted_precreate_recovery_at');
      // Resolves while the eager attempt is still held: the alarm must not queue behind it.
      await instance.alarm();
      const alarmAt = await state.storage.getAlarm();
      releasePrecreate();
      await waitFor(() => expect(state.storage.kv.get('hosted_precreate_pending')).toBeUndefined());
      return { registered, alarmAt, recoveryAt };
    });

    expect(early.registered).toEqual({ success: true });
    expect(early.alarmAt).toBe(early.recoveryAt);

    const { stub: dueStub, input: dueInput } = await hostedRootFixture();
    const due = await runInDurableObject(dueStub, async (instance, state) => {
      const calls: string[] = [];
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        calls.push('precreate');
        return 'created';
      };
      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
      const registered = await instance.registerSessionFromMetadata(dueInput);
      const pendingAfterRegistration = state.storage.kv.get('hosted_precreate_pending');
      state.storage.kv.delete('hosted_precreate_retry_at');
      state.storage.kv.put('hosted_precreate_recovery_at', Date.now() - 1);
      await instance.alarm();
      return {
        registered,
        pendingAfterRegistration,
        calls,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        recoveryAt: state.storage.kv.get('hosted_precreate_recovery_at'),
      };
    });

    expect(due.registered).toEqual({ success: true });
    expect(due.pendingAfterRegistration).toBe(true);
    expect(due.calls).toEqual(['precreate']);
    expect(due.pending).toBeUndefined();
    expect(due.recoveryAt).toBeUndefined();
  });

  it('recovers a legacy pending registration with no recovery deadline', async () => {
    const { stub, input } = await hostedRootFixture();
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const calls: string[] = [];
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        calls.push('precreate');
        return 'created';
      };
      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
      const registered = await instance.registerSessionFromMetadata(input);
      // A pre-deploy pending row carries neither a retry nor a recovery deadline.
      state.storage.kv.delete('hosted_precreate_retry_at');
      state.storage.kv.delete('hosted_precreate_recovery_at');
      await instance.alarm();
      return {
        registered,
        calls,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        recoveryAt: state.storage.kv.get('hosted_precreate_recovery_at'),
      };
    });

    expect(outcome.registered).toEqual({ success: true });
    expect(outcome.calls).toEqual(['precreate']);
    expect(outcome.pending).toBeUndefined();
    expect(outcome.recoveryAt).toBeUndefined();
  });
});
