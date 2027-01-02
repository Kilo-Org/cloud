import { runInDurableObject, env } from 'cloudflare:test';
import { sealRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import jwt from 'jsonwebtoken';
import { expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { readRoute } from '../../../src/control-plane/sandbox/routes.js';
import { routes } from '../../../src/control-plane/sandbox/sqlite-schema.js';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../../src/persistence/session-metadata.js';
import { RUNTIME_AUTHORIZATION_KEY } from '../../../src/session/runtime-authorization-persistence.js';
import {
  addAcceptedHandleSync,
  digestRuntimeProxyHandle,
  type AcceptedHandleFence,
  type ScopeHandleResolution,
} from '../../../src/control-plane/sandbox/accepted-handles.js';
import { generateSandboxId } from '../../../src/sandbox-id.js';
import { sessionDoName } from '../../../src/session-identity.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';
import {
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  fakeRuntimeProxyOrigin,
  installFakeSandboxEnv,
} from './fake-credentials.js';
import { FakeWrapper } from './fake-wrapper.js';
import { waitFor } from '../wait-for.js';
import { installFakeProvider } from './sandbox-seams.js';

export type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
export type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
export const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;
export const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

export const USER_ID = 'user_123';
export const OTHER_USER_ID = 'user_other';
export const ORG_ID = '11111111-1111-4111-8111-111111111111';
export const WORKER_URL = 'https://control.test';
export const SECRET = (() => {
  if (typeof env.NEXTAUTH_SECRET !== 'string') {
    throw new Error('Expected string NEXTAUTH_SECRET test binding');
  }
  return env.NEXTAUTH_SECRET;
})();

export let sequence = 0;
export function newSessionId(): string {
  sequence += 1;
  return `workspace_${crypto.randomUUID()}`;
}
export function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}
export function messageId(): string {
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

export function metadata(input: {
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

export async function sealedRuntimeAuthorization(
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

export type FakeProvider = { adapter: ProviderAdapter; launchEnvs: Record<string, string>[] };
export function createProvider(): FakeProvider {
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
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

export async function installSandbox(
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

export async function createSession(input: {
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

export function launchIdentity(provider: FakeProvider): {
  credential: string;
  allocationId: string;
} {
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

export type Member = {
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
export async function createSharedScope(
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
    kiloToken: auths[0].token,
    seal: auths[0].seal,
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
    const sessionId = memberIds[index];
    const kiloId = index === 0 ? creatorKiloId : kiloSessionId();
    const stub =
      index === 0
        ? creator
        : await createSession({
            sessionId,
            kiloId,
            sandboxId,
            kiloToken: auths[index].token,
            seal: auths[index].seal,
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
      token: auths[index].token,
    });
  }

  const scopeGrantId = `${worktreeId}:runtime`;
  return { sandbox, provider, wrapper, sandboxId, worktreeId, scopeGrantId, members, origin };
}

export async function currentFence(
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

export async function seedAccepted(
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
export async function reprepare(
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
          get: (target, key): unknown =>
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
export async function acceptedDigests(
  sandbox: DurableObjectStub<SandboxControlV2>
): Promise<string[]> {
  return runInDurableObject(sandbox, (_instance, state) => {
    const store = state.storage.kv.get<Record<string, Array<{ handleDigest: string }>>>(
      'runtime_proxy_accepted_handles'
    );
    return Object.values(store ?? {})
      .flat()
      .map(entry => entry.handleDigest);
  });
}

export async function setAuthorizationState(
  stub: DurableObjectStub<SandboxSessionV2>,
  state: 'revoked' | 'active'
): Promise<void> {
  await runInDurableObject(stub, async instance => {
    const raw = await instance.ctx.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
    if (raw) await instance.ctx.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...raw, state });
  });
}

export function resolveHandle(
  sandbox: DurableObjectStub<SandboxControlV2>,
  handle: string,
  originProof: string | undefined
): Promise<ScopeHandleResolution> {
  return sandbox.resolveScopeHandle({ handle, originProof });
}
