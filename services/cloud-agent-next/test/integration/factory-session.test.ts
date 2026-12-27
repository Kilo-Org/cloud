import {
  createExecutionContext,
  env,
  evictAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { sealRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import { UTS_ENDPOINTS, UTS_FACTORY_WORKFLOW_VERIFY_PATH } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import type { FactoryStopFence } from '../../src/control-plane/factory-stop.js';
import { logger } from '../../src/logger.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { getSandboxSessionStub } from '../../src/sandbox-session/session-stub.js';
import worker from '../../src/server.js';
import {
  COMPUTE_ADMISSION_TIMEOUT_MS,
  CONTROL_PLANE_TIMERS,
} from '../../src/shared/control-plane-timers.js';
import type { Env } from '../../src/types.js';
import { verifyFactoryGrant } from '../../src/v1/factory-workflow.js';
import { requestHash } from '../../src/v1/idempotency.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { createTestStsDouble } from './helpers/session-sync-double.js';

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
  const stub = getSandboxSessionStub({ SANDBOX_SESSION: sessions }, userId, sessionId);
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

async function operation(key: string, intent: unknown) {
  return { grantId, keyHash: await requestHash(key), intentHash: await requestHash(intent) };
}

it('reconciles a Factory follow-up by the same turn ID after admission, eviction and Stop', async () => {
  const { stub, peer, register } = await setup();
  await register();
  await stub.send(message);
  const followup = { ...message, turn: { type: 'prompt' as const, prompt: 'second turn' } };
  const request = await operation('follow-up', followup);
  const first = await stub.claimFactoryMessage(request);
  expect(first).toMatchObject({ type: 'message', admitted: false });
  if (first.type !== 'message') throw new Error('Expected a message claim');
  const input = { ...followup, messageId: first.messageId };
  await Promise.all([stub.send(input), stub.send(input)]);
  expect(peer.deliverCalls.flatMap(call => call.messages).map(turn => turn.messageId)).toEqual([
    message.messageId,
    first.messageId,
  ]);

  await evictAllDurableObjects();
  await attach(stub, peer);
  expect(await stub.claimFactoryMessage(request)).toEqual({ ...first, admitted: true });
  expect(
    await stub.claimFactoryMessage({ ...request, intentHash: await requestHash('changed') })
  ).toEqual({ type: 'conflict' });
  expect(await stub.claimFactoryMessage({ ...request, grantId: crypto.randomUUID() })).toEqual({
    type: 'not_found',
  });

  const stop = await operation('stop', ['stop']);
  expect(await stub.stopFactoryMessages(stop)).toMatchObject({
    type: 'stopped',
    interrupted: true,
  });
  expect(await stub.claimFactoryMessage(request)).toEqual({ ...first, admitted: true });
  expect(await stub.getTurnResult(first.messageId)).toMatchObject({
    result: { status: 'interrupted' },
  });
  const subsequent = await stub.claimFactoryMessage(await operation('new turn', 'new turn'));
  if (subsequent.type !== 'message') throw new Error('Expected a second message claim');
  await stub.send({ ...followup, messageId: subsequent.messageId });
  expect(await stub.stopFactoryMessages(stop)).toMatchObject({
    type: 'stopped',
    interrupted: true,
  });
  expect(await stub.getSession()).toMatchObject({
    messages: expect.arrayContaining([
      expect.objectContaining({ messageId: subsequent.messageId, state: 'accepted' }),
    ]),
  });
  expect(peer.abortCalls).toHaveLength(1);
});

it.each(['answer', 'reject'] as const)(
  'reconciles a Factory question %s with native evidence, not a second prompt',
  async action => {
    const { stub, peer, register, input } = await setup();
    const sandboxId = input.metadata.workspace?.sandboxId;
    const kiloSessionId = input.metadata.auth.kiloSessionId;
    if (!sandboxId || !kiloSessionId) throw new Error('Expected session identity');
    const allocationId = 'fixture-allocation';
    peer.prepareView = {
      state: 'ready',
      attemptId: peer.attemptId,
      container: { provider: 'cloudflare-containers', sandboxId, allocationId },
    };
    await register();
    await stub.send(message);
    const questionId = 'question-1';
    const question = { id: questionId, sessionID: kiloSessionId, questions: [] };
    await stub.onEvents({
      events: [
        { type: 'question.asked', properties: question },
        { type: 'permission.asked', properties: { id: 'permission-1', sessionID: kiloSessionId } },
        {
          type: 'question.asked',
          properties: { ...question, id: 'other-session-question', sessionID: 'another-session' },
        },
      ],
    });
    expect(await stub.getFactoryQuestions(grantId)).toEqual([question]);
    expect(await stub.getFactoryQuestions(crypto.randomUUID())).toBeNull();
    const reply =
      action === 'answer'
        ? { action, questionId, answers: [['continue']] }
        : { action, questionId };
    const request = { operation: await operation('response', reply), reply };
    expect(
      await stub.answerFactoryQuestion({
        ...request,
        reply: { ...reply, questionId: 'permission-1' },
      })
    ).toBe('not_found');
    verify.mockRejectedValueOnce(new Error('Verifier unavailable'));
    expect(await stub.answerFactoryQuestion(request)).toBe('unavailable');
    expect(peer.answerCalls).toHaveLength(0);
    expect(await stub.answerFactoryQuestion(request)).toBe('accepted');
    expect(peer.answerCalls).toMatchObject([
      { reply, factory: { grantId, allocationId, attemptId: peer.attemptId } },
    ]);

    await evictAllDurableObjects();
    await attach(stub, peer);
    expect(await stub.answerFactoryQuestion(request)).toBe('accepted');
    expect(
      await stub.answerFactoryQuestion({
        ...request,
        operation: await operation('different key', reply),
      })
    ).toBe('in_progress');
    expect(peer.answerCalls).toHaveLength(1);
    const resultEvent = {
      type: action === 'answer' ? 'question.replied' : 'question.rejected',
      properties: { requestID: questionId, sessionID: kiloSessionId },
    };
    await stub.onEvents({ events: [resultEvent] });
    await evictAllDurableObjects();
    await attach(stub, peer);
    expect(await stub.getFactoryQuestions(grantId)).toEqual([]);
    expect(await stub.answerFactoryQuestion(request)).toBe('settled');
    expect(
      await stub.answerFactoryQuestion({
        ...request,
        operation: await operation('different key', reply),
      })
    ).toBe('already_settled');
    expect(
      await stub.answerFactoryQuestion({
        ...request,
        operation: await operation('response', 'changed'),
      })
    ).toBe('conflict');
    expect(await stub.getSession()).toMatchObject({
      messages: [{ messageId: message.messageId, state: 'accepted' }],
    });
    expect(peer.answerCalls).toHaveLength(1);
    verify.mockResolvedValue(null);
    expect(await stub.answerFactoryQuestion(request)).toBe('denied');
  }
);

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

type Termination = {
  settled: boolean;
  cleanup: { fence: FactoryStopFence; dueAt: number; attempts: number } | null;
};

function termination(stub: Stub) {
  return runInDurableObject(stub, (_, state) =>
    state.storage.kv.get<Termination>('factory_termination')
  );
}

async function fireStop(stub: Stub, firstAttemptOnly = false) {
  return runInDurableObject(stub, async (instance, state) => {
    const work = state.storage.kv.get<Termination>('factory_termination');
    if (!work?.cleanup) throw new Error('Missing Factory stop');
    const firedAt = Date.now();
    if (firstAttemptOnly && work.cleanup.attempts > 0) return firedAt;
    state.storage.kv.put('factory_termination', {
      ...work,
      cleanup: { ...work.cleanup, dueAt: firedAt },
    });
    await instance.alarm();
    return firedAt;
  });
}

it('rejects a missing, different, or stripped workflow seal', async () => {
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

it.each([false, true])('fences child authority for a Factory grant (%s)', async workflow => {
  const { stub, register, sessionId, authorization } = await setup(workflow);
  await register();
  await runInDurableObject(stub, (_, state) => {
    const metadata = parseSessionMetadata(state.storage.kv.get('session_metadata'));
    const worktreeId = sessionId.replace(/^workspace_/, 'worktree_');
    state.storage.kv.put('session_metadata', {
      ...metadata,
      allowSubagentSessions: true,
      workspace: { ...metadata.workspace, worktreeId, workspacePath: `/workspace/${worktreeId}` },
    });
  });
  await evictAllDurableObjects();
  const seed = await stub.exportWorkspaceAuthoritySeed();
  if (workflow) {
    expect(seed).toBeNull();
  } else {
    expect(seed).toMatchObject({
      metadata: { allowSubagentSessions: true, identity: { sessionId } },
      authorization: { id: authorization.id },
    });
  }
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
  verify.mockRejectedValue(new Error('temporarily unavailable'));
  expect(await stub.getRuntimeToken('kilo-api')).toEqual({ type: 'unavailable' });
  expect(await stub.issueRuntimeCredentialProxyGrant(fence)).toEqual({ type: 'unavailable' });
  expect(await resolve()).toEqual({ type: 'unavailable' });
  const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const response = await worker.fetch(
    new Request('https://worker.example.com/api/runtime-credential-proxy/backend/api/profile', {
      headers: { authorization: `Bearer ${handle}` },
    }),
    env as Env,
    createExecutionContext()
  );
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('1');
  expect(upstream).not.toHaveBeenCalled();
  verify.mockResolvedValue(binding);
  expect(await resolve()).toMatchObject({ token: runtimeTokens['kilo-api'] });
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

it('settles accepted work once and retries the same allocation until the stop is confirmed', async () => {
  const { stub, register, peer, sessionId, input } = await setup();
  const sandboxId = input.metadata.workspace?.sandboxId;
  if (!sandboxId) throw new Error('Missing Sandbox ID');
  const allocationId = crypto.randomUUID();
  peer.prepareView = {
    state: 'ready',
    attemptId: peer.attemptId,
    container: { provider: 'cloudflare-containers', sandboxId, allocationId },
  };
  await register();
  await stub.send(message);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
  const scheduled = await check(stub);
  expect(scheduled?.dueAt).toBeLessThanOrEqual(Date.now() + 30_000);
  expect(
    await runInDurableObject(stub, (_, state) => state.storage.getAlarm())
  ).toBeLessThanOrEqual(scheduled?.dueAt ?? 0);
  const stop = vi
    .spyOn(peer, 'stopFactoryAllocation')
    .mockRejectedValueOnce(new Error('reply lost'))
    .mockResolvedValue('pending');
  const diagnostic = vi.spyOn(logger, 'withFields');
  const release = vi.spyOn(peer, 'release');
  verify.mockResolvedValue(null);
  await fire(stub);
  expect(peer.abortCalls).toEqual([]);
  expect(release).not.toHaveBeenCalled();
  expect(peer.cancelWorkspaceCalls).toEqual([]);
  const settled = await stub.getSession();
  expect(settled).toMatchObject({
    messages: [{ state: 'failed', reason: 'Factory workflow authorization denied' }],
  });
  expect(await check(stub)).toBeUndefined();
  const work = await termination(stub);
  if (!work?.cleanup) throw new Error('Missing Factory stop');
  const fence = {
    grantId,
    sandboxId,
    sessionId,
    allocationId,
    attemptId: peer.attemptId,
    kiloSessionId: input.metadata.auth.kiloSessionId,
    deniedAt: work.cleanup.fence.deniedAt,
  };
  expect(await termination(stub)).toMatchObject({ settled: true, cleanup: { fence } });
  await fireStop(stub, true);
  const denial = { ...fence, grantDenied: true };
  expect(stop).toHaveBeenCalledExactlyOnceWith(denial);
  expect(await termination(stub)).toMatchObject({ cleanup: { fence, attempts: 1 } });
  expect((await termination(stub))?.cleanup?.dueAt).toBeGreaterThan(Date.now());
  await evictAllDurableObjects();
  await attach(stub, peer);
  for (const [step, delay] of [10_000, 20_000, 40_000, 60_000, 60_000].entries()) {
    const firedAt = await fireStop(stub);
    const pending = (await termination(stub))?.cleanup;
    expect(pending).toMatchObject({ fence, attempts: step + 2 });
    expect(pending?.dueAt).toBeGreaterThanOrEqual(firedAt + delay);
    expect(pending?.dueAt).toBeLessThanOrEqual(Date.now() + delay);
  }
  await stub.onOutcome({ sessionId, lastMessageId: message.messageId, status: 'completed' });
  stop.mockResolvedValueOnce('confirmed');
  await fireStop(stub);
  expect(stop.mock.calls).toEqual(Array.from({ length: 7 }, () => [denial]));
  expect(
    diagnostic.mock.calls.filter(
      ([fields]) => fields.diagnosticEvent === 'factory_stop_unconfirmed'
    )
  ).toEqual([
    [expect.objectContaining({ sessionId, sandboxId, allocationId, retryDelayMs: 60_000 })],
  ]);
  expect(await termination(stub)).toMatchObject({ cleanup: null });
  expect(await stub.getSession()).toEqual(settled);
});

it('clears retained Factory stop cleanup and logs a claim mismatch when the allocation is not owned', async () => {
  const { stub, register, peer, sessionId, input } = await setup();
  await register();
  await stub.send(message);
  const stop = vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  const diagnostic = vi.spyOn(logger, 'withFields');
  verify.mockResolvedValue(null);
  await fire(stub);
  await fireStop(stub, true);
  const pending = await termination(stub);
  if (!pending?.cleanup) throw new Error('Missing Factory stop');

  stop.mockResolvedValue('not_owned');
  await fireStop(stub);

  const denial = { ...pending.cleanup.fence, grantDenied: true };
  expect(stop.mock.calls).toEqual([[denial], [denial]]);
  expect(await termination(stub)).toEqual({ ...pending, cleanup: null });
  expect(
    diagnostic.mock.calls.filter(
      ([fields]) => fields.diagnosticEvent === 'factory_stop_claim_mismatch'
    )
  ).toEqual([
    [expect.objectContaining({ sessionId, sandboxId: input.metadata.workspace?.sandboxId })],
  ]);
});

it('clears Factory receipts on deletion but retains the stop alarm even if finalization fails', async () => {
  const { stub, register, peer, input } = await setup();
  await register();
  const operationRequest = await operation('follow-up', message);
  const claim = await stub.claimFactoryMessage(operationRequest);
  if (claim.type !== 'message') throw new Error('Expected a message claim');
  await stub.send({ ...message, messageId: claim.messageId });
  await stub.onEvents({
    events: [
      {
        type: 'question.asked',
        properties: {
          id: 'deletion-question',
          sessionID: input.metadata.auth.kiloSessionId,
          questions: [],
        },
      },
    ],
  });
  const receiptCounts = () =>
    runInDurableObject(stub, (_, state) =>
      ['factory_operation/', 'factory_question/'].map(
        prefix => [...state.storage.kv.list({ prefix })].length
      )
    );
  await expect(receiptCounts()).resolves.toEqual([1, 1]);
  const stop = vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  verify.mockResolvedValue(null);
  await fire(stub);
  await fireStop(stub, true);
  const pending = await termination(stub);
  const cleanup = pending?.cleanup;
  if (!cleanup) throw new Error('Missing Factory stop');
  expect(cleanup.attempts).toBe(1);
  const denial = { ...cleanup.fence, grantDenied: true };
  expect(stop).toHaveBeenCalledExactlyOnceWith(denial);

  await runInDurableObject(stub, async (instance, state) => {
    const getAlarm = vi
      .spyOn(state.storage, 'getAlarm')
      .mockRejectedValueOnce(new Error('offline'));
    expect(await instance.deleteSession()).toBe('deleted');
    expect(getAlarm).toHaveBeenCalledOnce();
    getAlarm.mockRestore();
  });
  await evictAllDurableObjects();
  await attach(stub, peer);
  expect(await stub.getSession()).toEqual({ type: 'session-not-found' });
  await expect(receiptCounts()).resolves.toEqual([0, 0]);
  await expect(stub.claimFactoryMessage(operationRequest)).resolves.toEqual({ type: 'not_found' });
  expect(await termination(stub)).toEqual(pending);
  await runInDurableObject(stub, async (_, state) => {
    expect(await state.storage.getAlarm()).toBe(cleanup.dueAt);
    state.storage.kv.put('factory_termination', {
      ...pending,
      cleanup: { ...cleanup, dueAt: Date.now() },
    });
  });

  stop.mockResolvedValue('confirmed');
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(stop.mock.calls).toEqual([[denial], [denial]]);
  expect(await termination(stub)).toBeUndefined();
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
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
  vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  verify.mockResolvedValue(null);
  expect(
    await stub.answer({
      sessionId,
      reply: { action: 'answer', questionId: 'question-1', answers: [['continue']] },
    })
  ).toBe('not_connected');
  expect(peer.answerCalls).toEqual([]);
  expect(await termination(stub)).toMatchObject({ cleanup: { fence: { sessionId } } });
  const interactions = await runInDurableObject(stub, instance =>
    instance.getPendingInteractions()
  );
  expect(interactions).toEqual({ questions: [], permissions: [] });
  expect(await check(stub)).toBeUndefined();
});

it('drops the rest of a native event batch when an unattended interaction revokes the grant', async () => {
  const { stub, register, peer, sessionId, input } = await setup();
  const kiloSessionId = input.metadata.auth.kiloSessionId;
  if (!kiloSessionId) throw new Error('Missing Kilo session ID');
  await register();
  await stub.send({ ...message, unattendedMode: 'fail' });
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
  vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  verify.mockResolvedValue(null);
  const busy = {
    type: 'session.status',
    properties: { sessionID: kiloSessionId, status: { type: 'busy' } },
  };
  await stub.onEvents({
    events: [
      busy,
      {
        type: 'question.asked',
        properties: { id: 'question-revoked', sessionID: kiloSessionId, questions: [] },
      },
      {
        type: 'permission.asked',
        properties: { id: 'permission-after-revocation', sessionID: kiloSessionId },
      },
      busy,
    ],
  });
  expect(await termination(stub)).toMatchObject({
    settled: true,
    cleanup: { fence: { sessionId } },
  });
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'failed', reason: 'Factory workflow authorization denied' }],
  });
  const snapshot = await runInDurableObject(stub, instance =>
    instance.nativeSnapshot({ kiloSessionId })
  );
  expect(snapshot).toMatchObject({
    sessionStatus: { type: 'idle' },
    questions: [],
    permissions: [],
  });
  expect(peer.answerCalls).toEqual([]);
});

it('fences a preparing route without allowing a delayed ready notification to dispatch', async () => {
  const { stub, register, peer, sessionId } = await setup();
  await register();
  peer.prepareView = peer.view('preparing');
  await stub.send(message);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
  const stop = vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  verify.mockResolvedValue(null);
  await fire(stub);
  expect(await termination(stub)).toMatchObject({
    cleanup: { fence: { sessionId, attemptId: peer.attemptId } },
  });
  peer.prepareView = peer.view('ready');
  await stub.onRoute(peer.prepareView);
  expect(peer.deliverCalls).toEqual([]);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'failed' }] });
  expect(await check(stub)).toBeUndefined();
  await fireStop(stub);
  expect(stop).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId, attemptId: peer.attemptId })
  );
});

it('persists the one outage retry across eviction, then requires a physical stop', async () => {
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
  const stop = vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  await fire(stub);
  const work = await termination(stub);
  if (!work?.cleanup) throw new Error('Missing Factory stop');
  expect(work.cleanup.fence).toMatchObject({ sessionId, attemptId: peer.attemptId });
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'failed', reason: 'Factory workflow authorization could not be verified' }],
  });
  expect(await check(stub)).toBeUndefined();
  await fireStop(stub, true);
  expect(stop).toHaveBeenCalledExactlyOnceWith(work.cleanup.fence);
  stop.mockResolvedValue('confirmed');
  await fireStop(stub);
  expect(stop.mock.calls).toEqual([[work.cleanup.fence], [work.cleanup.fence]]);
  expect(await termination(stub)).toMatchObject({ settled: true, cleanup: null });
});

it('schedules Factory revocation cleanup even with no open turn', async () => {
  const { stub, register, peer, sessionId } = await setup();
  await register();
  const stop = vi.spyOn(peer, 'stopFactoryAllocation').mockResolvedValue('pending');
  verify.mockResolvedValue(null);
  await runInDurableObject(stub, instance => instance['allowFactoryWork']());
  expect(await stub.getSession()).toMatchObject({ messages: [] });
  expect(await termination(stub)).toMatchObject({
    settled: true,
    cleanup: { fence: { sessionId } },
  });
  await fireStop(stub);
  expect(stop).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
});

it('holds queued dispatch on a UTS 503 and resumes only after revalidation', async () => {
  const { stub, register, peer } = await setup();
  await register();
  await runInDurableObject(stub, instance => {
    instance.env.ENVIRONMENT = 'development';
    instance.env.STS = createTestStsDouble();
  });
  const { verifyFactoryGrant: realVerify } = await vi.importActual<{
    verifyFactoryGrant: typeof verifyFactoryGrant;
  }>('../../src/v1/factory-workflow.js');
  verify.mockImplementation(realVerify);
  const uts = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ factory: binding }));
  uts.mockResolvedValueOnce(
    Response.json(
      { error: 'temporarily_unavailable' },
      {
        status: 503,
        headers: { 'Retry-After': '1' },
      }
    )
  );
  await stub.send(message);
  expect(uts).toHaveBeenCalledExactlyOnceWith(
    `${UTS_ENDPOINTS.development.issuer}${UTS_FACTORY_WORKFLOW_VERIFY_PATH}`,
    expect.objectContaining({ method: 'POST' })
  );
  expect(peer.prepareCalls).toEqual([]);
  expect(peer.deliverCalls).toEqual([]);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
  expect(await termination(stub)).toBeUndefined();
  expect(await check(stub)).toMatchObject({ retry: true });
  await fire(stub);
  expect(peer.deliverCalls).toHaveLength(1);
  expect(await check(stub)).toMatchObject({ retry: false });
  await stub.stopMessages();
  expect(await check(stub)).toBeUndefined();
});

it.each([
  { utsDelayMs: 2_000, expected: 'allowed' },
  { utsDelayMs: 4_250, expected: 'unavailable' },
])('uses the shared STS and UTS deadline for a $expected Session verification', async input => {
  const { stub, register } = await setup();
  await register();
  const { verifyFactoryGrant: realVerify } = await vi.importActual<{
    verifyFactoryGrant: typeof verifyFactoryGrant;
  }>('../../src/v1/factory-workflow.js');
  verify.mockImplementation(realVerify);

  await runInDurableObject(stub, async instance => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
        return controller.signal;
      });
      instance.env.ENVIRONMENT = 'development';
      const sts = createTestStsDouble();
      instance.env.STS = {
        ...sts,
        async mintTokens(request, proof) {
          await new Promise<void>(resolve => setTimeout(resolve, 3_500));
          return sts.mintTokens(request, proof);
        },
      };
      const uts = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        if (!init?.signal) throw new Error('Missing UTS verification deadline');
        await new Promise<void>(resolve => setTimeout(resolve, input.utsDelayMs));
        init.signal.throwIfAborted();
        return Response.json({ factory: binding });
      });

      const verification = instance['currentFactoryGrant']();
      await vi.advanceTimersByTimeAsync(8_000);
      await expect(verification).resolves.toBe(input.expected);
      expect(uts).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(['ready', 'prepare mismatch', 'status mismatch', 'unavailable'] as const)(
  'reconciles Factory metadata retry on the same attempt: %s',
  async outcome => {
    const { stub, register, peer } = await setup();
    await register();
    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'factory_authorization_unavailable',
    };
    await stub.send(message);
    expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
    expect(peer.deliverCalls).toEqual([]);

    const mismatch = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'invalid_configuration',
    } as const;
    if (outcome === 'status mismatch') {
      peer.statusViews = [mismatch];
    } else if (outcome === 'prepare mismatch' || outcome === 'ready') {
      peer.statusViews = [{ state: 'unknown' }];
      peer.prepareViews = [outcome === 'ready' ? peer.view('ready') : mismatch];
    }

    await runInDurableObject(stub, async (instance, state) => {
      const key = 'factory_delivery_retry';
      const retry = state.storage.kv.get<{ dueAt: number; expiresAt: number }>(key);
      if (retry === undefined) throw new Error('Missing Factory metadata retry');
      const dueAt = Date.now();
      state.storage.kv.put(key, { ...retry, dueAt });
      await instance.alarm();
      if (outcome === 'unavailable') {
        const pending = state.storage.kv.get<{ dueAt: number; expiresAt: number }>(key);
        expect(pending?.expiresAt).toBe(retry.expiresAt);
        expect(pending?.dueAt).toBeGreaterThan(dueAt);
      } else {
        expect(state.storage.kv.get(key)).toBeUndefined();
      }
    });
    expect(peer.prepareCalls).toHaveLength(outcome === 'status mismatch' ? 1 : 2);
    expect(await termination(stub)).toBeUndefined();

    if (outcome === 'ready') {
      expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
      expect(peer.deliverCalls.map(call => call.messages[0]?.messageId)).toEqual([
        message.messageId,
      ]);
    } else {
      expect(peer.deliverCalls).toEqual([]);
      if (outcome === 'unavailable') {
        expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
        await runInDurableObject(stub, async (instance, state) => {
          const now = Date.now();
          state.storage.kv.put('factory_delivery_retry', { dueAt: now, expiresAt: now });
          await instance.alarm();
        });
        expect(peer.prepareCalls).toHaveLength(2);
        expect(await stub.getSession()).toMatchObject({
          messages: [
            { state: 'failed', reason: 'Factory workflow authorization could not be verified' },
          ],
        });
      } else {
        expect(await stub.getSession()).toMatchObject({
          messages: [{ state: 'failed', reason: 'invalid_configuration' }],
        });
      }
    }
  }
);

it.each(['ready', 'unavailable'] as const)(
  'holds the original retry budget while a new prepare attempt is pending, then handles %s',
  async outcome => {
    const { stub, register, peer } = await setup();
    await register();
    peer.deliverResults = ['factory_authorization_unavailable', 'not_ready'];
    await stub.send(message);
    expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
    peer.prepareViews = [peer.view('preparing')];

    await runInDurableObject(stub, async (instance, state) => {
      const key = 'factory_delivery_retry';
      const retry = state.storage.kv.get<{ dueAt: number; expiresAt: number }>(key);
      if (!retry) throw new Error('Missing Factory work retry');
      state.storage.kv.put(key, { ...retry, dueAt: Date.now() });
      await instance.alarm();
      expect(state.storage.kv.get(key)).toMatchObject({ expiresAt: retry.expiresAt });
      const expiredAt = Date.now();
      state.storage.kv.put(key, { dueAt: expiredAt, expiresAt: expiredAt });
      await instance.alarm();
    });
    expect(peer.prepareCalls).toHaveLength(2);
    expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
    expect(await termination(stub)).toBeUndefined();

    peer.prepareView =
      outcome === 'ready'
        ? peer.view('ready')
        : {
            state: 'failed',
            reason: 'factory_authorization_unavailable',
            attemptId: peer.attemptId,
          };
    await stub.onRoute(peer.prepareView);
    if (outcome === 'ready') {
      expect(peer.deliverCalls).toHaveLength(3);
      expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
    } else {
      expect(peer.deliverCalls).toHaveLength(2);
      expect(await stub.getSession()).toMatchObject({
        messages: [
          { state: 'failed', reason: 'Factory workflow authorization could not be verified' },
        ],
      });
    }
  }
);

it('keeps the turn queued when an initial preparing route reports unavailable credentials', async () => {
  const { stub, register, peer } = await setup();
  await register();
  peer.prepareView = peer.view('preparing');
  await stub.send(message);
  peer.prepareView = {
    state: 'failed',
    reason: 'factory_authorization_unavailable',
    attemptId: peer.attemptId,
  };
  await stub.onRoute(peer.prepareView);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
  expect(await termination(stub)).toBeUndefined();
  expect(peer.deliverCalls).toHaveLength(0);
  expect(
    await runInDurableObject(stub, (_, state) => state.storage.kv.get('factory_delivery_retry'))
  ).toMatchObject({ dueAt: expect.any(Number), expiresAt: expect.any(Number) });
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

it('bounds a non-factory sandbox-v1 delivery by the base RPC deadline plus compute admission', async () => {
  const { stub, register, peer } = await setup(false);
  await register();
  const baseDeadlineMs = CONTROL_PLANE_TIMERS.session.sandboxRpcDeadlineMs;
  await runInDurableObject(stub, async instance => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const delivery = Promise.withResolvers<Awaited<ReturnType<FakeSandboxPeer['deliver']>>>();
      peer.deliver = async payload => {
        peer.deliverCalls.push(payload);
        return delivery.promise;
      };
      const sending = instance.send(message);
      for (let index = 0; index < 50 && peer.deliverCalls.length === 0; index += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(peer.deliverCalls).toHaveLength(1);
      let settled = false;
      void sending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(baseDeadlineMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(COMPUTE_ADMISSION_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(sending).resolves.toEqual({ type: 'ok' });
      expect(settled).toBe(true);
      expect(peer.deliverCalls).toHaveLength(1);
      delivery.resolve('sent');
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
});

it('processes a retryable not_ready returned after the admission budget', async () => {
  const { stub, register, peer } = await setup(false);
  await register();
  const baseDeadlineMs = CONTROL_PLANE_TIMERS.session.sandboxRpcDeadlineMs;
  await runInDurableObject(stub, async instance => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const delivery = Promise.withResolvers<Awaited<ReturnType<FakeSandboxPeer['deliver']>>>();
      peer.deliver = async payload => {
        peer.deliverCalls.push(payload);
        return delivery.promise;
      };
      const sending = instance.send(message);
      for (let index = 0; index < 50 && peer.deliverCalls.length === 0; index += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(peer.deliverCalls).toHaveLength(1);
      const preparesBefore = peer.prepareCalls.length;
      let settled = false;
      void sending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await vi.advanceTimersByTimeAsync(baseDeadlineMs);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(COMPUTE_ADMISSION_TIMEOUT_MS - baseDeadlineMs);
      delivery.resolve('not_ready');
      await vi.advanceTimersByTimeAsync(0);
      await expect(sending).resolves.toEqual({ type: 'ok' });
      expect(settled).toBe(true);
      expect(peer.deliverCalls).toHaveLength(1);
      expect(peer.prepareCalls).toHaveLength(preparesBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
});

it.each([false, true])('bounds Sandbox-only delivery outages (expires=%s)', async expires => {
  const { stub, register, peer } = await setup();
  await register();
  peer.deliverResults = ['factory_authorization_unavailable'];
  await stub.send(message);
  expect(peer.deliverCalls).toHaveLength(1);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });

  await evictAllDurableObjects();
  await attach(stub, peer);
  await runInDurableObject(stub, async (instance, state) => {
    const key = 'factory_delivery_retry';
    const retry = state.storage.kv.get<{ dueAt: number; expiresAt: number }>(key);
    if (retry === undefined) throw new Error('Missing Sandbox delivery retry');
    const now = Date.now();
    expect(retry.dueAt).toBeLessThanOrEqual(now + 5_000);
    state.storage.kv.put(key, { dueAt: now, expiresAt: expires ? now : retry.expiresAt });
    await instance.alarm();
    expect(state.storage.kv.get(key)).toBeUndefined();
  });
  expect(peer.prepareCalls).toHaveLength(1);
  expect(peer.deliverCalls.map(call => call.messages[0]?.messageId)).toEqual(
    expires ? [message.messageId] : [message.messageId, message.messageId]
  );
  expect(await stub.getSession()).toMatchObject({
    messages: expires
      ? [{ state: 'failed', reason: 'Factory workflow authorization could not be verified' }]
      : [{ state: 'accepted' }],
  });
});

const computeDeliveryRetryKey = 'factory_compute_delivery_retry';
const authorizationDeliveryRetryKey = 'factory_delivery_retry';

type DeliveryRetry = { dueAt: number; expiresAt: number };

async function fireDeliveryRetry(stub: Stub, key: string, expire = false) {
  return runInDurableObject(stub, async (instance, state) => {
    const retry = state.storage.kv.get<DeliveryRetry>(key);
    if (retry === undefined) throw new Error(`Missing retry: ${key}`);
    const forcedDueAt = Date.now();
    expect(retry.dueAt).toBeLessThanOrEqual(forcedDueAt + 5_000);
    state.storage.kv.put(key, {
      dueAt: forcedDueAt,
      expiresAt: expire ? forcedDueAt : retry.expiresAt,
    });
    await instance.alarm();
    return {
      forcedDueAt,
      expiresAt: retry.expiresAt,
      pending: state.storage.kv.get<DeliveryRetry>(key),
    };
  });
}

it('retries Factory compute admission after eviction and accepts the same message only once', async () => {
  const { stub, register, peer } = await setup();
  await register();
  peer.deliverResults = ['compute_admission_unavailable'];
  await stub.send(message);
  expect(peer.deliverCalls).toHaveLength(1);
  expect(peer.prepareCalls).toHaveLength(1);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
  await stub.send(message);
  expect(peer.deliverCalls).toHaveLength(1);

  await evictAllDurableObjects();
  await attach(stub, peer);
  await fireDeliveryRetry(stub, computeDeliveryRetryKey);
  expect(peer.deliverCalls).toHaveLength(2);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });

  await stub.send(message);
  expect(peer.prepareCalls).toHaveLength(1);
  expect(peer.deliverCalls.map(call => call.messages[0]?.messageId)).toEqual([
    message.messageId,
    message.messageId,
  ]);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] });
  expect(await termination(stub)).toBeUndefined();
});

it('does not expire or rearm a compute retry while a fresh prepare is in flight', async () => {
  const { stub, register, peer } = await setup();
  await register();
  peer.deliverResult = 'compute_admission_unavailable';
  await stub.send(message);
  expect(peer.deliverCalls).toHaveLength(1);

  peer.attemptId = crypto.randomUUID();
  peer.statusViews = [{ state: 'unknown' }];
  peer.prepareView = peer.view('preparing');
  const { expiresAt, pending } = await fireDeliveryRetry(stub, computeDeliveryRetryKey);
  expect(pending?.expiresAt).toBe(expiresAt);
  expect(peer.prepareCalls).toHaveLength(2);

  const expired = await runInDurableObject(stub, (_, state) => {
    const now = Date.now();
    const retry = { dueAt: now, expiresAt: now };
    state.storage.kv.put(computeDeliveryRetryKey, retry);
    return retry;
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await stub.getSession()).toMatchObject({ messages: [{ state: 'queued' }] });
  expect(await stub.getPreparationAttempts()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: peer.attemptId, status: 'running' })])
  );
  await runInDurableObject(stub, async (_, state) => {
    expect(state.storage.kv.get(computeDeliveryRetryKey)).toEqual(expired);
    expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
  });

  peer.prepareView = peer.view('ready');
  await stub.onRoute(peer.prepareView);
  expect(await stub.getPreparationAttempts()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: peer.attemptId, status: 'completed' })])
  );
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'failed', reason: 'compute_admission_unavailable' }],
  });
  expect(await termination(stub)).toBeUndefined();
});

it('fails only queued work when compute remains unavailable after a Sandbox verifier outage', async () => {
  const { stub, register, peer } = await setup();
  const accepted = { ...message, messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMm' };
  await register();
  await stub.send(accepted);
  peer.deliverResults = ['factory_authorization_unavailable'];
  peer.deliverResult = 'compute_admission_unavailable';
  await stub.send(message);
  await fireDeliveryRetry(stub, authorizationDeliveryRetryKey);
  expect(await termination(stub)).toBeUndefined();
  expect(
    await runInDurableObject(stub, (_, state) =>
      state.storage.kv.get(authorizationDeliveryRetryKey)
    )
  ).toBeUndefined();
  const { forcedDueAt, expiresAt, pending } = await fireDeliveryRetry(
    stub,
    computeDeliveryRetryKey
  );
  expect(pending?.dueAt).toBeGreaterThan(forcedDueAt);
  expect(pending?.expiresAt).toBe(expiresAt);
  await fireDeliveryRetry(stub, computeDeliveryRetryKey, true);
  expect(peer.deliverCalls).toHaveLength(4);
  expect(peer.prepareCalls).toHaveLength(1);
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'accepted' }, { state: 'failed', reason: 'compute_admission_unavailable' }],
  });
  expect(await termination(stub)).toBeUndefined();

  peer.deliverResult = 'sent';
  await stub.send({ ...message, messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMp' });
  expect(peer.deliverCalls).toHaveLength(5);
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'accepted' }, { state: 'failed' }, { state: 'accepted' }],
  });
});

it('still uses the fail-closed verifier policy after a compute admission outage', async () => {
  const { stub, register, peer } = await setup();
  await register();
  peer.deliverResults = ['compute_admission_unavailable', 'factory_authorization_unavailable'];
  await stub.send(message);
  await fireDeliveryRetry(stub, computeDeliveryRetryKey);
  expect(await termination(stub)).toBeUndefined();
  await fireDeliveryRetry(stub, authorizationDeliveryRetryKey, true);
  expect(peer.deliverCalls).toHaveLength(2);
  expect(await stub.getSession()).toMatchObject({
    messages: [{ state: 'failed', reason: 'Factory workflow authorization could not be verified' }],
  });
  expect(await termination(stub)).toMatchObject({ settled: true });
});
