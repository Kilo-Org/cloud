/**
 * The C5 sandbox grant through the real Session DO in workerd against the development UTS mint
 * Worker on http://localhost:8800 (`services/uts`: `wrangler dev -c wrangler.dev.jsonc
 * --var UTS_SANDBOX_GRANT_ROUTES:on`) and its local identity store. The store must hold the
 * synthetic accounts below: `GRANT_OWNER` active and a member of `GRANT_ORG`, and `BLOCKED_OWNER`
 * blocked. STS is a stand-in binding for the development stand-in tokens that Worker accepts.
 * Run with `pnpm exec vitest run --config vitest.uts-sandbox-grant.config.ts`.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import {
  sealRuntimeAuthorization,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { openMessages } from '../../src/control-plane/session/messages.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { recordSandboxAttempt, UTS_SANDBOX_GRANT_KEY } from '../../src/uts-sandbox-grant.js';
import {
  isUtsRuntimeHandle,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleExpiresAt,
} from '../../src/runtime-credential-proxy.js';
import { FakeSandboxPeer } from '../integration/helpers/fake-sandbox-peer.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { ProviderAdapter, StopResult } from '../../src/sandbox-control/provider.js';
import { sessionDoName } from '../../src/session-identity.js';
import {
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  installFakeSandboxEnv,
} from '../integration/helpers/fake-credentials.js';
import { FakeWrapper } from '../integration/helpers/fake-wrapper.js';
import { waitFor } from '../integration/wait-for.js';

export const GRANT_OWNER = 'e2e-c5-do-owner';
export const BLOCKED_OWNER = 'e2e-c5-do-blocked';
export const GRANT_ORG = '7c5d0e2e-0000-4000-8000-000000000001';

const sessions = Reflect.get(env, 'SANDBOX_SESSION') as DurableObjectNamespace<SandboxSessionV2>;
const SECRET = 'test-nextauth-secret';
const GATEWAY_SCOPE = 'kilo-gateway:inference';

function b64url(value: string): string {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** The route attempt a test frame is for; the Sandbox DO sends its prepare attempt id. */
const ATTEMPT = { attemptId: 'attempt_1' } as const;

const fence = (allocationId: string) =>
  ({
    plane: 'control',
    allocationId,
    providerInstanceId: 'provider_1',
    connectionId: 'connection_1',
    connectionOrdinal: 1,
    wrapperInstanceId: 'wrapper_1',
  }) as const;

/** The stand-in STS binding of the Cloud Agent workload. */
const sts = {
  async mintTokens(request: MintRequest): Promise<MintResult> {
    return {
      status: 'ok',
      tokens: request.tokens.map(entry => ({
        status: 'issued' as const,
        audience: entry.audience,
        scope: entry.scope,
        token: `uts-dev-sts:cloud-agent-next:${entry.scope}`,
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    };
  },
};

/** Asks UTS directly whether a grant still mints, as the broker would. */
async function utsMints(grantId: string): Promise<number> {
  const response = await fetch(`${UTS_ENDPOINTS.development.issuer}/internal/sandbox-tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer uts-dev-sts:cloud-agent-next:uts:sandbox-token.mint',
    },
    body: JSON.stringify({ grant_id: grantId, scope: GATEWAY_SCOPE }),
  });
  await response.body?.cancel();
  return response.status;
}

/**
 * Makes UTS unreachable for one Session DO, as an outage would: an environment with no issuer
 * answers every UTS call `unavailable` before any request leaves.
 */
async function utsReachable(stub: DurableObjectStub<SandboxSessionV2>, reachable: boolean) {
  await runInDurableObject(stub, instance => {
    Object.assign(instance.env, { ENVIRONMENT: reachable ? 'development' : 'unreachable' });
  });
}

/** Makes `attemptId` the session's current route attempt, as a route prepare does. */
async function becomeCurrent(stub: DurableObjectStub<SandboxSessionV2>, attemptId: string) {
  await runInDurableObject(stub, (_instance, state) =>
    recordSandboxAttempt(state.storage, attemptId)
  );
}

type GrantState = {
  current: { grantId: string | null; allocationId: string } | null;
  retiring: { grantId: string | null }[];
  retryAt: number | null;
};

async function launch(owner = GRANT_OWNER, worktreeId?: string) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const sandboxId = await generateSandboxId(sessionId);
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const authorizationId = crypto.randomUUID();
  const now = Date.now();
  const authorization: RuntimeAuthorization = {
    version: 1,
    id: authorizationId,
    resourceKind: 'cloud-agent-next',
    resourceId: sessionId,
    userId: owner,
    authorizationUserId: owner,
    organizationId: GRANT_ORG,
    issuedAt: new Date(now).toISOString(),
    delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
  };
  const kiloToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(
    JSON.stringify({
      runtimeAuthorization: { id: authorizationId },
      aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
      exp: Math.floor(now / 1000) + 30 * 60,
    })
  )}.sig`;
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    Object.assign(instance.env, {
      NEXTAUTH_SECRET: SECRET,
      ENVIRONMENT: 'development',
      SANDBOX_GRANT_ISSUER: 'uts',
      // The env object is shared by every case; each launch starts on the legacy handle issuer.
      RUNTIME_HANDLE_ISSUER: 'legacy',
      STS: sts,
    });
    instance.sandboxPeerFor = () => peer;
    Reflect.set(instance, 'sandboxPeer', () => peer);
  });
  await expect(
    stub.registerSessionFromMetadata({
      metadata: parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: {
          sessionId,
          userId: owner,
          orgId: GRANT_ORG,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: { kiloSessionId, kilocodeToken: kiloToken },
        agent: { mode: 'code', model: 'test/model' },
        repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
        workspace: {
          branchName: 'kilo/test-branch',
          sandboxId,
          sandboxProvider: 'cloudflare-containers',
          ...(worktreeId === undefined
            ? {}
            : { worktreeId, workspacePath: `/workspace/${worktreeId}` }),
        },
        lifecycle: { version: 1, timestamp: 1 },
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
      runtimeAuthorizationSeal: await sealRuntimeAuthorization(authorization, SECRET),
    })
  ).resolves.toEqual({ success: true });
  // The Sandbox DO's prepare makes its route attempt current; these cases start one directly.
  await becomeCurrent(stub, ATTEMPT.attemptId);
  const state = () =>
    runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
  return { stub, peer, state };
}

/**
 * Registers a #13631 bot runtime: its reservation and lease are stored first, as the launch does,
 * and the registration matches them. UTS runtime handles are selected.
 */
async function userSeal(sessionId: string, authorizationId: string): Promise<string> {
  const now = Date.now();
  return sealRuntimeAuthorization(
    {
      version: 1,
      id: authorizationId,
      resourceKind: 'cloud-agent-next',
      resourceId: sessionId,
      userId: GRANT_OWNER,
      authorizationUserId: GRANT_OWNER,
      organizationId: GRANT_ORG,
      issuedAt: new Date(now).toISOString(),
      delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
      state: 'active',
      bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
      source: { admissionSource: 'user' },
    },
    SECRET
  );
}

type BotRegistration = {
  /** The registration sets the bot runtime flag. */
  flag?: boolean;
  /** The registration carries a user's sealed runtime authorization. */
  seal?: boolean;
  /** What the session stores before it registers. */
  reservation?: 'match' | 'none' | 'mismatch';
  /** The split registration or the create with its initial admission. */
  via?: 'split' | 'initial';
};

async function launchBot({
  flag = true,
  seal = false,
  reservation = 'match',
  via = 'split',
}: BotRegistration = {}) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const sandboxId = await generateSandboxId(sessionId);
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const initialMessageId = `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}AbCdEfGhIjKlMn`;
  const now = Math.floor(Date.now() / 1000);
  const authorizationId = crypto.randomUUID();
  const kiloToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(
    JSON.stringify({
      ...(seal ? { runtimeAuthorization: { id: authorizationId } } : {}),
      aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
      exp: now + 30 * 60,
    })
  )}.sig`;
  const stub = sessions.getByName(sessionDoName(GRANT_OWNER, sessionId));
  const peer = new FakeSandboxPeer();
  let published = 0;
  let initialInput:
    | Parameters<SandboxSessionV2['createSessionWithInitialAdmission']>[0]
    | undefined;
  const registered = await runInDurableObject(stub, async (instance, state) => {
    Object.assign(instance.env, {
      NEXTAUTH_SECRET: SECRET,
      ENVIRONMENT: 'development',
      SANDBOX_GRANT_ISSUER: 'uts',
      RUNTIME_HANDLE_ISSUER: 'uts',
      STS: sts,
      SESSION_INGEST: {
        async createSessionForCloudAgent() {
          published += 1;
          return { status: 'ready', clone: { sessionId: kiloSessionId, copiedItemCount: 0 } };
        },
      },
    });
    instance.sandboxPeerFor = () => peer;
    Reflect.set(instance, 'sandboxPeer', () => peer);
    if (reservation !== 'none')
      await state.storage.put('bot_runtime_reservation', {
        binding: {
          grantId: crypto.randomUUID(),
          subject: GRANT_OWNER,
          target: `installation:${crypto.randomUUID()}`,
          organizationId: GRANT_ORG,
          purpose: 'slack-bot',
        },
        sessionId,
        deadline: now + 86_400,
        kiloSessionId,
        initialMessageId:
          reservation === 'mismatch' ? 'msg_0123456789abAbCdEfGhIjKlMn' : initialMessageId,
        intentFingerprint: 'a'.repeat(64),
      });
    if (reservation !== 'none')
      await state.storage.put('bot_runtime_lease', {
        // UTS names a bot's delegation after its workspace session.
        delegationId: sessionId.slice('workspace_'.length),
        token: kiloToken,
        expiresAt: now + 30 * 60,
        state: 'active',
      });
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: GRANT_OWNER,
        orgId: GRANT_ORG,
        createdOnPlatform: 'slack',
      },
      auth: {
        kiloSessionId,
        kilocodeToken: kiloToken,
        ...(flag ? { botRuntime: true } : {}),
      },
      agent: { mode: 'code', model: 'test/model' },
      repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
      workspace: {
        branchName: 'kilo/test-branch',
        sandboxId,
        sandboxProvider: 'cloudflare-containers',
      },
      initialMessage: { id: initialMessageId, turn: { type: 'prompt', prompt: 'Run' } },
      lifecycle: { version: 1, timestamp: 1 },
    });
    const common = {
      metadata,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
      ...(seal ? { runtimeAuthorizationSeal: await userSeal(sessionId, authorizationId) } : {}),
    };
    initialInput = {
      ...common,
      message: {
        messageId: initialMessageId,
        turn: { type: 'prompt', prompt: 'Run' },
        agent: { mode: 'code', model: 'test/model' },
      },
    };
    if (via === 'initial') return instance.createSessionWithInitialAdmission(initialInput);
    return instance.registerSessionFromMetadata(common, {
      sessionId: kiloSessionId,
      cloudAgentSessionId: sessionId,
      kiloUserId: GRANT_OWNER,
      organizationId: GRANT_ORG,
      createdOnPlatform: 'slack',
    });
  });
  if (initialInput === undefined) throw new Error('expected the create input');
  return { stub, peer, kiloToken, registered, published: () => published, initialInput };
}

/**
 * Admits one session through the real Session DO and Sandbox DO: the sandbox launches and its
 * allocation is reserved; nothing is connected yet.
 */
async function launchThroughSandbox() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const sandboxId = await generateSandboxId(sessionId);
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const secret = Reflect.get(env, 'NEXTAUTH_SECRET') as string;
  const workerUrl = 'https://control.test';
  const launchEnvs: Record<string, string>[] = [];
  const provider: ProviderAdapter = {
    async ensureBillingAdmission() {},
    async create(intent) {
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, { env: launchEnv }) {
      launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal' as StopResult;
    },
    async ensureLeaseAtLeast() {},
    async applyContainedCredentials() {},
    async logs() {
      return '';
    },
  };
  const sandbox = (
    Reflect.get(env, 'SANDBOX_CONTROL') as DurableObjectNamespace<SandboxControlV2>
  ).getByName(sandboxId);
  await runInDurableObject(sandbox, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      WORKER_URL: workerUrl,
      KILOCODE_BACKEND_BASE_URL: workerUrl,
      KILO_OPENROUTER_BASE: workerUrl,
      KILO_SESSION_INGEST_URL: workerUrl,
    });
    Object.assign(instance, { createProviderAdapter: () => provider, provider });
  });

  const now = Date.now();
  const authorizationId = crypto.randomUUID();
  const authorization: RuntimeAuthorization = {
    version: 1,
    id: authorizationId,
    resourceKind: 'cloud-agent-next',
    resourceId: sessionId,
    userId: GRANT_OWNER,
    authorizationUserId: GRANT_OWNER,
    organizationId: GRANT_ORG,
    issuedAt: new Date(now).toISOString(),
    delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
  };
  const kiloToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(
    JSON.stringify({
      runtimeAuthorization: { id: authorizationId },
      aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
      exp: Math.floor(now / 1000) + 30 * 60,
    })
  )}.sig`;
  const session = sessions.getByName(sessionDoName(GRANT_OWNER, sessionId));
  await runInDurableObject(session, instance => {
    Object.assign(instance.env, {
      WORKER_URL: workerUrl,
      ENVIRONMENT: 'development',
      SANDBOX_GRANT_ISSUER: 'uts',
      STS: sts,
    });
  });
  await session.createSessionWithInitialAdmission({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: GRANT_OWNER,
        orgId: GRANT_ORG,
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: { kiloSessionId, kilocodeToken: kiloToken },
      agent: { mode: 'code', model: 'test/model' },
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git', platform: 'github' },
      workspace: { branchName: 'kilo/test-branch', sandboxId, sandboxProvider: 'vercel' },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    message: {
      messageId: `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}${crypto
        .randomUUID()
        .replaceAll('-', '')
        .slice(0, 14)}`,
      turn: { type: 'prompt', prompt: 'hello' },
      agent: { mode: 'code', model: 'test/model' },
    },
    sandboxSelection: {
      provider: 'vercel',
      byoc: { organizationId: GRANT_ORG, credentialId: '22222222-2222-4222-8222-222222222222' },
    },
    runtimeAuthorizationSeal: await sealRuntimeAuthorization(authorization, secret),
  });
  await waitFor(() => expect(launchEnvs).toHaveLength(1));
  const credential = launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnvs[0]?.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');

  return {
    session,
    sandbox,
    sessionId,
    sandboxId,
    allocationId,
    credential,
    authorizationId,
    kiloToken,
  };
}

describe('C5 sandbox grant through the Session DO', () => {
  afterEach(() => vi.restoreAllMocks());

  it('issues at allocation, serves only the gateway from the grant, supersedes, and ends on stop with retry', async () => {
    const { stub, peer, state } = await launch();

    // Allocation admission writes the grant before the handle exists.
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    expect(typeof handle).toBe('string');
    if (typeof handle !== 'string') return;
    const first = (await state())?.current;
    expect(first).toMatchObject({ allocationId: 'alloc_1' });
    if (!first) return;

    // A replay of the same allocation keeps the grant.
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    expect((await state())?.current?.grantId).toBe(first.grantId);

    // The broker's gateway credential is a UTS token minted from that grant.
    peer.runtimeCredentialProxyFence = fence('alloc_1');
    const served = await stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway');
    expect(served && 'token' in served).toBe(true);
    if (!served || !('token' in served)) return;
    const claims = decodeJwt(served.token);
    expect(claims).toMatchObject({
      sub: GRANT_OWNER,
      sid: first.grantId,
      org: GRANT_ORG,
      aud: 'kilo-gateway',
      scope: GATEWAY_SCOPE,
      act: { sub: 'cloud-agent-next' },
      sandbox_grant: true,
    });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(300);

    // A handle presented under another allocation's fence is denied.
    peer.runtimeCredentialProxyFence = fence('alloc_other');
    await expect(
      stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
    ).resolves.toBeNull();

    // A new attempt on a new allocation supersedes the grant; the old one ends at UTS.
    await becomeCurrent(stub, 'attempt_2');
    const second = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_2'), {
      attemptId: 'attempt_2',
    });
    expect(typeof second).toBe('string');
    const superseded = await state();
    expect(superseded?.current?.grantId).not.toBe(first.grantId);
    expect(superseded?.retiring).toEqual([]);
    expect(await utsMints(first.grantId)).toBe(403);
    const secondGrant = superseded?.current?.grantId;
    if (!secondGrant || typeof second !== 'string') return;
    expect(await utsMints(secondGrant)).toBe(200);

    // Workspace stop ends the grant; with UTS unreachable the end stays recorded and the alarm
    // retries it.
    await utsReachable(stub, false);
    await runInDurableObject(stub, async instance => {
      await Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
        1,
        Date.now(),
        'attempt_2',
      ]);
    });
    const pending = await state();
    expect(pending?.current).toBeNull();
    expect(pending?.retiring.map(entry => entry.grantId)).toEqual([secondGrant]);
    expect(await utsMints(secondGrant)).toBe(200);
    const alarmAt = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.getAlarm()
    );
    expect(alarmAt).not.toBeNull();

    await utsReachable(stub, true);
    await runInDurableObject(stub, async (_instance, storage) => {
      await storage.storage.put(UTS_SANDBOX_GRANT_KEY, { ...pending, retryAt: Date.now() });
    });
    await runDurableObjectAlarm(stub);
    const ended = await state();
    expect(ended?.retiring).toEqual([]);
    expect(ended?.retryAt).toBeNull();
    expect(await utsMints(secondGrant)).toBe(403);

    // After the end the gateway credential is denied, never served from the backing token.
    peer.runtimeCredentialProxyFence = fence('alloc_2');
    await expect(
      stub.resolveRuntimeCredentialProxyGrant(second, undefined, 'kilo-gateway')
    ).resolves.toBeNull();
  });

  it('gives a blocked owner a terminal refusal and no handle', async () => {
    const { stub, state } = await launch(BLOCKED_OWNER);
    await expect(stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT)).resolves.toEqual(
      {
        type: 'denied',
        reason: 'issuer_refused',
      }
    );
    expect((await state())?.current ?? null).toBeNull();
  });

  it('ends the grant before deleting the session, and refuses the delete while UTS is unreachable', async () => {
    const { stub, state } = await launch();
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    const grantId = (await state())?.current?.grantId;
    expect(grantId).toBeDefined();
    if (!grantId) return;

    await utsReachable(stub, false);
    // Inside the DO, so the refused delete's rejection is handled where it is raised.
    await runInDurableObject(stub, async instance => {
      await expect(instance.deleteSession()).rejects.toThrow('Sandbox grant end unavailable');
    });
    expect(await utsMints(grantId)).toBe(200);

    await utsReachable(stub, true);
    await stub.deleteSession();
    expect(await utsMints(grantId)).toBe(403);
  });

  it('reaches the writer from the accepted admission route at the launched allocation', async () => {
    // No direct call: admission launches the sandbox, the wrapper connects for the allocation the
    // Sandbox DO reserved, and its `session.prepare` asks the Session DO for the handle.
    const {
      session,
      sandbox,
      sessionId,
      sandboxId,
      allocationId,
      credential,
      authorizationId,
      kiloToken,
    } = await launchThroughSandbox();

    // Before the wrapper connects, nothing is granted.
    const before = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(before?.current ?? null).toBeNull();

    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_c5', allocationId });
    const prepare = await wrapper.next();
    expect(prepare?.type).toBe('session.prepare');
    if (prepare?.type !== 'session.prepare') return;
    expect(prepare.credentials.proxy?.handle).toEqual(expect.any(String));

    const granted = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(granted?.current).toMatchObject({ allocationId, authorizationId });
    const grantId = granted?.current?.grantId;
    if (!grantId) return;
    expect(await utsMints(grantId)).toBe(200);
    // The handle the wrapper got carries no backing bearer: it is not the grant or a UTS token.
    expect(JSON.stringify(prepare.credentials)).not.toContain(grantId);
    expect(JSON.stringify(prepare.credentials)).not.toContain(kiloToken);

    // A stop retires this attempt; newer queued work still ends the stopped allocation's grant.
    const sandboxStatus = await sandbox.status({ sessionId });
    const attemptId =
      sandboxStatus.view.state === 'unknown' ? undefined : sandboxStatus.view.attemptId;
    expect(attemptId).toEqual(expect.any(String));
    if (attemptId === undefined) return;
    await runInDurableObject(session, async instance => {
      expect(openMessages(Reflect.get(instance, 'messages'))).not.toEqual([]);
      await Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [1, 0, attemptId]),
      ]);
    });
    const stopped = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(stopped?.current).toBeNull();
    expect(await utsMints(grantId)).toBe(403);

    // A late frame of the stopped attempt on the same shared allocation and connection is refused,
    // although a newer message is queued, and reserves nothing.
    const sharedFence = {
      plane: 'control',
      allocationId,
      providerInstanceId: 'provider_shared',
      connectionId: 'connection_shared',
      connectionOrdinal: 1,
      wrapperInstanceId: 'wr_c5',
    } as const;
    await expect(
      session.issueRuntimeCredentialProxyGrant(sharedFence, { attemptId })
    ).resolves.toBeNull();
    const refused = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<GrantState & { generation: number }>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(refused?.current).toBeNull();
    expect(refused?.generation).toBe(1);

    // A legitimate newer attempt on that same allocation and connection, once its prepare makes
    // it current, gets a grant.
    await becomeCurrent(session, `${attemptId}_newer`);
    const newer = await session.issueRuntimeCredentialProxyGrant(sharedFence, {
      attemptId: `${attemptId}_newer`,
    });
    expect(typeof newer).toBe('string');
    const admitted = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(admitted?.current).toMatchObject({ allocationId });
    const newerGrant = admitted?.current?.grantId;
    expect(newerGrant ? await utsMints(newerGrant) : null).toBe(200);
  });

  it('ends a grant whose issue was in flight when the stop came', async () => {
    const { stub, state } = await launch();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    // A binding of its own, so no token cached by an earlier case skips the gate.
    const gated = { gate: held as Promise<void> | null, mintTokens: sts.mintTokens };
    gated.mintTokens = async request => {
      if (gated.gate !== null) await gated.gate;
      return sts.mintTokens(request);
    };
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env, { STS: gated });
    });
    const issued = stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    // The reservation is stored before UTS is asked.
    await waitFor(async () => expect((await state())?.current).toMatchObject({ grantId: null }));
    const stopped = runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
            1,
            Date.now(),
            ATTEMPT.attemptId,
          ]),
      ])
    );
    gated.gate = null;
    release();
    await issued;
    await stopped;
    const after = await state();
    expect(after?.current).toBeNull();
    expect(after?.retiring).toEqual([]);
  });

  it('ends the grant before a worktree delete, and refuses it while UTS is unreachable', async () => {
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const { stub, state } = await launch(GRANT_OWNER, worktreeId);
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    const grantId = (await state())?.current?.grantId;
    expect(grantId).toEqual(expect.any(String));
    if (!grantId) return;

    await utsReachable(stub, false);
    await runInDurableObject(stub, async instance => {
      await expect(instance.finishWorktreeDeletion(worktreeId)).rejects.toThrow(
        'Sandbox grant end unavailable'
      );
    });
    expect(await utsMints(grantId)).toBe(200);

    await utsReachable(stub, true);
    await stub.finishWorktreeDeletion(worktreeId);
    expect(await utsMints(grantId)).toBe(403);
  });

  it('issues a UTS runtime handle that names the reserved key, and serves the gateway through it', async () => {
    const { stub, peer, state } = await launch();
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env, { RUNTIME_HANDLE_ISSUER: 'uts' });
    });
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    expect(typeof handle).toBe('string');
    if (typeof handle !== 'string') return;
    const current = (await state())?.current;
    expect(current?.grantId).toEqual(expect.any(String));
    expect(decodeJwt(handle)).toMatchObject({
      sandboxSessionKey: expect.stringMatching(/:0$/),
    });

    peer.runtimeCredentialProxyFence = fence('alloc_1');
    const served = await stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway');
    expect(served && 'token' in served ? decodeJwt(served.token).sid : null).toBe(current?.grantId);

    // The Sandbox DO's ready-route refresh reissues through the same call; it names the same key.
    const refreshed = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    expect(typeof refreshed === 'string' ? decodeJwt(refreshed).sandboxSessionKey : null).toBe(
      decodeJwt(handle).sandboxSessionKey
    );

    // Once the stop retires the key, a reissue for it is refused and never retried.
    await runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
            1,
            Date.now(),
            ATTEMPT.attemptId,
          ]),
      ])
    );
    peer.runtimeCredentialProxyFence = fence('alloc_1');
    await expect(
      stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
    ).resolves.toBeNull();
  });

  it('keeps an end the issuer refuses queued, and retires the key once UTS answers 204', async () => {
    const { stub, state } = await launch();
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    const grantId = (await state())?.current?.grantId;
    expect(grantId).toEqual(expect.any(String));
    if (!grantId) return;

    // A caller UTS refuses (another workload) gets 403 insufficient_scope on the end.
    const refused = {
      mintTokens: async (request: MintRequest): Promise<MintResult> => {
        const minted = await sts.mintTokens(request);
        return minted.status !== 'ok'
          ? minted
          : {
              ...minted,
              tokens: minted.tokens.map(token =>
                token.status === 'issued'
                  ? { ...token, token: token.token.replace('cloud-agent-next', 'web') }
                  : token
              ),
            };
      },
    };
    await runInDurableObject(stub, instance => {
      Object.assign(instance.env, { STS: refused });
    });
    await runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
            1,
            Date.now(),
            ATTEMPT.attemptId,
          ]),
      ])
    );
    const pending = await state();
    expect(pending?.retiring).toHaveLength(1);
    expect(await utsMints(grantId)).toBe(200);

    await runInDurableObject(stub, async (instance, storage) => {
      Object.assign(instance.env, { STS: { mintTokens: sts.mintTokens } });
      await storage.storage.put(UTS_SANDBOX_GRANT_KEY, { ...pending, retryAt: Date.now() });
    });
    await runDurableObjectAlarm(stub);
    expect((await state())?.retiring).toEqual([]);
    expect(await utsMints(grantId)).toBe(403);
  });

  it('reserves nothing for a call that a stop settled ahead of', async () => {
    const { stub } = await launch();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    // Inside the object, in this order: hold the queue, queue the stop behind it, start the call.
    const issued = await runInDurableObject(stub, async instance => {
      const enqueue = (work: () => Promise<unknown>) =>
        Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [work]);
      const blocked = enqueue(() => held);
      const stopped = enqueue(() =>
        Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
          1,
          Date.now(),
          ATTEMPT.attemptId,
        ])
      );
      const call = instance.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
      release();
      await blocked;
      await stopped;
      return await call;
    });
    expect(issued).toBeNull();
    const after = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<{ generation: number; current: unknown; retiring: unknown[] }>(
        UTS_SANDBOX_GRANT_KEY
      )
    );
    expect(after?.generation ?? 0).toBe(0);
    expect(after?.current ?? null).toBeNull();
    expect(after?.retiring ?? []).toEqual([]);
  });

  it('reserves nothing for a stale frame of the stopped allocation that arrives after the stop', async () => {
    const { stub, state } = await launch();
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    await runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
            1,
            Date.now(),
            ATTEMPT.attemptId,
          ]),
      ])
    );
    const stopped = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<{ generation: number }>(UTS_SANDBOX_GRANT_KEY)
    );
    await expect(
      stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT)
    ).resolves.toBeNull();
    const after = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<{ generation: number }>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(after?.generation).toBe(stopped?.generation);
    expect((await state())?.current).toBeNull();
  });

  it('reads the fence first and mints one gateway token per request', async () => {
    const { stub, peer } = await launch();
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    if (typeof handle !== 'string') throw new Error('expected a handle');
    peer.runtimeCredentialProxyFence = fence('alloc_1');
    const order: string[] = [];
    const readFence = peer.getRuntimeCredentialProxyFence.bind(peer);
    peer.getRuntimeCredentialProxyFence = async (...args) => {
      order.push('fence');
      return readFence(...args);
    };
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/internal/sandbox-tokens')) order.push('mint');
      return realFetch(input, init);
    });
    try {
      // Another allocation's fence is refused before any mint.
      peer.runtimeCredentialProxyFence = fence('alloc_other');
      await expect(
        stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
      ).resolves.toBeNull();
      expect(order).toEqual(['fence']);

      order.length = 0;
      peer.runtimeCredentialProxyFence = fence('alloc_1');
      const served = await stub.resolveRuntimeCredentialProxyGrant(
        handle,
        undefined,
        'kilo-gateway'
      );
      expect(served && 'token' in served).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
    expect(order[0]).toBe('fence');
    expect(order.filter(step => step === 'mint')).toHaveLength(1);
  });

  it('reserves nothing for an in-flight call when a stop settles before its attempt is named', async () => {
    const { stub, state } = await launch();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const issued = await runInDurableObject(stub, async instance => {
      const enqueue = (work: () => Promise<unknown>) =>
        Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [work]);
      const blocked = enqueue(() => held);
      // The stop's status settles with no attempt id, as before its notification arrives.
      const stopped = enqueue(() =>
        Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [1, Date.now()])
      );
      const call = instance.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
      release();
      await blocked;
      await stopped;
      return await call;
    });
    expect(issued).toBeNull();
    expect((await state())?.current ?? null).toBeNull();
  });

  it('admits no attempt that is not current, however many attempts stopped since', async () => {
    const { stub, state } = await launch();
    const stop = (epoch: number, attemptId: string) =>
      runInDurableObject(stub, instance =>
        Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
          () =>
            Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
              epoch,
              Date.now(),
              attemptId,
            ]),
        ])
      );
    await stop(1, ATTEMPT.attemptId);
    for (let attempt = 2; attempt <= 9; attempt += 1) {
      await becomeCurrent(stub, `attempt_${attempt}`);
      await stop(attempt, `attempt_${attempt}`);
    }
    const posts: string[] = [];
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      posts.push(input instanceof Request ? input.url : String(input));
      return realFetch(input, init);
    });
    try {
      await expect(
        stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT)
      ).resolves.toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(posts.filter(url => url.includes('/internal/sandbox-grants'))).toEqual([]);
    expect((await state())?.current ?? null).toBeNull();
  });

  it('returns no credential when the allocation changes while the mint is in flight', async () => {
    const { stub, peer } = await launch();
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    if (typeof handle !== 'string') throw new Error('expected a handle');
    peer.runtimeCredentialProxyFence = fence('alloc_1');
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: minting, resolve: started } = Promise.withResolvers<void>();
    let mints = 0;
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/internal/sandbox-tokens')) {
        mints += 1;
        const answer = await realFetch(input, init);
        started();
        await held;
        return answer;
      }
      return realFetch(input, init);
    });
    try {
      const resolving = stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway');
      await minting;
      peer.runtimeCredentialProxyFence = fence('alloc_other');
      release();
      await expect(resolving).resolves.toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(mints).toBe(1);
  });

  it('closes the stopped attempt and its grant in one write, and a replay finishes the end', async () => {
    const { stub, state } = await launch();
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    const grantId = (await state())?.current?.grantId;
    if (!grantId) throw new Error('expected a grant');
    // Fault right after the stop's storage write: the end is never sent.
    await runInDurableObject(stub, async instance => {
      Object.defineProperty(instance, 'retireSandboxGrantsNow', {
        value: () => Promise.reject(new Error('injected fault')),
        configurable: true,
      });
      await expect(
        Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
          1,
          Date.now(),
          ATTEMPT.attemptId,
        ])
      ).rejects.toThrow('injected fault');
      Reflect.deleteProperty(instance, 'retireSandboxGrantsNow');
    });
    const sealed = await runInDurableObject(stub, async (_instance, storage) => ({
      stop: await storage.storage.get<{ epoch: number }>('control_plane_workspace_stop_state'),
      grant: await storage.storage.get<{ attempt: string | null } & GrantState>(
        UTS_SANDBOX_GRANT_KEY
      ),
    }));
    expect(sealed.stop?.epoch).toBe(1);
    expect(sealed.grant?.attempt).toBeNull();
    expect(sealed.grant?.current).toBeNull();
    expect(sealed.grant?.retiring.map(entry => entry.grantId)).toEqual([grantId]);
    expect(await utsMints(grantId)).toBe(200);

    // The replay of the same epoch finishes the owed end.
    await runInDurableObject(stub, async instance => {
      await Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [
            1,
            Date.now(),
            ATTEMPT.attemptId,
          ]),
      ]);
    });
    expect((await state())?.retiring).toEqual([]);
    expect(await utsMints(grantId)).toBe(403);
  });

  it('makes a restarted attempt current before its prepare, and a delayed stop of the old one leaves it live', async () => {
    const { session, sandbox, sessionId, sandboxId, allocationId, credential } =
      await launchThroughSandbox();
    const first = await FakeWrapper.connect({ sandboxId, credential });
    await first.hello({ wrapperId: 'wr_c5', allocationId });
    const prepared = await first.next();
    if (prepared?.type !== 'session.prepare') throw new Error('expected session.prepare');
    first.send({ type: 'session.ready', sessionId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId })).view.state).toBe('ready')
    );
    const readyView = (await sandbox.status({ sessionId })).view;
    const attemptA = readyView.state === 'unknown' ? undefined : readyView.attemptId;
    if (attemptA === undefined) throw new Error('expected attempt A');
    const grantA = (
      await runInDurableObject(session, (_instance, state) =>
        state.storage.get<GrantState>(UTS_SANDBOX_GRANT_KEY)
      )
    )?.current?.grantId;
    if (!grantA) throw new Error('expected grant A');

    // The wrapper restarts under another id: the Sandbox DO starts attempt B. No record is seeded.
    first.close();
    const restarted = await FakeWrapper.connect({ sandboxId, credential });
    await restarted.hello({ wrapperId: 'wr_c5_restarted', allocationId });
    let frame = await restarted.next();
    while (frame !== undefined && frame?.type !== 'session.prepare') frame = await restarted.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected the restarted prepare');
    expect(frame.credentials.proxy?.handle).toEqual(expect.any(String));
    const restartedView = (await sandbox.status({ sessionId })).view;
    const attemptB = restartedView.state === 'unknown' ? undefined : restartedView.attemptId;
    expect(attemptB).toEqual(expect.any(String));
    expect(attemptB).not.toBe(attemptA);
    const afterRestart = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<{ attempt: string | null } & GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(afterRestart?.attempt).toBe(attemptB);
    expect(afterRestart?.current).toMatchObject({ allocationId, attemptId: attemptB });
    const grantB = afterRestart?.current?.grantId;
    if (!grantB) throw new Error('expected grant B');
    expect(await utsMints(grantB)).toBe(200);

    // A delayed Stop notification for attempt A arrives after B was admitted.
    await session.onWorkspaceStopped({
      stopEpoch: 1,
      requestedAt: Date.now(),
      attemptId: attemptA,
    });
    const afterStop = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<{ attempt: string | null } & GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(afterStop?.attempt).toBe(attemptB);
    expect(afterStop?.current?.grantId).toBe(grantB);
    expect(await utsMints(grantB)).toBe(200);
    expect(await utsMints(grantA)).toBe(403);
  });

  it('fails an unnamed stop closed onto the current attempt and its grant', async () => {
    const { stub, peer, state } = await launch();
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    if (typeof handle !== 'string') throw new Error('expected a handle');
    const grantId = (await state())?.current?.grantId;
    if (!grantId) throw new Error('expected a grant');
    // Settled from status, with no attempt id.
    await runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [1, Date.now()]),
      ])
    );
    const after = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<{ attempt: string | null } & GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(after?.attempt).toBeNull();
    expect(after?.current).toBeNull();
    expect(await utsMints(grantId)).toBe(403);
    // The old attempt mints nothing and reserves no grant.
    peer.runtimeCredentialProxyFence = fence('alloc_1');
    await expect(
      stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
    ).resolves.toBeNull();
    await expect(
      stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT)
    ).resolves.toBeNull();
    expect((await state())?.current ?? null).toBeNull();
  });

  it('mints for a restarted attempt only after its announcement, even on a second reconnect', async () => {
    const { sandbox, sessionId, sandboxId, allocationId, credential } =
      await launchThroughSandbox();
    const first = await FakeWrapper.connect({ sandboxId, credential });
    await first.hello({ wrapperId: 'wr_c5', allocationId });
    if ((await first.next())?.type !== 'session.prepare') throw new Error('expected prepare');
    first.send({ type: 'session.ready', sessionId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId })).view.state).toBe('ready')
    );
    const attemptA = await (async () => {
      const view = (await sandbox.status({ sessionId })).view;
      return view.state === 'unknown' ? undefined : view.attemptId;
    })();

    // Hold the Session DO's announcement handling, and count the mints it is asked for.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const mints: string[] = [];
    const announce = SandboxSessionV2.prototype.onRestartedAttempt;
    const issue = SandboxSessionV2.prototype.issueRuntimeCredentialProxyGrant;
    vi.spyOn(SandboxSessionV2.prototype, 'onRestartedAttempt').mockImplementation(async function (
      this: SandboxSessionV2,
      input
    ) {
      await held;
      return announce.call(this, input);
    });
    vi.spyOn(SandboxSessionV2.prototype, 'issueRuntimeCredentialProxyGrant').mockImplementation(
      async function (this: SandboxSessionV2, fenceArg, issuance) {
        mints.push(issuance?.attemptId ?? 'none');
        return issue.call(this, fenceArg, issuance);
      }
    );

    first.close();
    const restarted = await FakeWrapper.connect({ sandboxId, credential });
    await restarted.hello({ wrapperId: 'wr_c5_restarted', allocationId });
    await waitFor(async () => {
      const view = (await sandbox.status({ sessionId })).view;
      expect(view.state === 'unknown' ? undefined : view.attemptId).not.toBe(attemptA);
    });
    // The replacement wrapper reconnects again; the Sandbox DO dispatches the attempt directly.
    restarted.close();
    const again = await FakeWrapper.connect({ sandboxId, credential });
    await again.hello({ wrapperId: 'wr_c5_restarted', allocationId });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(mints.filter(attempt => attempt !== attemptA)).toEqual([]);

    release();
    let frame = await again.next();
    while (frame !== undefined && frame?.type !== 'session.prepare') frame = await again.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected the restarted prepare');
    expect(frame.credentials.proxy?.handle).toEqual(expect.any(String));
    expect(mints.filter(attempt => attempt !== attemptA).length).toBeGreaterThan(0);
  });

  it('refuses a held announcement once a stop for its attempt settled', async () => {
    const { session, sandbox, sessionId, sandboxId, allocationId, credential } =
      await launchThroughSandbox();
    const first = await FakeWrapper.connect({ sandboxId, credential });
    await first.hello({ wrapperId: 'wr_c5', allocationId });
    if ((await first.next())?.type !== 'session.prepare') throw new Error('expected prepare');
    first.send({ type: 'session.ready', sessionId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId })).view.state).toBe('ready')
    );
    const viewA = (await sandbox.status({ sessionId })).view;
    const attemptA = viewA.state === 'unknown' ? undefined : viewA.attemptId;

    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let announced = 0;
    const announce = SandboxSessionV2.prototype.onRestartedAttempt;
    vi.spyOn(SandboxSessionV2.prototype, 'onRestartedAttempt').mockImplementation(async function (
      this: SandboxSessionV2,
      input
    ) {
      await held;
      try {
        return await announce.call(this, input);
      } finally {
        announced += 1;
      }
    });
    first.close();
    const restarted = await FakeWrapper.connect({ sandboxId, credential });
    await restarted.hello({ wrapperId: 'wr_c5_restarted', allocationId });
    let attemptB: string | undefined;
    await waitFor(async () => {
      const view = (await sandbox.status({ sessionId })).view;
      attemptB = view.state === 'unknown' ? undefined : view.attemptId;
      expect(attemptB).not.toBe(attemptA);
    });
    if (attemptB === undefined) throw new Error('expected attempt B');

    // The user stops the workspace while B's announcement is held: the Sandbox DO retires B and
    // the Session DO settles that Stop, naming B.
    await session.stop();
    await waitFor(async () => {
      const settled = await runInDurableObject(session, instance =>
        Reflect.get(instance, 'workspaceStop')
      );
      expect((settled as { epoch: number }).epoch).toBeGreaterThan(0);
    });
    // Every reservation for B would be a grant POST made under B's admission: record its outcome.
    const forB: unknown[] = [];
    const issue = SandboxSessionV2.prototype.issueRuntimeCredentialProxyGrant;
    vi.spyOn(SandboxSessionV2.prototype, 'issueRuntimeCredentialProxyGrant').mockImplementation(
      async function (this: SandboxSessionV2, fenceArg, issuance) {
        const result = await issue.call(this, fenceArg, issuance);
        if (issuance?.attemptId === attemptB) forB.push(result);
        return result;
      }
    );
    release();
    await waitFor(() => expect(announced).toBe(1));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(forB.filter(result => typeof result === 'string')).toEqual([]);
    const after = await runInDurableObject(session, (_instance, state) =>
      state.storage.get<{ attempt: string | null } & GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(after?.attempt).not.toBe(attemptB);
    const reservedForB = [after?.current, ...(after?.retiring ?? [])].filter(
      binding => (binding as { attemptId?: string } | null | undefined)?.attemptId === attemptB
    );
    expect(reservedForB).toEqual([]);
  });

  it('ends every stored grant on an unnamed stop, whatever attempt it belongs to', async () => {
    const { stub, state } = await launch();
    await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    const grantA = (await state())?.current?.grantId;
    if (!grantA) throw new Error('expected grant A');
    // Attempt B becomes current but has not minted: A's grant is still the stored one.
    await becomeCurrent(stub, 'attempt_b');
    await utsReachable(stub, false);
    await runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'enqueue'), instance, [
        () =>
          Reflect.apply(Reflect.get(instance, 'settleWorkspaceStop'), instance, [1, Date.now()]),
      ])
    );
    const after = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<{ attempt: string | null } & GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(after?.attempt).toBeNull();
    expect(after?.current).toBeNull();
    expect(after?.retiring.map(entry => entry.grantId)).toEqual([grantA]);
    expect(await utsMints(grantA)).toBe(200);

    await utsReachable(stub, true);
    await runInDurableObject(stub, async (_instance, storage) => {
      await storage.storage.put(UTS_SANDBOX_GRANT_KEY, { ...after, retryAt: Date.now() });
    });
    await runDurableObjectAlarm(stub);
    expect((await state())?.retiring).toEqual([]);
    expect(await utsMints(grantA)).toBe(403);
  });

  it('keeps the grant of the route a late-learned stop left current', async () => {
    const { stub, peer, state } = await launch();
    // B is admitted after a workspace Stop the session has not observed yet.
    peer.stopEpoch = 1;
    peer.attemptId = ATTEMPT.attemptId;
    const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
    if (typeof handle !== 'string') throw new Error('expected a handle');
    const grant = (await state())?.current?.grantId;
    if (!grant) throw new Error('expected a grant');

    // The status read reports that Stop and B as the ready route.
    peer.statusViews = [{ state: 'ready', attemptId: ATTEMPT.attemptId }];
    await runInDurableObject(stub, instance =>
      Reflect.apply(Reflect.get(instance, 'readSandboxView'), instance, [
        Reflect.apply(Reflect.get(instance, 'transportPass'), instance, [false]),
      ])
    );
    const after = await runInDurableObject(stub, (_instance, storage) =>
      storage.storage.get<{ attempt: string | null } & GrantState>(UTS_SANDBOX_GRANT_KEY)
    );
    expect(after?.attempt).toBe(ATTEMPT.attemptId);
    expect(after?.current?.grantId).toBe(grant);
    expect(after?.retiring).toEqual([]);

    peer.runtimeCredentialProxyFence = fence('alloc_1');
    const served = await stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway');
    if (!served || !('token' in served)) throw new Error('expected the gateway token');
    expect(decodeJwt(served.token)).toMatchObject({ sid: grant, aud: 'kilo-gateway' });
    expect(await utsMints(grant)).toBe(200);
  });

  describe('with UTS runtime handles selected', () => {
    // The workers share one env: put the default handle issuer back after each case.
    afterEach(() => {
      Object.assign(env, { RUNTIME_HANDLE_ISSUER: 'legacy' });
    });

    it.each(['split'] as const)(
      'serves a reserved bot runtime its lease-backed handle until Stop and Delete (%s)',
      async via => {
        const { stub, peer, kiloToken, registered } = await launchBot({ via });
        expect(registered).toMatchObject({ success: true });
        await becomeCurrent(stub, ATTEMPT.attemptId);
        const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_bot'), ATTEMPT);
        if (typeof handle !== 'string') throw new Error('expected the bot handle');
        expect(isUtsRuntimeHandle(handle)).toBe(false);
        // The bot reserves no sandbox grant.
        const grant = await runInDurableObject(stub, (_instance, state) =>
          state.storage.get(UTS_SANDBOX_GRANT_KEY)
        );
        expect((grant as GrantState | undefined)?.current ?? null).toBeNull();

        // Ingress verifies it, reads its expiry, and the session serves its gateway from the lease.
        const verifierEnv = await runInDurableObject(stub, instance => instance.env);
        expect(await verifyRuntimeCredentialProxyHandle(verifierEnv, handle)).toMatchObject({
          userId: GRANT_OWNER,
        });
        expect(
          await verifyRuntimeCredentialProxyHandleExpiresAt(verifierEnv, handle)
        ).toBeGreaterThan(Date.now());
        peer.runtimeCredentialProxyFence = fence('alloc_bot');
        const served = await stub.resolveRuntimeCredentialProxyGrant(
          handle,
          undefined,
          'kilo-gateway'
        );
        expect(served && 'token' in served ? served.token : null).toBe(kiloToken);
        // A replay at the same fence reuses the handle.
        expect(await stub.issueRuntimeCredentialProxyGrant(fence('alloc_bot'), ATTEMPT)).toBe(
          handle
        );

        // Stop revokes the bot's delegation at UTS; the handle then serves nothing.
        const realFetch = globalThis.fetch;
        const revokes: string[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === `${UTS_ENDPOINTS.development.issuer}/internal/delegations/revoke`) {
            revokes.push(typeof init?.body === 'string' ? init.body : '');
            return new Response(null, { status: 204 });
          }
          return realFetch(input, init);
        });
        await expect(stub.stop()).resolves.not.toHaveProperty('state');
        expect(revokes).toHaveLength(1);
        await expect(
          stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
        ).resolves.toBeNull();
        expect(await stub.issueRuntimeCredentialProxyGrant(fence('alloc_bot'), ATTEMPT)).not.toBe(
          handle
        );
        await expect(stub.deleteSession()).resolves.toBe('deleted');
        await expect(
          stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
        ).resolves.toBeNull();
      }
    );

    it.each([
      { via: 'split', firstStatus: 204 },
      { via: 'split', firstStatus: 503 },
    ] as const)(
      'revokes a reserved bot on Delete with no Stop first ($via; UTS answers $firstStatus first)',
      async ({ via, firstStatus }) => {
        const { stub, peer, kiloToken, registered } = await launchBot({ via });
        expect(registered).toMatchObject({ success: true });
        await becomeCurrent(stub, ATTEMPT.attemptId);
        const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_bot'), ATTEMPT);
        if (typeof handle !== 'string') throw new Error('expected the bot handle');
        peer.runtimeCredentialProxyFence = fence('alloc_bot');
        const served = await stub.resolveRuntimeCredentialProxyGrant(
          handle,
          undefined,
          'kilo-gateway'
        );
        expect(served && 'token' in served ? served.token : null).toBe(kiloToken);
        const delegationId = await runInDurableObject(stub, async (_instance, state) =>
          Reflect.get(
            (await state.storage.get<Record<string, unknown>>('bot_runtime_lease')) ?? {},
            'delegationId'
          )
        );

        const realFetch = globalThis.fetch;
        const revokes: string[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === `${UTS_ENDPOINTS.development.issuer}/internal/delegations/revoke`) {
            revokes.push(typeof init?.body === 'string' ? init.body : '');
            return new Response(null, { status: revokes.length === 1 ? firstStatus : 204 });
          }
          return realFetch(input, init);
        });
        if (firstStatus === 503) {
          await expect(stub.deleteSession()).resolves.toBe('revocation-pending');
        }
        await expect(stub.deleteSession()).resolves.toBe('deleted');
        expect(revokes).toEqual(
          Array.from({ length: firstStatus === 503 ? 2 : 1 }, () =>
            JSON.stringify({ delegation_id: delegationId })
          )
        );
        await expect(
          stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
        ).resolves.toBeNull();
        const left = await runInDurableObject(stub, async (_instance, state) => [
          await state.storage.get('bot_runtime_lease'),
          await state.storage.get('bot_runtime_reservation'),
        ]);
        expect(left).toEqual([undefined, undefined]);
      }
    );

    it.each(
      (
        [
          { case: 'no flag with a user seal', flag: false, seal: true, reservation: 'match' },
          { case: 'no flag and no seal', flag: false, seal: false, reservation: 'match' },
          { case: 'the flag with a user seal', flag: true, seal: true, reservation: 'match' },
          {
            case: 'the flag with no stored reservation',
            flag: true,
            seal: false,
            reservation: 'none',
          },
          {
            case: 'the flag with another reservation',
            flag: true,
            seal: false,
            reservation: 'mismatch',
          },
        ] as const
      ).flatMap(arm => (['split', 'initial'] as const).map(via => ({ ...arm, via })))
    )('refuses a $via registration with $case', async ({ flag, seal, reservation, via }) => {
      const { stub, registered } = await launchBot({ flag, seal, reservation, via });
      expect(registered).toMatchObject({ success: false });
      await expect(
        stub.issueRuntimeCredentialProxyGrant(fence('alloc_bot'), ATTEMPT)
      ).resolves.not.toEqual(expect.any(String));
    });

    it('refuses a properly reserved bot at the create with initial admission, with no effects', async () => {
      const { stub, peer, registered, published } = await launchBot({ via: 'initial' });
      expect(registered).toMatchObject({ success: false });
      expect(published()).toBe(0);
      expect(peer.prepareCalls).toHaveLength(0);
      expect(peer.deliverCalls).toHaveLength(0);
      const stored = await runInDurableObject(stub, async (instance, state) => ({
        metadata: await instance.getMetadata(),
        reservation: await state.storage.get('bot_runtime_reservation'),
        lease: await state.storage.get('bot_runtime_lease'),
      }));
      expect(stored.metadata).toBeNull();
      expect(stored.reservation).toBeDefined();
      expect(stored.lease).toBeDefined();
      await expect(
        stub.issueRuntimeCredentialProxyGrant(fence('alloc_bot'), ATTEMPT)
      ).resolves.not.toEqual(expect.any(String));
    });

    it('refuses a replay of a registered bot through the create with initial admission', async () => {
      const { stub, peer, registered, initialInput } = await launchBot();
      expect(registered).toMatchObject({ success: true });
      const messages = async () => {
        const snapshot = await stub.getSession();
        return 'messages' in snapshot ? snapshot.messages.length : 0;
      };
      const before = await messages();
      await expect(stub.createSessionWithInitialAdmission(initialInput)).resolves.toMatchObject({
        success: false,
      });
      expect(await messages()).toBe(before);
      expect(peer.deliverCalls).toHaveLength(0);
    });

    it('refuses a user runtime a handle without its sandbox grant', async () => {
      const { stub } = await launch();
      await runInDurableObject(stub, instance => {
        Object.assign(instance.env, {
          RUNTIME_HANDLE_ISSUER: 'uts',
          SANDBOX_GRANT_ISSUER: 'legacy',
        });
      });
      try {
        const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
        expect(typeof handle).not.toBe('string');
      } finally {
        await runInDurableObject(stub, instance => {
          Object.assign(instance.env, {
            SANDBOX_GRANT_ISSUER: 'uts',
            RUNTIME_HANDLE_ISSUER: 'legacy',
          });
        });
      }
    });

    it('refuses a user runtime the Worker-signed handle a bot would use', async () => {
      const { stub, peer } = await launch();
      // Minted while Worker-signed handles were selected, then presented once UTS handles are.
      const handle = await stub.issueRuntimeCredentialProxyGrant(fence('alloc_1'), ATTEMPT);
      if (typeof handle !== 'string') throw new Error('expected a handle');
      await runInDurableObject(stub, instance => {
        Object.assign(instance.env, { RUNTIME_HANDLE_ISSUER: 'uts' });
      });
      try {
        // Ingress refuses it: only a handle signed as a bot runtime's verifies with the Worker key.
        const verifierEnv = await runInDurableObject(stub, instance => instance.env);
        expect(await verifyRuntimeCredentialProxyHandle(verifierEnv, handle)).toBeNull();
        expect(await verifyRuntimeCredentialProxyHandleExpiresAt(verifierEnv, handle)).toBeNull();
        peer.runtimeCredentialProxyFence = fence('alloc_1');
        await expect(
          stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-gateway')
        ).resolves.toBeNull();
      } finally {
        await runInDurableObject(stub, instance => {
          Object.assign(instance.env, { RUNTIME_HANDLE_ISSUER: 'legacy' });
        });
      }
    });
  });
});
