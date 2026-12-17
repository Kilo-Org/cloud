import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { sealRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { verifyFactoryGrant } from '../../src/v1/factory-workflow.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';

vi.mock(import('../../src/v1/factory-workflow.js'), async original => ({
  ...(await original()),
  verifyFactoryGrant: vi.fn(),
}));

const verify = vi.mocked(verifyFactoryGrant);
const sessions = Reflect.get(env, 'SANDBOX_SESSION') as DurableObjectNamespace<SandboxSessionV2>;
const secret = 'cloud-agent-integration-test-secret';
const userId = 'factory-owner';
const orgId = crypto.randomUUID();
const grantId = crypto.randomUUID();
const binding = {
  workspaceId: crypto.randomUUID(),
  workflowId: crypto.randomUUID(),
  activationVersion: crypto.randomUUID(),
  repository: 'acme/widgets',
};
const message = {
  messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
  turn: { type: 'prompt' as const, prompt: 'hello' },
  agent: { mode: 'code', model: 'test/model' },
};

beforeEach(() => {
  verify.mockReset().mockResolvedValue(binding);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

async function credentials(resourceId: string, factoryGrantId?: string) {
  const id = crypto.randomUUID();
  const authorization: RuntimeAuthorization = {
    version: 1,
    id,
    resourceKind: 'cloud-agent-next',
    resourceId,
    userId,
    authorizationUserId: userId,
    organizationId: orgId,
    issuedAt: new Date().toISOString(),
    delegationExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null', factoryGrantId },
    source: { admissionSource: factoryGrantId ? 'automation' : 'user' },
  };
  const token = async (audience: string) =>
    (
      await signModernKiloToken({
        userId,
        secret,
        audience,
        pepper: null,
        expiresInSeconds: 1800,
        credentialExchange: false,
        tokenPurpose: 'delegated-workload',
        extra: {
          organizationId: orgId,
          runtimeAuthorization: { id, resourceKind: 'cloud-agent-next', resourceId },
        },
      })
    ).token;
  const runtimeTokens = {
    'kilo-api': await token('kilo-api'),
    'kilo-gateway': await token('kilo-gateway'),
    'session-ingest': await token('session-ingest'),
  };
  return {
    authorization,
    runtimeTokens,
    runtimeAuthorizationSeal: await sealRuntimeAuthorization(authorization, secret),
  };
}

type Stub = DurableObjectStub<SandboxSessionV2>;

async function attach(stub: Stub, peer: FakeSandboxPeer) {
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
    instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
  });
}

async function setup(workflow = true) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  peer.prepareView = peer.view('ready');
  await attach(stub, peer);
  const factoryGrantId = workflow ? grantId : undefined;
  const { authorization, runtimeTokens, runtimeAuthorizationSeal } = await credentials(
    sessionId,
    factoryGrantId
  );
  const worktreeId = `worktree_${crypto.randomUUID()}`;
  const metadata = parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: { userId, orgId, sessionId, createdOnPlatform: 'sandbox-v1' },
    auth: {
      kiloSessionId: 'ses_12345678901234567890123456',
      factoryGrantId,
      kilocodeToken: runtimeTokens['kilo-api'],
      runtimeTokens,
    },
    repository: { type: 'github', repo: 'Acme/Widgets' },
    workspace: {
      sandboxId: await generateSandboxId(sessionId),
      sandboxProvider: 'cloudflare-containers',
      worktreeId,
      workspacePath: `/workspace/${worktreeId}`,
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
  const input = {
    metadata,
    runtimeAuthorizationSeal,
    sandboxSelection: { provider: 'cloudflare-containers' as const },
  };
  const register = async () => {
    expect(await stub.registerSessionFromMetadata(input)).toEqual({ success: true });
  };
  return { stub, peer, sessionId, input, register, authorization, runtimeTokens };
}

function check(stub: Stub) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.kv.get<{ dueAt: number; retry: boolean }>('factory_grant_check')
  );
}

async function fire(stub: Stub) {
  await runInDurableObject(stub, async (instance, state) => {
    const deadline = state.storage.kv.get<{ dueAt: number; retry: boolean }>('factory_grant_check');
    if (!deadline) throw new Error('Missing workflow check');
    state.storage.kv.put('factory_grant_check', { ...deadline, dueAt: Date.now() });
    await instance.alarm();
  });
}

it('rejects a missing, different, or stripped workflow seal and refuses child authority', async () => {
  const { stub, input, register } = await setup();
  const { metadata } = input;
  for (const invalid of [
    { ...input, runtimeAuthorizationSeal: undefined },
    ...[undefined, crypto.randomUUID()].map(factoryGrantId => ({
      ...input,
      metadata: { ...metadata, auth: { ...metadata.auth, factoryGrantId } },
    })),
    { ...input, metadata: { ...metadata, allowSubagentSessions: true } },
    { ...input, metadata: { ...metadata, auth: { ...metadata.auth, runtimeTokens: undefined } } },
  ]) {
    expect(await stub.registerSessionFromMetadata(invalid)).toMatchObject({
      success: false,
      rejectionReason: 'authorization_invalid',
    });
  }
  expect(await stub.getMetadata()).toBeNull();
  await register();
  expect(await stub.exportWorkspaceAuthoritySeed()).toBeNull();
  const other = await credentials(metadata.identity.sessionId, crypto.randomUUID());
  expect(
    await stub.registerSessionFromMetadata({
      ...input,
      runtimeAuthorizationSeal: other.runtimeAuthorizationSeal,
    })
  ).toMatchObject({ success: false, rejectionReason: 'authorization_invalid' });
  await register();
  expect(
    await stub.registerSessionFromMetadata({
      ...input,
      metadata: { ...metadata, auth: { ...metadata.auth, factoryGrantId: crypto.randomUUID() } },
    })
  ).toMatchObject({ success: false, rejectionReason: 'intent_mismatch' });
});

it('revalidates even a reusable credential, redacts metadata and never substitutes a sibling', async () => {
  const { stub, register, peer, runtimeTokens } = await setup();
  await register();
  const auth = parseSessionMetadata(await stub.getMetadata()).auth;
  expect(auth).toEqual({
    kiloSessionId: 'ses_12345678901234567890123456',
    factoryGrantId: grantId,
  });
  const summary = await runInDurableObject(stub, instance => instance.getSessionMetadataSummary());
  expect(summary.metadata?.auth).toEqual(auth);
  expect(await stub.getRuntimeToken('kilo-api')).toBe(runtimeTokens['kilo-api']);
  expect(verify.mock.calls[0]?.[1]).toEqual({ userId, orgId, grantId });
  verify.mockResolvedValue(null);
  expect(await stub.getRuntimeToken('kilo-api', 'return-revoked')).toEqual({ type: 'revoked' });
  verify.mockRejectedValue(new Error('offline'));
  expect(await stub.getRuntimeToken('kilo-gateway', 'return-revoked')).toEqual({
    type: 'unavailable',
  });
  const scope = vi.spyOn(peer, 'resolveScopeHandle');
  const fence = {
    plane: 'control' as const,
    allocationId: 'allocation_1',
    providerInstanceId: 'provider_1',
    connectionId: 'connection_1',
    wrapperInstanceId: 'wrapper_1',
  };
  peer.runtimeCredentialProxyFence = fence;
  verify.mockResolvedValue(binding);
  const handle = await stub.issueRuntimeCredentialProxyGrant(fence);
  if (typeof handle !== 'string') throw new Error('Expected runtime proxy handle');
  const resolve = () => stub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api');
  expect(await resolve()).toMatchObject({
    token: runtimeTokens['kilo-api'],
    organizationId: orgId,
  });
  verify.mockResolvedValue(null);
  expect(await resolve()).toBeNull();
  expect(await stub.issueRuntimeCredentialProxyGrant(fence)).toMatchObject({ type: 'denied' });
  expect(scope).not.toHaveBeenCalled();
});

it('refuses recovery as a user, another grant, or a revoked workflow', async () => {
  const { stub, register, sessionId, authorization, peer } = await setup();
  await register();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.kv.put('runtime_authorization', {
      ...authorization,
      issuedAt: new Date(Date.now() - 30_000).toISOString(),
      delegationExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
  });
  const release = vi.spyOn(peer, 'release');
  const recover = async (grant?: string) => {
    const fresh = await credentials(sessionId, grant);
    return stub.recoverExpiredRuntimeAuthorization({
      ownerId: userId,
      expectedOldId: authorization.id,
      runtimeTokens: fresh.runtimeTokens,
      runtimeToken: fresh.runtimeTokens['kilo-api'],
      runtimeAuthorizationSeal: fresh.runtimeAuthorizationSeal,
    });
  };
  expect(await recover()).toEqual({ status: 'denied' });
  expect(await recover(crypto.randomUUID())).toEqual({ status: 'denied' });
  verify.mockResolvedValueOnce(null);
  expect(await recover(grantId)).toEqual({ status: 'denied' });
  expect(release).not.toHaveBeenCalled();
  expect(await recover(grantId)).toEqual({ status: 'recovered' });
  expect(release).toHaveBeenCalledOnce();
});

it.each(['prepare', 'deliver'])(
  'blocks a changed repository before %s and does not redispatch',
  async phase => {
    const { stub, register, peer } = await setup();
    await register();
    if (phase === 'deliver') verify.mockResolvedValueOnce(binding);
    verify.mockResolvedValue({ ...binding, repository: 'acme/other' });
    await stub.send(message);
    expect(peer.prepareCalls).toHaveLength(phase === 'prepare' ? 0 : 1);
    expect(peer.deliverCalls).toHaveLength(0);
    expect(await stub.getSession()).toMatchObject({
      messages: [{ state: 'failed', reason: 'Factory workflow authorization denied' }],
    });
    expect(await check(stub)).toBeUndefined();
    verify.mockResolvedValue(binding);
    await stub.send(message);
    expect(peer.deliverCalls).toHaveLength(0);
  }
);

it('interrupts accepted work once on revocation even if wrapper abort is unavailable', async () => {
  const { stub, register, peer, sessionId } = await setup();
  await register();
  await stub.send(message);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
  const scheduled = await check(stub);
  expect(scheduled?.dueAt).toBeLessThanOrEqual(Date.now() + 30_000);
  expect(
    await runInDurableObject(stub, (_, state) => state.storage.getAlarm())
  ).toBeLessThanOrEqual(scheduled?.dueAt ?? 0);
  const abort = vi.spyOn(peer, 'abort').mockRejectedValue(new Error('wrapper disconnected'));
  const release = vi.spyOn(peer, 'release');
  verify.mockResolvedValue(null);
  await fire(stub);
  expect(abort).toHaveBeenCalledExactlyOnceWith({ sessionId });
  expect(release).toHaveBeenCalledExactlyOnceWith({ sessionId });
  expect(peer.cancelWorkspaceCalls).toEqual([]);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'failed' }] });
  expect(await check(stub)).toBeUndefined();
  await runInDurableObject(stub, instance => instance.alarm());
  expect(abort).toHaveBeenCalledOnce();
});

it('does not forward a live answer after revocation or extend the deadline on native events', async () => {
  const { stub, register, peer, sessionId, input } = await setup();
  await register();
  await stub.send(message);
  const scheduled = await check(stub);
  await stub.onEvents({
    events: [
      {
        type: 'question.asked',
        properties: {
          id: 'question-1',
          sessionID: input.metadata.auth.kiloSessionId,
          questions: [],
        },
      },
    ],
  });
  expect(await check(stub)).toEqual(scheduled);
  verify.mockResolvedValue(null);
  expect(
    await stub.answer({
      sessionId,
      reply: { action: 'answer', questionId: 'question-1', answers: [['continue']] },
    })
  ).toBe('not_connected');
  expect(peer.answerCalls).toEqual([]);
  expect(peer.abortCalls).toEqual([sessionId]);
  const interactions = await runInDurableObject(stub, instance =>
    instance.getPendingInteractions()
  );
  expect(interactions).toEqual({ questions: [], permissions: [] });
  expect(await check(stub)).toBeUndefined();
});

it('retires a preparing route without allowing a delayed ready notification to dispatch', async () => {
  const { stub, register, peer, sessionId } = await setup();
  await register();
  peer.prepareView = peer.view('preparing');
  await stub.send(message);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
  const release = vi.spyOn(peer, 'release').mockRejectedValue(new Error('offline'));
  verify.mockResolvedValue(null);
  await fire(stub);
  expect(release).toHaveBeenCalledExactlyOnceWith({ sessionId });
  peer.prepareView = peer.view('ready');
  await stub.onRoute(peer.prepareView);
  expect(peer.deliverCalls).toEqual([]);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'failed' }] });
  expect(await check(stub)).toBeUndefined();
});

it('persists the one outage retry across eviction, then aborts without polling idle work', async () => {
  const { stub, register, peer, sessionId } = await setup();
  await register();
  await stub.send(message);
  verify.mockRejectedValue(new Error('verifier unavailable'));
  await fire(stub);
  const retry = await check(stub);
  expect(retry?.retry).toBe(true);
  expect(retry?.dueAt).toBeLessThanOrEqual(Date.now() + 5_000);
  expect(peer.abortCalls).toEqual([]);
  await evictAllDurableObjects();
  await attach(stub, peer);
  expect(await check(stub)).toEqual(retry);
  await fire(stub);
  expect(peer.abortCalls).toEqual([sessionId]);
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'failed', reason: 'Factory workflow authorization could not be verified' }],
  });
  expect(await check(stub)).toBeUndefined();
});

it('holds queued dispatch during a transient outage and resumes only after revalidation', async () => {
  const { stub, register, peer } = await setup();
  await register();
  verify.mockRejectedValueOnce(new Error('transient'));
  await stub.send(message);
  expect(peer.prepareCalls).toEqual([]);
  expect(peer.deliverCalls).toEqual([]);
  expect(await check(stub)).toMatchObject({ retry: true });
  await fire(stub);
  expect(peer.deliverCalls).toHaveLength(1);
  expect(await check(stub)).toMatchObject({ retry: false });
  await stub.stopMessages();
  expect(await check(stub)).toBeUndefined();
});

it('leaves ordinary session credentials and alarm scheduling alone', async () => {
  const { stub, register, runtimeTokens, peer } = await setup(false);
  await register();
  await stub.send(message);
  expect(await stub.getRuntimeToken('kilo-api')).toBe(runtimeTokens['kilo-api']);
  expect(peer.deliverCalls).toHaveLength(1);
  expect(await check(stub)).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
});
