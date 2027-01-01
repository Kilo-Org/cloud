import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import type { BalanceOnlyResult } from '../balance-validation.js';
import type { Env } from '../types.js';
import type { CloudAgentSessionState } from '../persistence/types.js';
import { runWithTraceContext } from '../trace.js';
import { answerWithAdmission } from './answer-admission.js';

const getSandboxSessionStub = vi.hoisted(() => vi.fn());
vi.mock('../sandbox-session/session-stub.js', () => ({ getSandboxSessionStub }));

const assertKiloModelAvailable = vi.hoisted(() => vi.fn());
vi.mock('../model-validation.js', () => ({ assertKiloModelAvailable }));

const renewWorkspaceAuthorityForUserSend = vi.hoisted(() => vi.fn());
const invalidateWorkspaceAuthorityStatus = vi.hoisted(() => vi.fn());
vi.mock('./workspace-authority-renewal.js', () => ({
  renewWorkspaceAuthorityForUserSend,
  invalidateWorkspaceAuthorityStatus,
}));

const createRuntimeAuthorizationMock = vi.hoisted(() =>
  vi.fn(async () => ({
    authorization: { id: 'authorization-2' },
    tokens: {
      'kilo-api': 'runtime-token',
      'kilo-gateway': 'gateway-runtime-token',
      'session-ingest': 'ingest-runtime-token',
    },
  }))
);
const sealRuntimeAuthorizationMock = vi.hoisted(() => vi.fn(async () => 'runtime-seal'));
vi.mock('@kilocode/worker-utils/runtime-authorization', async importOriginal => ({
  ...(await importOriginal<typeof RuntimeAuthorizationModule>()),
  createRuntimeAuthorization: createRuntimeAuthorizationMock,
  sealRuntimeAuthorization: sealRuntimeAuthorizationMock,
}));

const SESSION_ID = 'workspace_12345678-1234-1234-1234-123456789abc';
const USER_ID = 'user_abc';

const metadata: CloudAgentSessionState = {
  metadataSchemaVersion: 2,
  identity: {
    sessionId: SESSION_ID,
    userId: USER_ID,
    orgId: 'org_1',
    createdOnPlatform: 'cloud-agent-web',
  },
  auth: { kilocodeToken: 'stored-token' },
  agent: { mode: 'code', model: 'test/model' },
  lifecycle: { version: 1, timestamp: 1 },
};

// A decodable delegated token so runtime-authorization status is inspected.
const delegatedToken = jwt.sign({ tokenPurpose: 'cloud-agent' }, 'test-secret');
// A user admission token: renewal is eligible when a workspace is present.
const userAdmissionToken = jwt.sign(
  {
    aud: 'cloud-agent-next',
    tokenPurpose: 'human-api',
    runtimeAdmission: {
      source: 'user',
      authorizationUserId: USER_ID,
      authorizationPepper: null,
    },
  },
  'test-secret'
);

const continuationReply = {
  result: 'continuation' as const,
  intent: {
    turn: { type: 'prompt' as const, prompt: 'yes' },
    agent: { mode: 'code', model: 'test/model' },
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

function makeEnv(): Env {
  return {
    HYPERDRIVE: { connectionString: 'postgres://test' },
    NEXTAUTH_SECRET: 'secret',
  } as unknown as Env;
}

function makeStub(overrides: {
  answer?: unknown;
  getMetadata?: ReturnType<typeof vi.fn>;
  getRuntimeAuthorizationStatus?: ReturnType<typeof vi.fn>;
  getMetadataAndRuntimeAuthorizationStatus?: ReturnType<typeof vi.fn>;
  admitAnswerContinuation?: ReturnType<typeof vi.fn>;
  recoverExpiredRuntimeAuthorization?: ReturnType<typeof vi.fn>;
}) {
  const getMetadata = overrides.getMetadata ?? vi.fn().mockResolvedValue(metadata);
  const getRuntimeAuthorizationStatus =
    overrides.getRuntimeAuthorizationStatus ?? vi.fn().mockResolvedValue({ state: 'active' });
  const getMetadataOverride = overrides.getMetadata as unknown as (() => unknown) | undefined;
  const getRuntimeAuthorizationStatusOverride =
    overrides.getRuntimeAuthorizationStatus as unknown as (() => unknown) | undefined;
  const getMetadataAndRuntimeAuthorizationStatus =
    overrides.getMetadataAndRuntimeAuthorizationStatus ??
    vi.fn(async () => {
      const [resolvedMetadata, status] = await Promise.all([
        getMetadataOverride ? getMetadataOverride() : metadata,
        getRuntimeAuthorizationStatusOverride
          ? getRuntimeAuthorizationStatusOverride()
          : { state: 'active' as const },
      ]);
      return { metadata: resolvedMetadata, status };
    });
  const stub = {
    answer: vi.fn().mockResolvedValue(overrides.answer ?? continuationReply),
    getMetadata,
    getRuntimeAuthorizationStatus,
    getMetadataAndRuntimeAuthorizationStatus,
    admitAnswerContinuation: overrides.admitAnswerContinuation ?? vi.fn().mockResolvedValue('sent'),
    recoverExpiredRuntimeAuthorization:
      overrides.recoverExpiredRuntimeAuthorization ??
      vi.fn().mockResolvedValue({ status: 'recovered' }),
    getRuntimeToken: vi.fn(),
  };
  getSandboxSessionStub.mockReturnValue(stub);
  return stub;
}

beforeEach(() => {
  vi.clearAllMocks();
  assertKiloModelAvailable.mockResolvedValue(undefined);
  renewWorkspaceAuthorityForUserSend.mockResolvedValue(undefined);
});

describe('answerWithAdmission continuation preflight', () => {
  it('runs balance concurrently with the single consolidated continuation read', async () => {
    const balanceGate = deferred<BalanceOnlyResult>();
    const combinedGate = deferred<{
      metadata: CloudAgentSessionState;
      status: { state: 'active' };
    }>();
    let beforeContinuationRan = false;
    let balanceStarted = false;
    let combinedStarted = false;
    const stub = makeStub({
      getMetadataAndRuntimeAuthorizationStatus: vi.fn(() => {
        combinedStarted = true;
        return combinedGate.promise;
      }),
    });

    const pending = answerWithAdmission({
      env: makeEnv(),
      userId: USER_ID,
      authToken: delegatedToken,
      cloudAgentSessionId: SESSION_ID,
      reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
      beforeContinuation: async () => {
        beforeContinuationRan = true;
      },
      deps: {
        validatePromptBalance: vi.fn(() => {
          expect(beforeContinuationRan).toBe(true);
          balanceStarted = true;
          return balanceGate.promise;
        }),
      },
    });
    await flushMicrotasks();

    // Balance and the one combined Session DO read overlap.
    expect(balanceStarted).toBe(true);
    expect(combinedStarted).toBe(true);
    expect(stub.getMetadataAndRuntimeAuthorizationStatus).toHaveBeenCalledOnce();

    balanceGate.resolve({ success: true });
    combinedGate.resolve({ metadata, status: { state: 'active' } });

    await expect(pending).resolves.toEqual({ outcome: 'sent' });
    expect(stub.getMetadata).not.toHaveBeenCalled();
    expect(stub.getRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
  });

  it('forwards the ambient request trace carrier to admitAnswerContinuation', async () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const tracestate = 'kilo=test';
    const stub = makeStub({});
    const reply = { action: 'answer' as const, questionId: 'q_1', answers: [['yes']] };

    await runWithTraceContext({ traceparent, tracestate, traceId: '4'.repeat(32) }, () =>
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: delegatedToken,
        cloudAgentSessionId: SESSION_ID,
        reply,
        deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
      })
    );

    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
    expect(stub.admitAnswerContinuation).toHaveBeenCalledWith(
      { sessionId: SESSION_ID, reply, intent: continuationReply.intent },
      { traceparent, tracestate }
    );
  });

  it('reads session metadata once and reuses it across runtime validation and model preflight', async () => {
    const stub = makeStub({});

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: delegatedToken,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
      })
    ).resolves.toEqual({ outcome: 'sent' });

    expect(stub.getMetadataAndRuntimeAuthorizationStatus).toHaveBeenCalledTimes(1);
    expect(stub.getMetadata).not.toHaveBeenCalled();
    expect(stub.getRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).toHaveBeenCalledTimes(1);
    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
  });

  it('uses a single getMetadata read when runtime-authorization inspection is not required', async () => {
    const stub = makeStub({});

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: 'fixture',
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
      })
    ).resolves.toEqual({ outcome: 'sent' });

    expect(stub.getMetadata).toHaveBeenCalledTimes(1);
    expect(stub.getMetadataAndRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(stub.getRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
  });

  it('returns balance refusal without awaiting the pending combined read and absorbs its rejection', async () => {
    const combinedGate = deferred<{
      metadata: CloudAgentSessionState;
      status: { state: 'active' };
    }>();
    makeStub({
      getMetadataAndRuntimeAuthorizationStatus: vi.fn(() => combinedGate.promise),
    });

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: delegatedToken,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: {
          validatePromptBalance: vi
            .fn()
            .mockResolvedValue({ success: false, status: 402, message: 'no credits' }),
        },
      })
    ).resolves.toEqual({ outcome: 'balance', status: 402, message: 'no credits' });

    combinedGate.reject(new Error('late metadata failure'));
    await flushMicrotasks();
  });

  it('recovers an expired runtime authorization from the single metadata read', async () => {
    const stub = makeStub({
      getRuntimeAuthorizationStatus: vi.fn().mockResolvedValue({
        state: 'expired',
        id: 'authorization-1',
      }),
    });

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: delegatedToken,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
      })
    ).resolves.toEqual({ outcome: 'sent' });

    expect(stub.getMetadataAndRuntimeAuthorizationStatus).toHaveBeenCalledTimes(1);
    expect(createRuntimeAuthorizationMock).toHaveBeenCalledTimes(1);
    expect(stub.recoverExpiredRuntimeAuthorization).toHaveBeenCalledWith({
      ownerId: USER_ID,
      expectedOldId: 'authorization-1',
      runtimeAuthorizationSeal: 'runtime-seal',
      runtimeToken: 'runtime-token',
      runtimeTokens: {
        'kilo-api': 'runtime-token',
        'kilo-gateway': 'gateway-runtime-token',
        'session-ingest': 'ingest-runtime-token',
      },
    });
    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
  });

  it('overlaps workspace authority renewal with model preflight in Wave B', async () => {
    const renewalGate = deferred<void>();
    const modelGate = deferred<void>();
    let renewalStarted = false;
    let modelStarted = false;
    renewWorkspaceAuthorityForUserSend.mockImplementation(() => {
      renewalStarted = true;
      return renewalGate.promise;
    });
    assertKiloModelAvailable.mockImplementation(() => {
      modelStarted = true;
      return modelGate.promise;
    });
    const stub = makeStub({
      getRuntimeAuthorizationStatus: vi
        .fn()
        .mockResolvedValue({ state: 'active', workspaceSessionId: 'workspace_parent' }),
    });

    const pending = answerWithAdmission({
      env: makeEnv(),
      userId: USER_ID,
      authToken: userAdmissionToken,
      cloudAgentSessionId: SESSION_ID,
      reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
      deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
    });
    await flushMicrotasks();

    expect(renewalStarted).toBe(true);
    expect(modelStarted).toBe(true);

    renewalGate.resolve();
    modelGate.resolve();

    await expect(pending).resolves.toEqual({ outcome: 'sent' });
    expect(renewWorkspaceAuthorityForUserSend).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceSessionId: 'workspace_parent' })
    );
    expect(stub.admitAnswerContinuation).toHaveBeenCalledOnce();
  });

  it('keeps a workspace-authority renewal error ahead of a model validation error', async () => {
    makeStub({
      getRuntimeAuthorizationStatus: vi
        .fn()
        .mockResolvedValue({ state: 'active', workspaceSessionId: 'workspace_parent' }),
    });
    renewWorkspaceAuthorityForUserSend.mockRejectedValue(new Error('renewal failed'));
    assertKiloModelAvailable.mockRejectedValue(new Error('model failed'));

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: userAdmissionToken,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
      })
    ).rejects.toThrow('renewal failed');
  });

  it('returns a balance refusal without recovery writes, model validation, renewal, or admission', async () => {
    const stub = makeStub({});

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: delegatedToken,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: {
          validatePromptBalance: vi
            .fn()
            .mockResolvedValue({ success: false, status: 402, message: 'no credits' }),
        },
      })
    ).resolves.toEqual({ outcome: 'balance', status: 402, message: 'no credits' });

    expect(stub.recoverExpiredRuntimeAuthorization).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSend).not.toHaveBeenCalled();
    expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
  });

  it('keeps missing metadata ahead of a runtime-authorization refusal', async () => {
    const stub = makeStub({
      getMetadata: vi.fn().mockResolvedValue(null),
      getRuntimeAuthorizationStatus: vi.fn().mockResolvedValue({ state: 'revoked' }),
    });

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        authToken: delegatedToken,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
        deps: { validatePromptBalance: vi.fn().mockResolvedValue({ success: true }) },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });

    expect(stub.recoverExpiredRuntimeAuthorization).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSend).not.toHaveBeenCalled();
    expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
  });

  it.each(['sent', 'retry', 'invalid', 'not_found', 'not_connected'] as const)(
    'returns a live %s answer without any continuation preflight',
    async answer => {
      const stub = makeStub({ answer });
      const validatePromptBalance = vi.fn();
      const beforeContinuation = vi.fn();

      await expect(
        answerWithAdmission({
          env: makeEnv(),
          userId: USER_ID,
          authToken: delegatedToken,
          cloudAgentSessionId: SESSION_ID,
          reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
          beforeContinuation,
          deps: { validatePromptBalance },
        })
      ).resolves.toMatchObject({
        outcome:
          answer === 'sent'
            ? 'sent'
            : answer === 'retry'
              ? 'retryable'
              : answer === 'invalid'
                ? 'invalid'
                : answer === 'not_found'
                  ? 'not_found'
                  : 'not_pending',
      });

      expect(beforeContinuation).not.toHaveBeenCalled();
      expect(validatePromptBalance).not.toHaveBeenCalled();
      expect(stub.getMetadata).not.toHaveBeenCalled();
      expect(stub.getRuntimeAuthorizationStatus).not.toHaveBeenCalled();
      expect(stub.getMetadataAndRuntimeAuthorizationStatus).not.toHaveBeenCalled();
      expect(assertKiloModelAvailable).not.toHaveBeenCalled();
      expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
    }
  );

  it('returns unavailable before any preflight RPC when no credential is present', async () => {
    const stub = makeStub({});

    await expect(
      answerWithAdmission({
        env: makeEnv(),
        userId: USER_ID,
        cloudAgentSessionId: SESSION_ID,
        reply: { action: 'answer', questionId: 'q_1', answers: [['yes']] },
      })
    ).resolves.toEqual({ outcome: 'unavailable' });

    expect(stub.getMetadata).not.toHaveBeenCalled();
    expect(stub.getRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(stub.getMetadataAndRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
    expect(stub.admitAnswerContinuation).not.toHaveBeenCalled();
  });
});
