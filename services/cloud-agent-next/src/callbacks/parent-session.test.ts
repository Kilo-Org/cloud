import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseChildSessionCallbackPrompt } from '@kilocode/worker-utils/cloud-agent-child-callback';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { createMessageId } from '../session/message-id.js';
import type { Env } from '../types.js';
import { deliverWorkspaceSessionCallback, parentSessionCallbackPrompt } from './parent-session.js';
import { createCallbackQueueConsumer } from './queue-consumer.js';
import type { CallbackJob } from './types.js';

const { getMetadata, assertAccess, queuePrompt, describeWorkspace, findKiloUserPepper } =
  vi.hoisted(() => ({
    getMetadata: vi.fn(),
    assertAccess: vi.fn(),
    queuePrompt: vi.fn(),
    describeWorkspace: vi.fn(),
    findKiloUserPepper: vi.fn(),
  }));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper }));
vi.mock('../control-plane/workspace/workspace-stub.js', () => ({
  getWorkspaceStub: () => ({ describe: describeWorkspace }),
}));
vi.mock('../session/metadata.js', () => ({ fetchSessionMetadata: getMetadata }));
vi.mock('../session-access.js', () => ({ requireCurrentSessionAccess: assertAccess }));
vi.mock('../session/queue-message.js', () => ({ preflightAndQueuePromptMessage: queuePrompt }));

const env = { HYPERDRIVE: { connectionString: 'postgres://callback-test' } } as unknown as Env;
const userId = 'oauth/owner';
const childId = 'workspace_child';
const parentId = 'workspace_parent';
const rootId = 'workspace_12345678-1234-4234-8234-123456789abc';
const targetId = 'workspace_22345678-1234-4234-8234-123456789abc';
const worktreeId = 'worktree_12345678-1234-4234-8234-123456789abc';
let child: SessionMetadata;
let parent: SessionMetadata;
let job: CallbackJob;

beforeEach(() => {
  vi.clearAllMocks();
  child = {
    metadataSchemaVersion: 2,
    identity: { userId, sessionId: childId },
    parentCloudAgentSessionId: parentId,
    auth: { kiloSessionId: 'ses_child' },
    lifecycle: { version: 1, timestamp: 1 },
  };
  parent = {
    ...child,
    identity: { userId, sessionId: parentId },
    auth: { kiloSessionId: 'ses_parent' },
    parentCloudAgentSessionId: undefined,
    allowSubagentSessions: true,
  };
  job = {
    target: { url: 'workspace:new-chat' },
    parentSession: { userId, messageId: createMessageId() },
    payload: {
      sessionId: childId,
      cloudAgentSessionId: childId,
      kiloSessionId: 'ses_child',
      messageId: createMessageId(),
      status: 'completed',
      lastAssistantMessageText: 'Child result',
    },
  };
  getMetadata.mockImplementation(async (_env, owner, sessionId) =>
    owner === userId
      ? sessionId === childId
        ? child
        : sessionId === parentId
          ? parent
          : null
      : null
  );
  assertAccess.mockReset().mockResolvedValue(undefined);
  queuePrompt.mockReset().mockResolvedValue({ delivery: 'queued' });
  findKiloUserPepper.mockReset().mockResolvedValue({ pepper: null, blocked: false });
});

describe('child session callback envelope', () => {
  it('emits the shared child callback envelope', () => {
    expect(parseChildSessionCallbackPrompt(parentSessionCallbackPrompt(job.payload))).toMatchObject(
      {
        version: 1,
        cloudAgentSessionId: childId,
        kiloSessionId: 'ses_child',
        messageId: job.payload.messageId,
        status: 'completed',
        result: 'Child result',
      }
    );
  });
});

describe('workspace session callback delivery', () => {
  beforeEach(() => {
    child.parentCloudAgentSessionId = rootId;
    parent = {
      ...parent,
      identity: { userId, sessionId: rootId },
      workspace: { worktreeId },
    };
    getMetadata.mockImplementation(async (_env, owner, sessionId) =>
      owner === userId
        ? sessionId === childId
          ? child
          : sessionId === rootId
            ? parent
            : sessionId === targetId
              ? {
                  ...parent,
                  identity: { userId, sessionId: targetId },
                  parentCloudAgentSessionId: undefined,
                }
              : null
        : null
    );
    job.target = { url: `workspace:${targetId}` };
    describeWorkspace.mockReset().mockResolvedValue({
      state: 'active',
      authorizationId: '32345678-1234-4234-8234-123456789abc',
      worktreeId,
      organizationId: null,
    });
  });

  it('delivers after the chat that created the workspace was deleted', async () => {
    const target = {
      ...parent,
      identity: { userId, sessionId: targetId },
      parentCloudAgentSessionId: undefined,
    };
    getMetadata.mockImplementation(async (_env, owner, sessionId) =>
      owner !== userId
        ? null
        : sessionId === childId
          ? child
          : sessionId === targetId
            ? target
            : null
    );
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toEqual({ type: 'success' });
    expect(queuePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: targetId }),
      expect.anything(),
      'workspace_session_callback'
    );
  });

  it('delivers to an existing chat while the workspace authority is expired', async () => {
    describeWorkspace.mockResolvedValue({
      state: 'expired',
      authorizationId: '32345678-1234-4234-8234-123456789abc',
      worktreeId,
      organizationId: null,
    });
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toEqual({ type: 'success' });
  });

  it.each(['revoked', 'deleted', 'unestablished'] as const)(
    'does not deliver into a %s workspace',
    async state => {
      describeWorkspace.mockResolvedValue({
        state,
        authorizationId: null,
        worktreeId: state === 'revoked' ? worktreeId : null,
        organizationId: null,
      });
      expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'failed' });
      expect(queuePrompt).not.toHaveBeenCalled();
    }
  );

  it('does not redirect a callback whose target chat was deleted', async () => {
    getMetadata.mockImplementation(async (_env, owner, sessionId) =>
      owner === userId && sessionId === childId ? child : null
    );
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'failed' });
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('preserves gate and structured failure results in the queued parent prompt', async () => {
    job.payload.gateResult = 'fail';
    job.payload.failure = { code: 'workspace_setup_failed', stage: 'pre_dispatch' };
    job.payload.failureStage = 'pre_dispatch';
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toEqual({ type: 'success' });
    const [input] = queuePrompt.mock.calls[0];
    expect(JSON.parse(input.turn.prompt.split('\n')[2])).toMatchObject({
      version: 1,
      status: 'completed',
      gateResult: 'fail',
      failure: job.payload.failure,
      failureStage: 'pre_dispatch',
    });
  });

  it('queues the child result into the addressed chat in the same workspace', async () => {
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toEqual({ type: 'success' });
    const [input, context] = queuePrompt.mock.calls[0];
    expect(input.cloudAgentSessionId).toBe(targetId);
    expect(context).toMatchObject({
      userId,
      prefetchedMetadata: expect.objectContaining({
        identity: expect.objectContaining({ userId }),
      }),
    });
    expect(context.requireRuntimeAuthorization).toBe(true);
    expect(JSON.parse(input.turn.prompt.split('\n')[2])).toMatchObject({
      cloudAgentSessionId: childId,
      callbackSessionId: targetId,
      result: 'Child result',
    });
    expect(assertAccess).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: targetId })
    );
  });

  it('permanently refuses a blocked account without queueing', async () => {
    findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'failed' });
    expect(findKiloUserPepper).toHaveBeenCalledWith('postgres://callback-test', userId);
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('permanently refuses a missing account without queueing', async () => {
    findKiloUserPepper.mockResolvedValue(undefined);
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'failed' });
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('retries when the account lookup is temporarily unavailable', async () => {
    findKiloUserPepper.mockRejectedValue(new Error('synthetic database outage'));
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'retry' });
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('overlaps the target metadata read with workspace resolution and reuses it', async () => {
    const target = {
      ...parent,
      identity: { userId, sessionId: targetId },
      parentCloudAgentSessionId: undefined,
    };
    let targetRequested = false;
    let targetRequestedBeforeWorkspaceDescribe = false;
    let workspaceDescribeStarted = false;
    let resolveTargetMetadata!: (value: SessionMetadata) => void;
    let rejectTargetMetadata!: (error: Error) => void;
    const targetMetadata = new Promise<SessionMetadata>((resolve, reject) => {
      resolveTargetMetadata = resolve;
      rejectTargetMetadata = reject;
    });
    getMetadata.mockImplementation(async (_env, owner, sessionId) => {
      if (owner !== userId) return null;
      if (sessionId === childId) return child;
      if (sessionId === targetId) {
        targetRequested = true;
        // A sequential target-first caller never starts workspace resolution, so fail instead of
        // awaiting a read that only resolves once workspace resolution has begun.
        setTimeout(() => {
          if (!workspaceDescribeStarted) {
            rejectTargetMetadata(
              new Error('Target metadata read did not overlap workspace resolution')
            );
          }
        }, 0);
        return targetMetadata;
      }
      return null;
    });
    describeWorkspace.mockImplementation(async () => {
      workspaceDescribeStarted = true;
      targetRequestedBeforeWorkspaceDescribe = targetRequested;
      resolveTargetMetadata(target);
      return {
        state: 'active',
        authorizationId: '32345678-1234-4234-8234-123456789abc',
        worktreeId,
        organizationId: null,
      };
    });
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toEqual({ type: 'success' });
    expect(targetRequestedBeforeWorkspaceDescribe).toBe(true);
    expect(getMetadata.mock.calls.filter(([, , sessionId]) => sessionId === targetId)).toHaveLength(
      1
    );
    expect(queuePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: targetId }),
      expect.objectContaining({ prefetchedMetadata: target }),
      'workspace_session_callback'
    );
  });

  it('routes the queue job through the workspace session delivery path', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    await createCallbackQueueConsumer(env, { waitUntil: vi.fn() })({
      messages: [{ body: job, attempts: 1, ack, retry }],
    } as unknown as MessageBatch<CallbackJob>);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(queuePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: targetId }),
      expect.anything(),
      'workspace_session_callback'
    );
  });

  it.each(['other workspace', 'other owner'])('rejects a callback to %s', async condition => {
    getMetadata.mockImplementation(async (_env, owner, sessionId) => {
      if (owner !== userId) return null;
      if (sessionId === childId) return child;
      if (sessionId === rootId) return parent;
      if (sessionId !== targetId) return null;
      if (condition === 'other owner')
        return { ...parent, identity: { userId: 'other', sessionId: targetId } };
      return {
        ...parent,
        identity: { userId, sessionId: targetId },
        workspace: {
          worktreeId: condition === 'other workspace' ? 'worktree_other' : worktreeId,
        },
      };
    });
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'failed' });
    expect(queuePrompt).not.toHaveBeenCalled();
  });

  it('delivers a grandchild callback to the child chat that launched it', async () => {
    getMetadata.mockImplementation(async (_env, owner, sessionId) => {
      if (owner !== userId) return null;
      if (sessionId === childId) return child;
      if (sessionId === rootId) return parent;
      return sessionId === targetId
        ? {
            ...parent,
            identity: { userId, sessionId: targetId },
            parentCloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
          }
        : null;
    });
    expect(await deliverWorkspaceSessionCallback(env, job, 1)).toMatchObject({ type: 'success' });
    expect(queuePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: targetId }),
      expect.anything(),
      'workspace_session_callback'
    );
  });
});

describe('callback fallbacks', () => {
  it('keeps HTTP callbacks on the existing HTTP delivery path', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    job.target = { url: 'https://example.com/callback', headers: { 'X-Callback': 'fixture' } };
    delete job.parentSession;
    try {
      await createCallbackQueueConsumer(env, { waitUntil: vi.fn() })({
        messages: [{ body: job, attempts: 1, ack, retry }],
      } as unknown as MessageBatch<CallbackJob>);
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(queuePrompt).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        job.target.url,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'X-Callback': 'fixture',
          }),
        })
      );
      const rawBody = fetchMock.mock.calls[0]?.[1]?.body;
      if (typeof rawBody !== 'string') throw new Error('Expected a JSON callback body');
      expect(JSON.parse(rawBody)).toEqual(job.payload);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('bounds child output and reports omitted answers', () => {
    job.payload.lastAssistantMessageText = 'x'.repeat(20_000);
    expect(JSON.parse(parentSessionCallbackPrompt(job.payload).split('\n')[2])).toMatchObject({
      result: 'x'.repeat(12_000),
      resultTruncated: true,
    });
    delete job.payload.lastAssistantMessageText;
    job.payload.recentActivity = 'Partial activity';
    job.payload.lastAssistantMessageTextTruncation = {
      originalUtf8ByteLength: 200_000,
      retainedUtf8ByteLength: 0,
    };
    expect(JSON.parse(parentSessionCallbackPrompt(job.payload).split('\n')[2])).toMatchObject({
      result: 'Partial activity',
      resultTruncated: true,
    });
  });
});
