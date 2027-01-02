import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import type { WorkerDb } from '@kilocode/db/client';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { TRPCContext } from '../../types.js';
import type { ControlPlaneSessionMetadataSummary } from '../../control-plane/session/session-do.js';
import type { PreparationAttempt } from '../../shared/protocol.js';
import type * as SelectionModule from '../../sandbox-selection.js';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';

const { access, getPgDb, getSandboxSelectionCapabilities, authorizeBotSession } = vi.hoisted(
  () => ({
    access: vi.fn(),
    getPgDb: vi.fn(),
    getSandboxSelectionCapabilities: vi.fn(),
    authorizeBotSession: vi.fn(),
  })
);
vi.mock('@cloudflare/sandbox', () => ({ getSandbox: vi.fn() }));
vi.mock('../../session-access.js', () => ({ requireCurrentSessionAccess: access }));
vi.mock('../../db/pg.js', () => ({ getPgDb }));
vi.mock('../../bot-work-grant.js', async importOriginal => ({
  ...(await importOriginal<typeof BotWorkGrantModule>()),
  authorizeBotSession,
}));
vi.mock('../../sandbox-selection.js', async importOriginal => ({
  ...(await importOriginal<typeof SelectionModule>()),
  getSandboxSelectionCapabilities,
}));

import type * as BotWorkGrantModule from '../../bot-work-grant.js';
import { router } from '../auth.js';
import { createSessionManagementHandlers } from './session-management.js';
import { parseSessionMetadata } from '../../persistence/session-metadata.js';
import { getSessionAuxiliaryMetadata } from '../../session/session-auxiliary-metadata.js';
import { logger } from '../../logger.js';
import { cloudSessionMetadataSchema } from '@kilocode/cloud-agent-sdk/schemas';

const sessionId = 'workspace_12345678-1234-1234-1234-123456789abc';
const kiloSessionId = 'ses_native';
const userId = 'oauth/user';
const timestamp = '2026-04-29 01:16:12.945+00';
const input = { userId, cloudAgentSessionId: sessionId, kiloSessionId, organizationId: null };

function catalogRow() {
  return {
    createdOnPlatform: 'cloud-agent-web',
    profileId: 'profile-123',
    parentSessionId: 'ses_parent' as string | null,
    cloudAgentSessionScopeId: 'scope-123' as string | null,
    session: {
      platform: 'github' as string | null,
      pr_url: 'https://github.com/acme/repo/pull/7' as string | null,
      pr_number: 7 as number | null,
      pr_link_verified_at: timestamp as string | null,
      updated_at: timestamp,
    },
    pr_url: 'https://github.com/acme/repo/pull/7' as string | null,
    pr_number: 7 as number | null,
    pr_state: 'open' as string | null,
    pr_title: 'Verified pull request',
    pr_head_sha: 'abc123',
    pr_observations: null as unknown,
    pr_last_synced_at: timestamp as string | null,
    pr_review_decision: 'approved' as string | null,
    review_decision_pending: false,
    pr_base_ref: null as string | null,
    stack_number: null as number | null,
    stack_position: null as number | null,
    stack_size: null as number | null,
    pr_from_workspace: false as boolean | null,
  };
}

function database(rows = [catalogRow()]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  const leftJoinLateral = vi.fn().mockReturnValue({ where });
  const leftJoin = vi.fn().mockReturnValue({ leftJoinLateral });
  const from = vi.fn().mockReturnValue({ leftJoin, leftJoinLateral });
  const select = vi.fn().mockReturnValue({ from });
  const db = { select } as unknown as WorkerDb;
  return { db, select, from, leftJoin, leftJoinLateral, where, limit };
}

function setup(createdOnPlatform: string | undefined = 'slack', id = sessionId) {
  const metadata = parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: { sessionId: id, userId, createdOnPlatform },
    auth: { kiloSessionId },
    workspace: { sandboxId: 'ses-0123456789abcdef0123456789abcdef' },
    lifecycle: { timestamp: 1, version: 1 },
  });
  const stub = {
    preparePersonalSessionDeletion: vi.fn(),
    deletePersonalSessionIfCurrent: vi.fn(),
    stop: vi.fn(),
    deleteSession: vi.fn(),
    hasBotReservation: vi.fn().mockResolvedValue(false),
    checkBotRuntime: vi.fn(),
    kiloRequest: vi.fn().mockResolvedValue({
      ok: true,
      result: {
        sessionID: kiloSessionId,
        jobs: [],
        sessions: [{ id: kiloSessionId }],
        waits: [],
      },
    }),
    getMetadata: vi.fn().mockResolvedValue(metadata),
    getSandboxStatus: vi.fn(),
    getSession: vi.fn().mockResolvedValue({
      type: 'found',
      messages: [],
      route: { state: 'ready' },
      latestEventId: 5,
      updateCursor: 9,
      title: 'Native title',
      totalCostMicrodollars: 123456,
    }),
    getSessionMetadataSummary: vi
      .fn<() => Promise<ControlPlaneSessionMetadataSummary>>()
      .mockResolvedValue({
        metadata,
        snapshot: {
          type: 'found',
          sessionId: id,
          route: { state: 'ready', attemptId: 'attempt-test' },
          latestEventId: 5,
          updateCursor: 9,
          title: 'Native title',
          totalCostMicrodollars: 123456,
        },
        currentMessage: null,
        hostedStorageLimit: false,
      }),
    getCurrentMessageWork: vi.fn().mockResolvedValue(null),
    getLatestEventId: vi.fn().mockResolvedValue(null),
    getLatestPreparationAttempt: vi.fn().mockResolvedValue(null),
    getPreparationAttempts: vi.fn().mockResolvedValue([{ id: 'attempt-test', steps: [] }]),
    getMessageResult: vi.fn(),
  };
  const session = { idFromName: vi.fn(name => name), get: vi.fn(() => stub) };
  const ingest = {
    fetch: vi.fn(),
    prepareManagedPersonalSessionDelete: vi.fn(async (input: { generation: string | null }) => ({
      generation: input.generation,
    })),
    confirmManagedPersonalSessionTeardown: vi.fn().mockResolvedValue(undefined),
  };
  const context = {
    userId,
    authToken: 'test-token',
    request: new Request('https://worker.test/trpc'),
    env: { SANDBOX_SESSION: session, CLOUD_AGENT_SESSION: session, SESSION_INGEST: ingest },
  } as unknown as TRPCContext;
  const caller = router(createSessionManagementHandlers()).createCaller(context);
  return { stub, session, ingest, caller, context };
}

beforeEach(() => {
  vi.clearAllMocks();
  access.mockResolvedValue({ kiloSessionId, organizationId: null });
  getPgDb.mockReturnValue(database().db);
  authorizeBotSession.mockResolvedValue(undefined);
});

it('returns a retryable deletion error while bot runtime revocation is pending', async () => {
  const { caller, stub } = setup();
  stub.deleteSession.mockResolvedValueOnce('revocation-pending').mockResolvedValueOnce('deleted');

  await expect(caller.deleteSession({ sessionId })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'bot_runtime_revocation_pending',
  });
  await expect(caller.deleteSession({ sessionId })).resolves.toEqual({ success: true });
});

it('authorizes deletion of an unregistered bot reservation before revoking it', async () => {
  const { caller, stub } = setup();
  stub.getMetadata.mockResolvedValue(null);
  stub.hasBotReservation.mockResolvedValue(true);
  stub.deleteSession.mockResolvedValueOnce('revocation-pending').mockResolvedValueOnce('deleted');

  access.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  await expect(caller.deleteSession({ sessionId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(stub.deleteSession).not.toHaveBeenCalled();
  await expect(caller.deleteSession({ sessionId })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'bot_runtime_revocation_pending',
  });
  await expect(caller.deleteSession({ sessionId })).resolves.toEqual({ success: true });
});

it('does not require session access to delete a session that was never reserved', async () => {
  const { caller, stub } = setup();
  stub.getMetadata.mockResolvedValue(null);

  await expect(caller.deleteSession({ sessionId })).resolves.toMatchObject({ success: true });
  expect(access).not.toHaveBeenCalled();
  expect(stub.deleteSession).not.toHaveBeenCalled();
});

it('checks session tenant ownership before cleaning up for an organization-bound legacy token', async () => {
  const { context, stub } = setup();
  const organizationId = '11111111-1111-4111-8111-111111111111';
  access.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  const caller = router(createSessionManagementHandlers()).createCaller({
    ...context,
    legacyTokenOrganizationId: organizationId,
    request: { headers: new Headers({ 'x-internal-api-key': 'internal-secret' }) } as Request,
    env: { ...context.env, INTERNAL_API_SECRET: 'internal-secret' },
  });

  await expect(caller.cleanupSession({ sessionId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(access).toHaveBeenCalledWith(
    expect.objectContaining({
      cloudAgentSessionId: sessionId,
      expectedOrganizationId: organizationId,
    })
  );
  expect(stub.deleteSession).not.toHaveBeenCalled();
});

it('checks session access before cleaning up for an unbound legacy token', async () => {
  const { context, stub } = setup();
  access.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  const caller = router(createSessionManagementHandlers()).createCaller({
    ...context,
    request: { headers: new Headers({ 'x-internal-api-key': 'internal-secret' }) } as Request,
    env: { ...context.env, INTERNAL_API_SECRET: 'internal-secret' },
  });

  await expect(caller.cleanupSession({ sessionId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(stub.deleteSession).not.toHaveBeenCalled();
  await expect(caller.cleanupSession({ sessionId })).resolves.toEqual({ success: true });
  expect(stub.deleteSession).toHaveBeenCalledOnce();
});

describe('personal session deletion', () => {
  const expectedKiloSessionId = 'ses_12345678901234567890123456';
  const deleteInput = { sessionId, kiloSessionId: expectedKiloSessionId };
  const receipt = {
    ownerId: userId,
    cloudAgentSessionId: sessionId,
    kiloSessionId: expectedKiloSessionId,
    generation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  };

  it('does not tear down a different Kilo identity', async () => {
    const { context, stub } = setup();
    stub.preparePersonalSessionDeletion.mockResolvedValue(null);
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionDeleteUserId: userId,
    });
    await expect(caller.deleteSession(deleteInput)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stub.deletePersonalSessionIfCurrent).not.toHaveBeenCalled();
  });

  it('leaves the runtime intact when Ingest refuses the managed subtree', async () => {
    const { context, stub, ingest } = setup();
    stub.preparePersonalSessionDeletion.mockResolvedValue({ kind: 'live', receipt });
    ingest.prepareManagedPersonalSessionDelete.mockRejectedValue(
      new Error('workspace_identity_conflict')
    );
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionDeleteUserId: userId,
    });
    await expect(caller.deleteSession(deleteInput)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stub.deletePersonalSessionIfCurrent).not.toHaveBeenCalled();
  });

  it('authorizes the ownership row before fencing an absent runtime', async () => {
    const { context, stub } = setup();
    const absent = { ...receipt, generation: null };
    stub.preparePersonalSessionDeletion.mockResolvedValue({ kind: 'absent', receipt: absent });
    stub.deletePersonalSessionIfCurrent.mockResolvedValue(true);
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionDeleteUserId: userId,
    });
    access.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
    await expect(caller.deleteSession(deleteInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(stub.deletePersonalSessionIfCurrent).not.toHaveBeenCalled();
    access.mockResolvedValueOnce({ kiloSessionId: expectedKiloSessionId, organizationId: null });
    await expect(caller.deleteSession(deleteInput)).resolves.toEqual({ success: true });
    expect(stub.deletePersonalSessionIfCurrent).toHaveBeenCalledExactlyOnceWith(absent);
  });

  it('verifies the existing reservation when replaying an acknowledged runtime delete', async () => {
    const { context, stub, ingest } = setup();
    access.mockResolvedValue({ kiloSessionId: expectedKiloSessionId, organizationId: null });
    stub.preparePersonalSessionDeletion.mockResolvedValueOnce({
      kind: 'live',
      receipt,
    });
    stub.preparePersonalSessionDeletion.mockResolvedValueOnce({ kind: 'deleted', receipt });
    stub.deletePersonalSessionIfCurrent.mockResolvedValue(true);
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionDeleteUserId: userId,
    });
    await expect(caller.deleteSession(deleteInput)).resolves.toEqual({ success: true });
    await expect(caller.deleteSession(deleteInput)).resolves.toEqual({ success: true });
    expect(access).toHaveBeenCalledOnce();
    expect(access).toHaveBeenCalledWith(
      expect.objectContaining({ expectedKiloSessionId, expectedOrganizationId: null })
    );
    expect(stub.deletePersonalSessionIfCurrent.mock.calls).toEqual([[receipt], [receipt]]);
    const expected = {
      kiloUserId: userId,
      cloudAgentSessionId: sessionId,
      sessionId: expectedKiloSessionId,
      generation: receipt.generation,
    };
    expect(ingest.prepareManagedPersonalSessionDelete.mock.calls).toEqual([[expected], [expected]]);
    expect(ingest.confirmManagedPersonalSessionTeardown.mock.calls).toEqual([
      [expected],
      [expected],
    ]);
    expect(ingest.prepareManagedPersonalSessionDelete).toHaveBeenCalledBefore(
      stub.deletePersonalSessionIfCurrent
    );
    expect(ingest.fetch).not.toHaveBeenCalled();
  });

  it('establishes a reservation on retry when legacy teardown writes the receipt before reserve', async () => {
    const { context, stub, ingest } = setup();
    stub.preparePersonalSessionDeletion.mockResolvedValueOnce({ kind: 'live', receipt });
    ingest.prepareManagedPersonalSessionDelete.mockImplementationOnce(async () => {
      stub.preparePersonalSessionDeletion.mockResolvedValue({ kind: 'deleted', receipt });
      throw new Error('connection lost before reservation');
    });
    stub.deletePersonalSessionIfCurrent.mockResolvedValue(true);
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionDeleteUserId: userId,
    });
    await expect(caller.deleteSession(deleteInput)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(ingest.confirmManagedPersonalSessionTeardown).not.toHaveBeenCalled();
    await expect(caller.deleteSession(deleteInput)).resolves.toEqual({ success: true });
    expect(ingest.prepareManagedPersonalSessionDelete).toHaveBeenCalledTimes(2);
    expect(ingest.confirmManagedPersonalSessionTeardown).toHaveBeenCalledOnce();
    expect(stub.deletePersonalSessionIfCurrent).toHaveBeenCalledExactlyOnceWith(receipt);
  });

  it('confirms the reserved absent generation after a concrete teardown receipt outlives a lost acknowledgment', async () => {
    const { context, stub, ingest } = setup();
    const absent = { ...receipt, generation: null };
    stub.preparePersonalSessionDeletion.mockResolvedValueOnce({ kind: 'absent', receipt: absent });
    stub.preparePersonalSessionDeletion.mockResolvedValueOnce({ kind: 'deleted', receipt });
    stub.deletePersonalSessionIfCurrent
      .mockRejectedValueOnce(new Error('reply lost after teardown'))
      .mockResolvedValueOnce(true);
    ingest.prepareManagedPersonalSessionDelete.mockResolvedValue({ generation: null });
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionDeleteUserId: userId,
    });
    await expect(caller.deleteSession(deleteInput)).rejects.toThrow('reply lost after teardown');
    expect(ingest.confirmManagedPersonalSessionTeardown).not.toHaveBeenCalled();
    await expect(caller.deleteSession(deleteInput)).resolves.toEqual({ success: true });
    expect(ingest.prepareManagedPersonalSessionDelete).toHaveBeenLastCalledWith(
      expect.objectContaining({ generation: receipt.generation })
    );
    expect(stub.deletePersonalSessionIfCurrent.mock.calls).toEqual([[absent], [absent]]);
    expect(ingest.confirmManagedPersonalSessionTeardown).toHaveBeenCalledExactlyOnceWith({
      kiloUserId: userId,
      sessionId: expectedKiloSessionId,
      cloudAgentSessionId: sessionId,
      generation: null,
    });
  });
});

describe('organization message result', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const request = {
    organizationId,
    cloudAgentSessionId: sessionId,
    messageId: 'msg_123456789abc123456789ABCDE',
    expectedWorktreeId: 'worktree_cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  };

  it('addresses the DO only for the signed tenant, current owner and matching worktree', async () => {
    const { stub, context, session } = setup();
    const limit = vi.fn().mockResolvedValue([{ worktreeId: request.expectedWorktreeId }]);
    const where = vi.fn<(condition: SQL) => { limit: typeof limit }>(() => ({ limit }));
    const memberJoin = vi.fn<(table: unknown, condition: SQL) => { where: typeof where }>(() => ({
      where,
    }));
    const orgJoin = vi.fn<(table: unknown, condition: SQL) => { innerJoin: typeof memberJoin }>(
      () => ({ innerJoin: memberJoin })
    );
    getPgDb.mockReturnValue({ select: () => ({ from: () => ({ innerJoin: orgJoin }) }) });
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...context,
      authToken: '',
      utsSessionReaderUserId: userId,
      utsSessionReaderOrganizationId: organizationId,
    });

    await expect(
      caller.getMessageResult({ ...request, organizationId: 'other-tenant' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getPgDb).not.toHaveBeenCalled();
    limit.mockResolvedValueOnce([]);
    await expect(caller.getMessageResult(request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    limit.mockResolvedValueOnce([{ worktreeId: 'different-worktree' }]);
    await expect(caller.getMessageResult(request)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(session.get).not.toHaveBeenCalled();

    const result = {
      cloudAgentSessionId: sessionId,
      messageId: request.messageId,
      status: 'completed',
      createdAt: 1,
    };
    stub.getMessageResult.mockResolvedValueOnce({ type: 'found', result });
    await expect(caller.getMessageResult(request)).resolves.toEqual(result);
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(where.mock.calls[0][0]).params).toEqual([
      userId,
      organizationId,
      sessionId,
    ]);
    expect(dialect.sqlToQuery(orgJoin.mock.calls[0][1]).sql).toContain(
      '"organizations"."deleted_at" is null'
    );
    expect(dialect.sqlToQuery(memberJoin.mock.calls[0][1]).params).toEqual([userId]);
    expect(stub.getMessageResult).toHaveBeenCalledExactlyOnceWith(request.messageId);
  });
});

describe('interruptSession', () => {
  it('returns a conflict with the retry prompt when workspace Stop is unconfirmed', async () => {
    const { caller, stub } = setup();
    stub.stop.mockResolvedValueOnce({ state: 'workspace-stop-retry' });

    await expect(caller.interruptSession({ sessionId })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Could not stop workspace preparation. Try Stop again.',
    });
  });

  it('keeps unexpected Stop failures as internal errors', async () => {
    const { caller, stub } = setup();
    stub.stop.mockRejectedValueOnce(new Error('Stop failed'));

    await expect(caller.interruptSession({ sessionId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to interrupt session: Stop failed',
    });
  });

  it('reports success when Stop confirms open work was interrupted', async () => {
    const { caller, stub } = setup();
    stub.stop.mockResolvedValueOnce({ interrupted: true });

    await expect(caller.interruptSession({ sessionId })).resolves.toEqual({
      success: true,
      message: 'Session interruption accepted',
      processesFound: false,
    });
  });

  it('reports no session work when Stop finds nothing to interrupt', async () => {
    const { caller, stub } = setup();
    stub.stop.mockResolvedValueOnce({ interrupted: false });

    await expect(caller.interruptSession({ sessionId })).resolves.toEqual({
      success: false,
      message: 'No session work to interrupt',
      processesFound: false,
    });
  });
});

describe('background activity authorization', () => {
  it('reads only the registered session through the named operation', async () => {
    const harness = setup();
    await expect(
      harness.caller.getBackgroundActivity({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({ sessionID: kiloSessionId, jobs: [] });
    expect(access).toHaveBeenCalledWith(
      expect.objectContaining({ kiloUserId: userId, cloudAgentSessionId: sessionId })
    );
    expect(harness.stub.kiloRequest).toHaveBeenCalledWith({ name: 'session.background' });
  });
  it('does not read a foreign chat or accept a native session selector', async () => {
    const harness = setup();
    access.mockRejectedValueOnce(new Error('denied'));
    await expect(
      harness.caller.getBackgroundActivity({ cloudAgentSessionId: sessionId })
    ).rejects.toThrow('denied');
    expect(harness.stub.kiloRequest).not.toHaveBeenCalled();
    await expect(
      harness.caller.getBackgroundActivity({
        cloudAgentSessionId: sessionId,
        sessionID: 'ses_sibling',
      } as never)
    ).rejects.toThrow();
  });
  it('does not present an offline sandbox as an empty inventory', async () => {
    const harness = setup();
    harness.stub.kiloRequest.mockResolvedValueOnce({
      ok: false,
      error: { code: 'runtime_offline', message: 'Live runtime is not ready', retryable: true },
    });
    await expect(
      harness.caller.getBackgroundActivity({ cloudAgentSessionId: sessionId })
    ).resolves.toBeNull();
  });
  it('still reports a live sandbox whose wrapper read failed as unavailable', async () => {
    const harness = setup();
    harness.stub.kiloRequest.mockResolvedValueOnce({
      ok: false,
      error: { code: 'not_ready', message: 'Wrapper request timed out', retryable: true },
    });
    await expect(
      harness.caller.getBackgroundActivity({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
  it('reports an invalid native inventory as unavailable rather than an internal error', async () => {
    const harness = setup();
    harness.stub.kiloRequest.mockResolvedValueOnce({ ok: true, result: { jobs: 'invalid' } });
    await expect(
      harness.caller.getBackgroundActivity({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
});

describe('agent board reads', () => {
  const board = { ownerSessionID: kiloSessionId, revision: 1, messages: [], hasMore: false };
  it('reads only the registered session through the named operation', async () => {
    const harness = setup();
    harness.stub.kiloRequest.mockResolvedValueOnce({ ok: true, result: board });
    await expect(harness.caller.getAgentBoard({ cloudAgentSessionId: sessionId })).resolves.toEqual(
      board
    );
    expect(access).toHaveBeenCalledWith(
      expect.objectContaining({ kiloUserId: userId, cloudAgentSessionId: sessionId })
    );
    expect(harness.stub.kiloRequest).toHaveBeenCalledWith({ name: 'session.board' });
  });
  it('does not read a foreign chat', async () => {
    const harness = setup();
    access.mockRejectedValueOnce(new Error('denied'));
    await expect(harness.caller.getAgentBoard({ cloudAgentSessionId: sessionId })).rejects.toThrow(
      'denied'
    );
    expect(harness.stub.kiloRequest).not.toHaveBeenCalled();
  });
  it('answers null for an offline sandbox or a runtime without a board, and unavailable for an invalid board', async () => {
    const harness = setup();
    harness.stub.kiloRequest.mockResolvedValueOnce({
      ok: false,
      error: { code: 'runtime_offline', message: 'Live runtime is not ready', retryable: true },
    });
    await expect(
      harness.caller.getAgentBoard({ cloudAgentSessionId: sessionId })
    ).resolves.toBeNull();
    harness.stub.kiloRequest.mockResolvedValueOnce({
      ok: false,
      error: { code: 'unsupported', message: 'session.board is not supported', retryable: false },
    });
    await expect(
      harness.caller.getAgentBoard({ cloudAgentSessionId: sessionId })
    ).resolves.toBeNull();
    harness.stub.kiloRequest.mockResolvedValueOnce({ ok: true, result: { messages: 'invalid' } });
    await expect(
      harness.caller.getAgentBoard({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
});

describe('personal scoped session reads', () => {
  it('replays the preparation list on a fresh stub after a deployment reset', async () => {
    const { caller, session, stub } = setup();
    const stale = {
      ...stub,
      getPreparationAttempts: vi
        .fn()
        .mockRejectedValue(new Error('Durable Object reset because its code was updated.')),
    };
    session.get.mockReturnValueOnce(stale);
    await expect(
      caller.getPreparationAttempts({ cloudAgentSessionId: sessionId })
    ).resolves.toEqual([{ id: 'attempt-test', steps: [] }]);
    expect(stale.getPreparationAttempts).toHaveBeenCalledOnce();
    expect(stub.getPreparationAttempts).toHaveBeenCalledOnce();
    expect(session.idFromName.mock.calls).toEqual([
      [`${userId}:${sessionId}`],
      [`${userId}:${sessionId}`],
    ]);
  });
  it('reads an owned personal session but refuses an owned org session and a foreign personal session before obtaining a DO stub', async () => {
    const orgSessionId = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const foreignSessionId = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const rows = new Map([
      [sessionId, { owner: userId, organizationId: null }],
      [orgSessionId, { owner: userId, organizationId: '11111111-1111-4111-8111-111111111111' }],
      [foreignSessionId, { owner: 'another-user', organizationId: null }],
    ]);
    access.mockImplementation(
      async ({ cloudAgentSessionId, kiloUserId, expectedOrganizationId }) => {
        const row = rows.get(cloudAgentSessionId);
        if (
          !row ||
          row.owner !== kiloUserId ||
          (expectedOrganizationId !== undefined && expectedOrganizationId !== row.organizationId)
        ) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
        }
        return { kiloSessionId, organizationId: row.organizationId };
      }
    );
    const { context, session, stub } = setup();
    const scoped = router(createSessionManagementHandlers()).createCaller({
      ...context,
      userId: '',
      authToken: '',
      utsSessionReaderUserId: userId,
    });

    await expect(scoped.getSession({ cloudAgentSessionId: sessionId })).resolves.toMatchObject({
      sessionId,
      userId,
    });
    await expect(
      scoped.getPreparationAttempts({ cloudAgentSessionId: sessionId })
    ).resolves.toEqual([{ id: 'attempt-test', steps: [] }]);
    expect(stub.getPreparationAttempts).toHaveBeenCalledOnce();
    expect(stub.getSessionMetadataSummary).toHaveBeenCalledOnce();
    session.idFromName.mockClear();
    session.get.mockClear();

    for (const cloudAgentSessionId of [orgSessionId, foreignSessionId]) {
      await expect(scoped.getSession({ cloudAgentSessionId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(scoped.getPreparationAttempts({ cloudAgentSessionId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    expect(session.idFromName).not.toHaveBeenCalled();
    expect(session.get).not.toHaveBeenCalled();

    const legacy = router(createSessionManagementHandlers()).createCaller(context);
    await expect(
      legacy.getPreparationAttempts({ cloudAgentSessionId: orgSessionId })
    ).resolves.toEqual([{ id: 'attempt-test', steps: [] }]);
    expect(access).toHaveBeenLastCalledWith({
      env: context.env,
      kiloUserId: userId,
      cloudAgentSessionId: orgSessionId,
    });
  });
});

describe('getSession runtime agents', () => {
  it('projects stored mode, hidden and disable while retaining subagents', async () => {
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    metadata.profile = {
      runtimeAgents: [
        {
          slug: 'reviewer',
          name: 'Reviewer',
          config: { mode: 'subagent', model: 'anthropic/claude-sonnet-4-5', hidden: false },
        },
        {
          slug: 'triage',
          name: 'Triage',
          config: { mode: 'primary', hidden: true, disable: true },
        },
      ],
    };
    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result.runtimeAgents).toHaveLength(2);
    expect(result.runtimeAgents?.[0]).toMatchObject({
      slug: 'reviewer',
      name: 'Reviewer',
      mode: 'subagent',
      hidden: false,
      model: 'anthropic/claude-sonnet-4-5',
    });
    expect(result.runtimeAgents?.[1]).toMatchObject({
      slug: 'triage',
      name: 'Triage',
      mode: 'primary',
      hidden: true,
      disable: true,
    });
  });

  it('returns the trusted parent Cloud Agent session id when present', async () => {
    const parentCloudAgentSessionId = 'workspace_87654321-4321-4321-8321-cba987654321';
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    metadata.parentCloudAgentSessionId = parentCloudAgentSessionId;
    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result.parentCloudAgentSessionId).toBe(parentCloudAgentSessionId);
  });

  it('returns the environment ID from the stored environment reference', async () => {
    const environmentId = '11111111-1111-4111-8111-111111111111';
    const { caller, stub } = setup();
    const metadata = await stub.getMetadata();
    metadata.environment = {
      environmentId,
      owner: { type: 'user', id: userId },
      configurationRevision: 3,
      repository: { platform: 'github', repoFullName: 'Kilo-Org/cloud' },
    };

    const result = await caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result.environmentId).toBe(environmentId);
  });

  it('leaves the environment ID undefined for sessions without an environment', async () => {
    const { caller } = setup();

    const result = await caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result.environmentId).toBeUndefined();
  });

  it('omits the parent Cloud Agent session id when the metadata has none', async () => {
    const result = await setup().caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result).not.toHaveProperty('parentCloudAgentSessionId');
  });
});

describe('getSession hosted storage limit', () => {
  it('exposes the durable reason when Session Sync refused the hosted row', async () => {
    const harness = setup();
    const summary = await harness.stub.getSessionMetadataSummary();
    harness.stub.getSessionMetadataSummary.mockResolvedValueOnce({
      ...summary,
      hostedStorageLimit: true,
    });

    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result.hostedStorageLimit).toBe(true);
    const plain = await setup().caller.getSession({ cloudAgentSessionId: sessionId });
    expect(plain).not.toHaveProperty('hostedStorageLimit');
  });
});

describe('getSession environment facts', () => {
  it.each([false, true])('reports verification facts with setup failure: %s', async setupFailed => {
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    metadata.environment = {
      environmentId: '55555555-5555-4555-8555-555555555555',
      owner: { type: 'user', id: userId },
      configurationRevision: 4,
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
    };
    metadata.environmentSetup = {
      runId: '66666666-6666-4666-8666-666666666666',
      environmentId: '55555555-5555-4555-8555-555555555555',
      role: 'verification',
    };
    metadata.workspace = {
      sandboxId: 'ses-0123456789abcdef0123456789abcdef',
      sandboxProvider: 'cloudflare-containers',
      sandboxKind: 'isolated',
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
      egressAudit: true,
    };
    const attempt: PreparationAttempt = {
      id: 'attempt-1',
      triggerMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      status: 'completed',
      startedAt: 1_760_000_000_000,
      completedAt: 1_760_000_030_000,
      revision: 3,
      steps: [
        {
          id: 'step-clone',
          key: 'cloning',
          kind: 'phase',
          label: 'Clone repository',
          status: 'completed',
          startedAt: 1_760_000_000_000,
          completedAt: 1_760_000_005_000,
          revision: 1,
        },
        {
          id: 'step-setup',
          key: 'session_setup_commands',
          kind: 'phase',
          label: 'Run setup commands',
          status: 'completed',
          startedAt: 1_760_000_005_000,
          completedAt: 1_760_000_030_000,
          revision: 2,
        },
        ...(setupFailed
          ? [
              {
                id: 'step-setup:setup_command:0',
                key: 'session_setup_commands' as const,
                kind: 'setup_command' as const,
                label: 'Setup command 1',
                status: 'failed' as const,
                parentStepId: 'step-setup',
                startedAt: 1_760_000_005_000,
                completedAt: 1_760_000_030_000,
                safeError: 'Setup command 1 failed',
                revision: 3,
              },
            ]
          : []),
      ],
    };
    harness.stub.getLatestPreparationAttempt.mockResolvedValue(attempt);
    if (!setupFailed) {
      const stale = {
        ...harness.stub,
        getLatestPreparationAttempt: vi
          .fn()
          .mockRejectedValue(new Error('internal error; reference = example')),
      };
      harness.session.get.mockReturnValueOnce(harness.stub).mockReturnValueOnce(stale);
    }

    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result.environment).toEqual({
      environmentId: '55555555-5555-4555-8555-555555555555',
      configurationRevision: 4,
    });
    expect(result.latestPreparation).toEqual({
      status: setupFailed ? 'failed' : 'completed',
      startedAt: 1_760_000_000_000,
      completedAt: 1_760_000_030_000,
      setupDurationMs: 25_000,
      ...(setupFailed ? { safeError: 'Setup command 1 failed' } : {}),
    });
    expect(result.egress).toEqual({
      mode: 'allowlist',
      allowlist: ['registry.npmjs.org'],
      audit: true,
    });
  });

  it('omits the optional facts when the session recorded none', async () => {
    const harness = setup();

    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });

    expect(harness.stub.getLatestPreparationAttempt).not.toHaveBeenCalled();
    expect(result.environment).toBeUndefined();
    expect(result.latestPreparation).toBeUndefined();
    expect(result.egress).toEqual({ mode: 'unrestricted', audit: false });
  });
});

describe('getSession safe auxiliary metadata', () => {
  it('returns worktree ownership from the single auxiliary metadata query', async () => {
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    const worktreeId = 'worktree_cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    metadata.workspace = { ...metadata.workspace, worktreeId };
    const pg = database();
    getPgDb.mockReturnValue(pg.db);

    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result).toMatchObject({
      worktreeId,
      parentSessionId: 'ses_parent',
      cloudAgentSessionScopeId: 'scope-123',
    });
    expect(pg.select).toHaveBeenCalledOnce();
    expect(pg.limit).toHaveBeenCalledOnce();
  });

  it('keeps worktree ownership out of non-worktree responses', async () => {
    const harness = setup();
    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result).not.toHaveProperty('worktreeId');
    expect(result).not.toHaveProperty('parentSessionId');
    expect(result).not.toHaveProperty('cloudAgentSessionScopeId');
    expect(result).toMatchObject({ profileId: 'profile-123' });
  });

  it('round-trips an enriched getSession response through the SDK decoder and accepts legacy payloads', async () => {
    const harness = setup();
    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result.associatedPr).toMatchObject({
      url: 'https://github.com/acme/repo/pull/7',
      number: 7,
      state: 'open',
      reviewDecision: 'approved',
      lastSyncedAt: '2026-04-29T01:16:12.945Z',
      platform: 'github',
      baseRef: null,
      stackNumber: null,
      stackPosition: null,
      stackSize: null,
    });

    const decoded = cloudSessionMetadataSchema.parse({
      sessionId: result.sessionId,
      associatedPr: result.associatedPr,
    });
    expect(decoded.associatedPr).toEqual(result.associatedPr);

    const legacy = cloudSessionMetadataSchema.parse({
      sessionId: result.sessionId,
      associatedPr: {
        url: 'https://github.com/acme/repo/pull/7',
        number: 7,
        state: 'open',
        title: 'Legacy payload',
        headSha: null,
        lastSyncedAt: '2026-04-29T01:16:12.945Z',
        reviewDecision: null,
        reviewDecisionPending: true,
      },
    });
    expect(legacy.associatedPr).toMatchObject({
      title: 'Legacy payload',
      reviewDecisionPending: true,
    });
  });

  it('preserves safe auxiliary metadata alongside DO title and cost', async () => {
    const harness = setup();
    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result).toMatchObject({
      createdOnPlatform: 'slack',
      profileId: 'profile-123',
      title: 'Native title',
      totalCostMicrodollars: 123456,
      updateCursor: 9,
      associatedPr: {
        url: 'https://github.com/acme/repo/pull/7',
        number: 7,
        state: 'open',
        reviewDecision: 'approved',
        lastSyncedAt: '2026-04-29T01:16:12.945Z',
      },
    });
    expect(harness.ingest.fetch).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('auth');
    expect(result).not.toHaveProperty('session');
  });

  it('degrades to no associated PR when the cached sync timestamp is invalid', async () => {
    const harness = setup();
    const row = catalogRow();
    row.pr_last_synced_at = 'not-a-timestamp';
    getPgDb.mockReturnValue(database([row]).db);

    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result.associatedPr).toBeNull();
  });

  it('keeps a pending partial with an invalid timestamp inside the output schema', async () => {
    const harness = setup();
    const row = catalogRow();
    row.pr_url = null;
    row.session.updated_at = 'not-a-timestamp';
    getPgDb.mockReturnValue(database([row]).db);

    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });

    expect(result.associatedPr?.lastSyncedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });

  it('uses catalog origin only when grouped metadata does not contain it', async () => {
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    delete metadata.identity.createdOnPlatform;
    const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
    expect(result.createdOnPlatform).toBe('cloud-agent-web');
  });

  it.each(['connection', 'query'])(
    'preserves DO state when the optional PG %s fails',
    async stage => {
      if (stage === 'connection') {
        getPgDb.mockImplementationOnce(() => {
          throw new Error('database unavailable');
        });
      } else {
        const mock = database();
        mock.limit.mockRejectedValueOnce(new Error('query unavailable'));
        getPgDb.mockReturnValueOnce(mock.db);
      }
      const harness = setup();
      const result = await harness.caller.getSession({ cloudAgentSessionId: sessionId });
      expect(result).toMatchObject({
        sessionId,
        createdOnPlatform: 'slack',
        title: 'Native title',
        totalCostMicrodollars: 123456,
        updateCursor: 9,
      });
      expect(result.profileId).toBeUndefined();
      expect(result.associatedPr).toBeUndefined();
    }
  );

  it('authorizes before any metadata enrichment or DO reads', async () => {
    access.mockRejectedValueOnce(new Error('access denied'));
    const harness = setup();
    await expect(harness.caller.getSession({ cloudAgentSessionId: sessionId })).rejects.toThrow(
      'access denied'
    );
    expect(getPgDb).not.toHaveBeenCalled();
    expect(harness.stub.getMetadata).not.toHaveBeenCalled();
    expect(harness.stub.getSessionMetadataSummary).not.toHaveBeenCalled();
  });

  it('rejects retired session IDs before any catalog or DO reads', async () => {
    const id = 'agent_12345678-1234-1234-1234-123456789abc';
    const harness = setup('slack', id);
    await expect(harness.caller.getSession({ cloudAgentSessionId: id })).rejects.toThrow(
      'Invalid session ID format'
    );
    expect(getPgDb).not.toHaveBeenCalled();
    expect(harness.stub.getSession).not.toHaveBeenCalled();
  });
});

describe('getSession read concurrency', () => {
  it('recovers the session summary on a fresh stub for the same object', async () => {
    const { caller, session, stub } = setup();
    const stale = {
      ...stub,
      getSessionMetadataSummary: vi
        .fn()
        .mockRejectedValue(new Error('internal error; reference = example')),
    };
    session.get.mockReturnValueOnce(stale);
    await expect(caller.getSession({ cloudAgentSessionId: sessionId })).resolves.toMatchObject({
      sessionId,
      title: 'Native title',
      updateCursor: 9,
    });
    expect(stale.getSessionMetadataSummary).toHaveBeenCalledOnce();
    expect(stub.getSessionMetadataSummary).toHaveBeenCalledOnce();
    expect(session.idFromName.mock.calls).toEqual(Array(2).fill([`${userId}:${sessionId}`]));
  });

  it('recovers the required health snapshot on a fresh stub for the same object', async () => {
    const { caller, session, stub } = setup();
    const stale = {
      ...stub,
      getSession: vi
        .fn()
        .mockRejectedValue(new Error('Durable Object reset because its code was updated.')),
    };
    stub.getSession.mockResolvedValue({
      type: 'found',
      messages: [{ messageId: 'message-1', state: 'accepted' }],
    });
    session.get.mockReturnValueOnce(stub).mockReturnValueOnce(stale);
    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({
      executionHealth: 'healthy',
      activeExecutionStatus: 'running',
    });
    expect(stale.getSession).toHaveBeenCalledOnce();
    expect(stub.getSession).toHaveBeenCalledOnce();
    expect(session.idFromName.mock.calls).toEqual(Array(4).fill([`${userId}:${sessionId}`]));
  });

  it('keeps optional sandbox health unknown after its read fails', async () => {
    const { caller, session, stub } = setup();
    const stale = {
      ...stub,
      getMetadata: vi
        .fn()
        .mockRejectedValue(new Error('Durable Object reset because its code was updated.')),
    };
    session.get.mockReturnValueOnce(stale);
    stub.getSandboxStatus.mockRejectedValueOnce(
      new Error('Durable Object reset because its code was updated.')
    );
    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({
      sandboxStatus: 'unknown',
    });
    expect(stub.getSandboxStatus).toHaveBeenCalledOnce();
    expect(stale.getMetadata).toHaveBeenCalledOnce();
    expect(stub.getMetadata).toHaveBeenCalledOnce();
  });
  it('starts optional enrichment before the DO read resolves, using only one DO RPC', async () => {
    const harness = setup();
    const result = await harness.stub.getSessionMetadataSummary();
    harness.stub.getSessionMetadataSummary.mockClear();
    let resolve!: (value: typeof result) => void;
    harness.stub.getSessionMetadataSummary.mockReturnValueOnce(
      new Promise(done => {
        resolve = done;
      })
    );
    const pg = database();
    getPgDb.mockReturnValue(pg.db);
    const reading = harness.caller.getSession({ cloudAgentSessionId: sessionId });
    await vi.waitFor(() => expect(pg.limit).toHaveBeenCalledTimes(1));
    expect(harness.stub.getSessionMetadataSummary).toHaveBeenCalledTimes(1);
    resolve(result);
    await reading;
    expect(harness.stub.getMetadata).not.toHaveBeenCalled();
    expect(harness.stub.getSession).not.toHaveBeenCalled();
  });

  it('reports missing metadata without waiting for a hung optional read', async () => {
    const harness = setup();
    harness.stub.getSessionMetadataSummary.mockResolvedValueOnce({
      metadata: null,
      snapshot: { type: 'session-not-found' },
      currentMessage: null,
      hostedStorageLimit: false,
    });
    const pg = database();
    pg.limit.mockReturnValueOnce(new Promise(() => {}));
    getPgDb.mockReturnValue(pg.db);
    await expect(
      harness.caller.getSession({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('getSessionAuxiliaryMetadata', () => {
  it('returns null for a missing exact ownership row', async () => {
    await expect(getSessionAuxiliaryMetadata(database([]).db, input)).resolves.toBeNull();
  });

  it.each([null, 'org-123'])('pins catalog and PR cache to tenant %s', async orgId => {
    const mock = database();
    await getSessionAuxiliaryMetadata(mock.db, { ...input, organizationId: orgId });
    const query = new PgDialect().sqlToQuery(mock.where.mock.calls[0][0] as SQL);
    expect(query.params).toEqual([userId, kiloSessionId, sessionId, ...(orgId ? [orgId] : [])]);
    expect(query.sql).toContain('"cli_sessions_v2"."organization_id"');
    expect(query.sql).toContain(orgId === null ? 'is null' : '= $4');
    const outerJoin = mock.leftJoin.mock.calls[0][1] as SQL;
    const outerJoinSql = new PgDialect().sqlToQuery(outerJoin).sql;
    expect(outerJoinSql).toContain(
      '"cloud_agent_worktrees"."worktree_id" = "cli_sessions_v2"."cloud_agent_worktree_id"'
    );
    expect(outerJoinSql).toContain('"cloud_agent_worktrees"."deletion_started_at" is null');
    const lateral = mock.leftJoinLateral.mock.calls[0][0] as { _: { sql: SQL } };
    const join = new PgDialect().sqlToQuery(lateral._.sql).sql;
    expect(join).toContain(
      '"github_branch_pull_requests"."pr_number" = "cli_sessions_v2"."pr_number"'
    );
    expect(join).toContain('"cloud_agent_worktrees"."git_url"');
    expect(join).toContain('"cloud_agent_worktrees"."git_branch"');
    expect(join).not.toMatch(/from\s+"?cloud_agent_worktrees"?/i);
    expect(join.match(/\bselect\b/gi)?.length ?? 0).toBeLessThanOrEqual(1);
    if (orgId === null) {
      expect(join).toContain('"owned_by_user_id" = "cli_sessions_v2"."kilo_user_id"');
      expect(join).toContain('"owned_by_user_id" is not null');
      expect(join).not.toContain('"owned_by_organization_id"');
    } else {
      expect(join).toContain('"owned_by_organization_id" = "cli_sessions_v2"."organization_id"');
      expect(join).toContain('"owned_by_organization_id" is not null');
      expect(join).not.toContain('"owned_by_user_id"');
    }
    expect(join).toContain('"cli_sessions_v2"."pr_link_verified_at" is not null');
    expect(mock.limit).toHaveBeenCalledWith(1);
  });

  it('projects worktree ownership from the same catalog lookup', async () => {
    const result = await getSessionAuxiliaryMetadata(database().db, input);
    expect(result).toMatchObject({
      parentSessionId: 'ses_parent',
      cloudAgentSessionScopeId: 'scope-123',
    });
  });

  it("shows the workspace's PR without a link of the session's own", async () => {
    const row = catalogRow();
    row.session.pr_url = null;
    row.session.pr_link_verified_at = null;
    row.session.platform = null;
    row.pr_from_workspace = true;
    const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
    expect(result?.associatedPr).toMatchObject({
      url: row.pr_url,
      number: 7,
      state: 'open',
      platform: 'github',
    });
  });

  it.each(['pr_url', 'pr_link_verified_at'] as const)(
    'hides PRs without session %s',
    async field => {
      const row = catalogRow();
      row.session[field] = null;
      const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
      expect(result?.associatedPr).toBeNull();
    }
  );

  it.each([
    'https://github.com/ACME/REPO/pull/7/files?view=1#diff',
    'ssh://git@github.com/acme/repo/pull/7',
    'git@github.com:acme/repo/pull/7',
  ])('matches verified PR identity %s', async url => {
    const row = catalogRow();
    row.session.pr_url = url;
    const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
    expect(result?.associatedPr?.state).toBe('open');
  });

  it.each([null, 'https://github.com/acme/repo/pull/8', 'https://example.com/acme/repo/pull/7'])(
    'never borrows another PR cache and returns only its verified pending link: %s',
    async url => {
      const row = catalogRow();
      row.pr_url = url;
      const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
      expect(result?.associatedPr).toMatchObject({
        url: row.session.pr_url,
        number: 7,
        state: 'unknown',
        title: null,
        headSha: null,
        reviewDecision: null,
        reviewDecisionPending: true,
        lastSyncedAt: '2026-04-29T01:16:12.945Z',
      });
    }
  );

  it.each(['pr_number', 'pr_state', 'pr_last_synced_at'] as const)(
    'omits incomplete matching cache field %s',
    async field => {
      const row = catalogRow();
      row[field] = null;
      const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
      expect(result?.associatedPr).toBeNull();
    }
  );

  it('omits a cache row whose sync timestamp cannot be normalized', async () => {
    const row = catalogRow();
    row.pr_last_synced_at = 'not-a-timestamp';
    const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
    expect(result?.associatedPr).toBeNull();
  });

  it('normalizes an unparseable pending-partial timestamp to valid ISO', async () => {
    const row = catalogRow();
    row.pr_url = null;
    row.session.updated_at = 'not-a-timestamp';
    const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
    const lastSyncedAt = result?.associatedPr?.lastSyncedAt;
    expect(lastSyncedAt).toBeDefined();
    expect(Number.isNaN(Date.parse(lastSyncedAt ?? ''))).toBe(false);
    expect(new Date(lastSyncedAt ?? '').toISOString()).toBe(lastSyncedAt);
  });

  it.each(['approved', 'changes_requested', 'review_required', 'unexpected', null])(
    'allowlists cached review decision %s',
    async decision => {
      const row = catalogRow();
      row.pr_review_decision = decision;
      const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
      expect(result?.associatedPr?.reviewDecision).toBe(
        decision === 'unexpected' ? null : decision
      );
    }
  );

  it('returns enriched live cache fields with PostgreSQL timestamps normalized to UTC ISO', async () => {
    const head = 'b'.repeat(40);
    const row = catalogRow();
    row.session.pr_url = 'https://github.com/acme/repo/pull/7/files?view=1#diff';
    row.pr_head_sha = head;
    row.pr_observations = {
      version: 1,
      headSha: head,
      checks: [
        {
          key: 'check:1:test',
          id: '1',
          attempt: 1,
          at: null,
          phase: 2,
          failed: false,
          outcome: 'passed',
        },
      ],
      threads: [],
      threadsObserved: false,
      threadsUnknown: false,
      checksTruncated: false,
      threadsTruncated: false,
      checksObserved: true,
      checksComplete: true,
    };
    row.pr_base_ref = 'main';
    row.stack_number = 4;
    row.stack_position = 2;
    row.stack_size = 5;
    const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
    expect(result?.associatedPr).toEqual({
      url: row.pr_url,
      number: 7,
      state: 'open',
      title: 'Verified pull request',
      headSha: head,
      observations: {
        checks: {
          total: 1,
          failed: 0,
          passed: 1,
          pending: 0,
          skipped: 0,
          unknown: 0,
          complete: true,
        },
        unresolvedThreads: null,
        truncated: false,
      },
      lastSyncedAt: '2026-04-29T01:16:12.945Z',
      reviewDecision: 'approved',
      reviewDecisionPending: false,
      platform: 'github',
      baseRef: 'main',
      stackNumber: 4,
      stackPosition: 2,
      stackSize: 5,
    });
  });

  it('returns an enriched pending partial with no borrowed cache fields', async () => {
    const row = catalogRow();
    row.session.pr_url = 'https://github.com/acme/repo/pull/7/files';
    row.pr_url = 'https://github.com/acme/repo/pull/8';
    row.pr_observations = {
      version: 1,
      headSha: 'abc123',
      checks: [],
      threads: [],
      threadsObserved: true,
      threadsUnknown: false,
      checksTruncated: false,
      threadsTruncated: false,
      unavailable: ['reviews'],
    };
    row.pr_base_ref = 'main';
    row.stack_number = 4;
    row.stack_position = 2;
    row.stack_size = 5;
    const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
    expect(result?.associatedPr).toEqual({
      url: row.session.pr_url,
      number: 7,
      state: 'unknown',
      title: null,
      headSha: null,
      observations: null,
      lastSyncedAt: '2026-04-29T01:16:12.945Z',
      reviewDecision: null,
      reviewDecisionPending: true,
      platform: 'github',
      baseRef: null,
      stackNumber: null,
      stackPosition: null,
      stackSize: null,
    });
  });

  it.each([
    ['https://github.com/acme.corp/repo/pull/7/files', 'https://github.com/acme.corp/repo/pull/7'],
    ['https://github.com/acme/repo[1]/pull/7/files', 'https://github.com/acme/repo[1]/pull/7'],
  ])(
    'never matches malformed GitHub coordinates %s against cache URL %s',
    async (sessionUrl, cacheUrl) => {
      const row = catalogRow();
      row.session.pr_url = sessionUrl;
      row.pr_url = cacheUrl;
      row.pr_title = 'Unrelated cache title';
      row.pr_state = 'open';
      row.pr_review_decision = 'approved';
      row.pr_observations = {
        version: 1,
        headSha: 'abc123',
        checks: [
          {
            key: 'check:1:test',
            id: '1',
            attempt: 1,
            at: null,
            phase: 2,
            failed: false,
            outcome: 'passed',
          },
        ],
        threads: [],
        threadsObserved: false,
        threadsUnknown: false,
        checksTruncated: false,
        threadsTruncated: false,
        checksObserved: true,
        checksComplete: true,
      };
      row.pr_base_ref = 'main';
      row.stack_number = 4;
      row.stack_position = 2;
      row.stack_size = 5;
      const result = await getSessionAuxiliaryMetadata(database([row]).db, input);
      expect(result?.associatedPr).toEqual({
        url: sessionUrl,
        number: 7,
        state: 'unknown',
        title: null,
        headSha: null,
        observations: null,
        lastSyncedAt: '2026-04-29T01:16:12.945Z',
        reviewDecision: null,
        reviewDecisionPending: true,
        platform: 'github',
        baseRef: null,
        stackNumber: null,
        stackPosition: null,
        stackSize: null,
      });
    }
  );
});

function reviewMetadata(
  overrides: {
    sandboxAllocation?: 'aws-ec2-4g';
    orgId?: string;
  } = {}
) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId,
      userId,
      ...(overrides.orgId === undefined ? {} : { orgId: overrides.orgId }),
      createdOnPlatform: 'code-review',
      billingOrigin: 'code-review',
    },
    auth: { kiloSessionId },
    repository: { type: 'github', repo: 'acme/repo', upstreamBranch: 'main' },
    workspace: {
      sandboxId: 'sbx-0123456789abcdef0123456789abcdef0123456789abcdef',
      sandboxKind: overrides.sandboxAllocation === undefined ? 'code-review' : 'isolated',
      sandboxProvider:
        overrides.sandboxAllocation === undefined ? 'cloudflare-containers' : 'aws-ec2',
      ...(overrides.sandboxAllocation === undefined
        ? {}
        : { sandboxAllocation: overrides.sandboxAllocation }),
    },
    lifecycle: { timestamp: 1, version: 1 },
  });
}

describe('getSessionHealth bot metadata reuse', () => {
  it('reuses bot runtime metadata without a getMetadata RPC', async () => {
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    harness.stub.getMetadata.mockClear();
    const binding = {
      grantId: 'e5a9ee5b-d850-44de-98a7-7ce3d320a989',
      subject: userId,
      target: 'installation:3ea229bc-d450-4a9b-972e-1616200747f0',
      organizationId: null,
      purpose: 'slack-bot',
    } as const;
    harness.stub.checkBotRuntime.mockResolvedValueOnce({ live: true, metadata });
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...harness.context,
      botWorkGrant: { binding, platform: 'slack', token: 'grant-token' },
    });

    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({ cloudAgentSessionId: sessionId });

    expect(harness.stub.checkBotRuntime).toHaveBeenCalledExactlyOnceWith(binding);
    expect(harness.stub.getMetadata).not.toHaveBeenCalled();
    expect(authorizeBotSession).toHaveBeenCalledWith(
      expect.objectContaining({ binding, sessionId, phase: 'health' })
    );
  });
});

describe('getSessionHealth bot authorization overlap', () => {
  const grantFields = { ['to' + 'ken']: 'fixture-grant' };
  const binding = {
    grantId: 'e5a9ee5b-d850-44de-98a7-7ce3d320a989',
    subject: userId,
    target: 'installation:3ea229bc-d450-4a9b-972e-1616200747f0',
    organizationId: null,
    purpose: 'slack-bot',
  } as const;

  it('overlaps bot authorization with independent health reads', async () => {
    const harness = setup('code-review');
    const metadata = reviewMetadata({ sandboxAllocation: 'aws-ec2-4g' });
    harness.stub.getMetadata.mockResolvedValue(metadata);
    harness.stub.checkBotRuntime.mockResolvedValueOnce({ live: true, metadata });
    getSandboxSelectionCapabilities.mockResolvedValue({
      enabled: true,
      options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
    });
    const gate = Promise.withResolvers<void>();
    authorizeBotSession.mockReturnValueOnce(gate.promise);
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...harness.context,
      botWorkGrant: {
        binding,
        platform: 'slack',
        ...grantFields,
      } as unknown as TRPCContext['botWorkGrant'],
    });

    const pending = caller.getSessionHealth({ cloudAgentSessionId: sessionId });
    await vi.waitFor(() => {
      expect(authorizeBotSession).toHaveBeenCalledOnce();
      expect(harness.stub.getSession).toHaveBeenCalledOnce();
      expect(harness.stub.getSandboxStatus).toHaveBeenCalledOnce();
      expect(getSandboxSelectionCapabilities).toHaveBeenCalledOnce();
    });
    expect(harness.stub.getMetadata).not.toHaveBeenCalled();

    gate.resolve();
    await expect(pending).resolves.toMatchObject({
      sandboxAllocationAuthorized: true,
    });
  });

  it('keeps authorization refusal ahead of health read errors', async () => {
    const harness = setup();
    const metadata = await harness.stub.getMetadata();
    harness.stub.getMetadata.mockClear();
    harness.stub.checkBotRuntime.mockResolvedValueOnce({ live: true, metadata });
    authorizeBotSession.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Bot grant denied' })
    );
    harness.stub.getSession.mockRejectedValueOnce(new Error('health read failed'));
    const caller = router(createSessionManagementHandlers()).createCaller({
      ...harness.context,
      botWorkGrant: {
        binding,
        platform: 'slack',
        ...grantFields,
      } as unknown as TRPCContext['botWorkGrant'],
    });

    await expect(caller.getSessionHealth({ cloudAgentSessionId: sessionId })).rejects.toMatchObject(
      { code: 'FORBIDDEN', message: 'Bot grant denied' }
    );
    expect(harness.stub.getMetadata).not.toHaveBeenCalled();
  });
});

describe('getSessionHealth code-review allocation authorization', () => {
  beforeEach(() => {
    getSandboxSelectionCapabilities.mockResolvedValue({
      enabled: true,
      options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
    });
  });

  it('reports the stored allocation and its current authorization', async () => {
    const { caller, stub } = setup('code-review');
    stub.getMetadata.mockResolvedValue(reviewMetadata({ sandboxAllocation: 'aws-ec2-4g' }));

    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({
      sandboxAllocation: 'aws-ec2-4g',
      sandboxAllocationAuthorized: true,
    });
    expect(getSandboxSelectionCapabilities).toHaveBeenCalledWith(
      expect.anything(),
      { userId, orgId: undefined },
      expect.objectContaining({ capability: 'review' })
    );
  });

  it('reports a stored allocation the owner can no longer select as unauthorized', async () => {
    getSandboxSelectionCapabilities.mockResolvedValue({ enabled: true, options: [] });
    const { caller, stub } = setup('code-review');
    stub.getMetadata.mockResolvedValue(reviewMetadata({ sandboxAllocation: 'aws-ec2-4g' }));

    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({
      sandboxAllocation: 'aws-ec2-4g',
      sandboxAllocationAuthorized: false,
    });
  });

  it('records an offer lookup failure and keeps the allocation unauthorized', async () => {
    getSandboxSelectionCapabilities.mockRejectedValueOnce(new Error('offers unavailable'));
    const { caller, stub } = setup('code-review');
    stub.getMetadata.mockResolvedValue(reviewMetadata({ sandboxAllocation: 'aws-ec2-4g' }));
    const withFields = vi.spyOn(logger, 'withFields');
    try {
      await expect(
        caller.getSessionHealth({ cloudAgentSessionId: sessionId })
      ).resolves.toMatchObject({
        sandboxAllocation: 'aws-ec2-4g',
        sandboxAllocationAuthorized: false,
      });
      expect(withFields).toHaveBeenCalledWith(
        expect.objectContaining({
          logTag: 'sandbox_allocation_authorization_lookup_failed',
          sandboxAllocation: 'aws-ec2-4g',
        })
      );
    } finally {
      withFields.mockRestore();
    }
  });

  it('authorizes the default review placement without an offer read', async () => {
    const { caller, stub } = setup('code-review');
    stub.getMetadata.mockResolvedValue(reviewMetadata());

    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.toMatchObject({ sandboxAllocationAuthorized: true });
    expect(getSandboxSelectionCapabilities).not.toHaveBeenCalled();
  });

  it('reports no authorization for a non-review session', async () => {
    const { caller } = setup('slack');

    await expect(
      caller.getSessionHealth({ cloudAgentSessionId: sessionId })
    ).resolves.not.toHaveProperty('sandboxAllocationAuthorized');
  });
});
