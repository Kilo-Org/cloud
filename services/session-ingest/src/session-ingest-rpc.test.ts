import type * as DrizzleOrm from 'drizzle-orm';
import type * as PersonalSessionTree from './services/personal-session-tree';
import type * as HostedWorkspaceSession from './services/hosted-workspace-session';
import type * as HostedDeleteLedger from './services/hosted-delete-ledger';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_SESSION_INGEST_RPC_CLOUD_AGENT,
} from '@kilocode/sts-contracts';
import { SignJWT, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: ExecutionContext;

    constructor(ctx: ExecutionContext, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('drizzle-orm', async importOriginal => {
  const actual = await importOriginal<typeof DrizzleOrm>();
  return {
    ...actual,
    desc: vi.fn(actual.desc),
    gte: vi.fn(actual.gte),
    isNotNull: vi.fn(actual.isNotNull),
    lt: vi.fn(actual.lt),
    or: vi.fn(actual.or),
  };
});

vi.mock('./dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
  CLONE_ITEM_TYPES: ['session', 'message', 'part', 'session_diff'],
}));

vi.mock('./dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(),
}));
vi.mock('./session-events', () => ({
  mapSessionEventRow: vi.fn(row => ({ id: row.session_id, updatedAt: row.updated_at })),
  notifyUserSessionEvent: vi.fn(),
}));
vi.mock('./dos/UserConnectionDO', () => ({ getUserConnectionDO: vi.fn() }));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, queryAccessibleCloudAgentSession: vi.fn() };
});

vi.mock('./services/user-session-admission', () => ({
  canCreateCliSessionForUser: vi.fn(),
  USER_SESSION_ADMISSION_ERROR: 'User session creation is not allowed',
}));
vi.mock('./ingest/metadata', () => ({ applyMetadataChanges: vi.fn() }));
vi.mock('./services/personal-session-tree', async importOriginal => {
  const actual = await importOriginal<typeof PersonalSessionTree>();
  return { ...actual, commitPersonalSessionErase: vi.fn() };
});

const hostedRpcMocks = vi.hoisted(() => ({ rows: vi.fn(), tombstone: vi.fn() }));
vi.mock('./services/hosted-workspace-session', async importOriginal => ({
  ...(await importOriginal<typeof HostedWorkspaceSession>()),
  deleteHostedWorkspaceSessionRows: hostedRpcMocks.rows,
}));
vi.mock('./services/hosted-delete-ledger', async importOriginal => ({
  ...(await importOriginal<typeof HostedDeleteLedger>()),
  tombstoneHostedDeleteRecord: hostedRpcMocks.tombstone,
}));
const personalTreeMocks = vi.hoisted(() => ({
  commit: vi.fn(),
  prepare: vi.fn(),
  confirm: vi.fn(),
  settle: vi.fn(),
}));
vi.mock('./services/personal-session-tree', async importOriginal => ({
  ...(await importOriginal<typeof PersonalSessionTree>()),
  commitPersonalSessionErase: personalTreeMocks.commit,
  prepareManagedPersonalSessionDelete: personalTreeMocks.prepare,
  confirmManagedPersonalSessionTeardown: personalTreeMocks.confirm,
  settleManagedPersonalSessionErase: personalTreeMocks.settle,
}));
vi.mock('./services/session-local-state', () => ({
  clearSessionLocalState: vi.fn(async () => undefined),
}));

import { getWorkerDb } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  decodeCloudAgentRootSessionsCursor,
  decodeCloudAgentWorkspacesCursor,
  decodeKiloSdkMessagesCursor,
  DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE,
  encodeCloudAgentRootSessionsCursor,
  encodeCloudAgentWorkspacesCursor,
  encodeKiloSdkMessagesCursor,
  getCloudAgentRootSessionMessagesSchema,
  getSessionMessagesSchema,
  MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE,
  MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES,
  MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH,
  fitsKiloSdkMessagesCursorId,
  tryEncodeKiloSdkMessagesCursor,
  cloudAgentWorktreeIdSchema,
  messageIdSchema,
  partIdSchema,
  SESSION_DELETE_RETRY,
  validateCloudAgentRootSessionsCursor,
  validateCloudAgentWorkspacesCursor,
  validateKiloSdkMessagesCursor,
  WORKSPACE_IDENTITY_CONFLICT,
  type CanGenerateTitleForCloudAgentParams,
  type SessionIngestRpcMethods,
  type SetGeneratedTitleForCloudAgentParams,
} from '@kilocode/session-ingest-contracts';
import { desc, DrizzleQueryError, gte, isNotNull, lt, or, sql, SQL } from 'drizzle-orm';
import { getSessionIngestDO } from './dos/SessionIngestDO';
import { getSessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { SessionIngestRPC } from './session-ingest-rpc';
import { cloudAgentRpc, rpcTestSigner } from './rpc-test-auth';
import type { TestSigner } from '@kilocode/sts-contracts/testing';
import { notifyUserSessionEvent } from './session-events';
import { canCreateCliSessionForUser } from './services/user-session-admission';
import { applyMetadataChanges } from './ingest/metadata';
import { commitPersonalSessionErase } from './services/personal-session-tree';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { captureLogs, expectNoLeak } from './test-fixtures/console-capture';

describe('publishCloudAgentSessionStatus', () => {
  const input = {
    sessionId: 'ses_12345678901234567890123456',
    kiloUserId: 'oauth/status-test',
    cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    status: 'busy',
    occurredAt: '2026-11-09T12:00:00.000Z',
    transitionId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
  } as const;
  const ctx = {
    waitUntil: vi.fn(),
    props: { caller: 'cloud-agent-next' },
  } as unknown as ExecutionContext;
  const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } };

  it('forwards the validated status projection with the runtime-owner fence', async () => {
    const rpc = cloudAgentRpc(ctx, env as never);
    const rename = { title: 'Renamed by the agent', transitionId: input.transitionId };
    const liveSummary = {
      step: { verb: 'editing', target: 'index.ts' },
      plan: null,
      changes: null,
      failure: null,
    } as const;
    await rpc.publishCloudAgentSessionStatus({ ...input, rename, liveSummary });
    expect(applyMetadataChanges).toHaveBeenCalledWith(
      env,
      input.kiloUserId,
      input.sessionId,
      new Map([
        ['status', 'busy'],
        ['statusOccurredAt', input.occurredAt],
        ['statusTransitionId', input.transitionId],
      ]),
      ctx,
      input.cloudAgentSessionId,
      { rename, liveSummary }
    );
  });

  it('forwards an observed branch as a metadata change beside the status', async () => {
    const rpc = cloudAgentRpc(ctx, env as never);
    await rpc.publishCloudAgentSessionStatus({ ...input, gitBranch: 'feature/switched' });
    expect(applyMetadataChanges).toHaveBeenCalledWith(
      env,
      input.kiloUserId,
      input.sessionId,
      new Map([
        ['status', 'busy'],
        ['statusOccurredAt', input.occurredAt],
        ['statusTransitionId', input.transitionId],
        ['gitBranch', 'feature/switched'],
      ]),
      ctx,
      input.cloudAgentSessionId,
      { rename: undefined, liveSummary: undefined }
    );
  });

  it.each([
    { status: 'invented' },
    { transitionId: 'invalid' },
    { occurredAt: 'not-a-date' },
    { transcript: 'not metadata' },
    { totalCostMicrodollars: -1 },
    { totalCostMicrodollars: 1.5 },
    {
      liveSummary: {
        step: { verb: 'dancing', target: null },
        plan: null,
        changes: null,
        failure: null,
      },
    },
  ])('rejects invalid publication %j', async invalid => {
    const rpc = cloudAgentRpc(ctx, env as never);
    await expect(
      rpc.publishCloudAgentSessionStatus({ ...input, ...invalid } as never)
    ).rejects.toThrow();
  });
});

describe('publishCloudAgentSessionLiveState', () => {
  const kiloUserId = 'user-1';
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const ctx = {
    waitUntil: vi.fn(),
    props: { caller: 'cloud-agent-next' },
  } as unknown as ExecutionContext;
  const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } };
  const notifySessionEvent = vi.fn(async (_event: unknown) => ({ delivered: 2 }));
  const access = vi.mocked(queryAccessibleCloudAgentSession);

  beforeEach(() => {
    vi.mocked(getUserConnectionDO).mockReturnValue({ notifySessionEvent } as never);
    access.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
  });

  it.each([
    [{ kind: 'wakeup', cloudAgentSessionId }, 'cloud.wakeup.updated'],
    [{ kind: 'background-activity', cloudAgentSessionId }, 'cloud.background.activity.changed'],
    [
      {
        kind: 'sandbox-status',
        cloudAgentSessionId,
        worktreeId: null,
        sandbox: { status: 'active' },
      },
      'cloud.sandbox.status',
    ],
  ])('fans out a %j publication as a system event', async (update, event) => {
    const rpc = cloudAgentRpc(ctx, env as never);
    await rpc.publishCloudAgentSessionLiveState({ kiloUserId, update } as never);

    expect(getUserConnectionDO).toHaveBeenCalledWith(env, { kiloUserId });
    expect(notifySessionEvent).toHaveBeenCalledTimes(1);
    expect(notifySessionEvent.mock.calls[0]?.[0]).toMatchObject({
      type: event,
      data: { v: 1, cloudAgentSessionId, organizationId: null },
    });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it('keeps the sandbox snapshot on a personal frame', async () => {
    const rpc = cloudAgentRpc(ctx, env as never);
    await rpc.publishCloudAgentSessionLiveState({
      kiloUserId,
      update: {
        kind: 'sandbox-status',
        cloudAgentSessionId,
        worktreeId: 'worktree-1',
        sandbox: { status: 'active', observedAt: 2 },
      },
    });

    expect(notifySessionEvent.mock.calls[0]?.[0]).toEqual({
      type: 'cloud.sandbox.status',
      data: {
        v: 1,
        cloudAgentSessionId,
        worktreeId: 'worktree-1',
        organizationId: null,
        sandbox: { status: 'active', observedAt: 2 },
      },
    });
  });

  it('publishes an organization sandbox frame as routing fields without the snapshot', async () => {
    access.mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org-1',
    });
    const rpc = cloudAgentRpc(ctx, env as never);
    await rpc.publishCloudAgentSessionLiveState({
      kiloUserId,
      update: {
        kind: 'sandbox-status',
        cloudAgentSessionId,
        worktreeId: 'worktree-1',
        sandbox: { status: 'active', observedAt: 2 },
      },
    });

    const event = notifySessionEvent.mock.calls[0]?.[0] as {
      type: string;
      data: Record<string, unknown>;
    };
    expect(event.type).toBe('cloud.sandbox.status');
    expect(event.data).toEqual({
      v: 1,
      cloudAgentSessionId,
      worktreeId: 'worktree-1',
      organizationId: 'org-1',
    });
    expect('sandbox' in event.data).toBe(false);
  });

  it('rejects a wakeup update that still carries a prompt', async () => {
    const rpc = cloudAgentRpc(ctx, env as never);
    await expect(
      rpc.publishCloudAgentSessionLiveState({
        kiloUserId,
        update: {
          kind: 'wakeup',
          cloudAgentSessionId,
          wakeup: { prompt: 'continue the turn' },
        },
      } as never)
    ).rejects.toThrow();
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('logs queued and delivered outcomes with the fan-out count', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const rpc = cloudAgentRpc(ctx, env as never);
      await rpc.publishCloudAgentSessionLiveState({
        kiloUserId,
        update: { kind: 'background-activity', cloudAgentSessionId },
      });
      await Promise.resolve();

      expect(log).toHaveBeenCalledWith(
        'Cloud agent live-state publication queued',
        expect.objectContaining({ outcome: 'queued', kind: 'background-activity' })
      );
      expect(log).toHaveBeenCalledWith(
        'Cloud agent live-state publication delivered',
        expect.objectContaining({ outcome: 'delivered', delivered: 2 })
      );
    } finally {
      log.mockRestore();
    }
  });

  it('carries the session organization so restricted sockets can be filtered', async () => {
    access.mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org-1',
    });
    const rpc = cloudAgentRpc(ctx, env as never);
    await rpc.publishCloudAgentSessionLiveState({
      kiloUserId,
      update: { kind: 'background-activity', cloudAgentSessionId },
    });

    expect(notifySessionEvent.mock.calls[0]?.[0]).toMatchObject({
      type: 'cloud.background.activity.changed',
      data: { v: 1, cloudAgentSessionId, organizationId: 'org-1' },
    });
  });

  it('refuses a session the user can no longer reach', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      access.mockResolvedValueOnce(null);
      const rpc = cloudAgentRpc(ctx, env as never);
      await rpc.publishCloudAgentSessionLiveState({
        kiloUserId,
        update: { kind: 'wakeup', cloudAgentSessionId },
      });

      expect(notifySessionEvent).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Refused cloud agent live-state publication',
        expect.objectContaining({ event: 'cloud_agent_live_state_push', outcome: 'refused' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('drops a publication larger than the frame bound', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rpc = cloudAgentRpc(ctx, env as never);
      await rpc.publishCloudAgentSessionLiveState({
        kiloUserId,
        update: {
          kind: 'sandbox-status',
          cloudAgentSessionId,
          worktreeId: null,
          sandbox: { blob: 'x'.repeat(40_000) },
        },
      });

      expect(notifySessionEvent).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Dropped oversized cloud agent live-state publication',
        expect.objectContaining({ event: 'cloud_agent_live_state_push', outcome: 'too_large' })
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('SessionIngestRPC caller authorization', () => {
  const methods = Object.getOwnPropertyNames(SessionIngestRPC.prototype).filter(
    (name): name is keyof SessionIngestRpcMethods => name !== 'constructor' && name !== 'fetch'
  );

  it.each([undefined, {}, { caller: 'web' }, { caller: 'cloud-agent-next', extra: true }])(
    'refuses %j on every RPC method before processing input',
    async props => {
      const rpc = new SessionIngestRPC({ props } as ExecutionContext, {} as never);
      expect(methods).toHaveLength(32);
      for (const method of methods) {
        await expect(Reflect.apply(rpc[method], rpc, [{}])).rejects.toThrow(
          'Session Ingest RPC caller refused'
        );
      }
    }
  );

  it('refuses tokenless calls on every RPC method', async () => {
    const rpc = new SessionIngestRPC(
      { props: { caller: 'cloud-agent-next' } } as ExecutionContext,
      {} as never
    );
    for (const method of methods) {
      await expect(Reflect.apply(rpc[method], rpc, [{}])).rejects.toThrow(
        'Session Ingest RPC caller refused'
      );
    }
  });
});

describe('SessionIngestRPC STS authorization', () => {
  const issuer = STS_ISSUERS.production;
  const { audience, scope } = STS_SESSION_INGEST_RPC_CLOUD_AGENT;
  const params = {
    kiloUserId: 'usr_owner',
    kiloSessionId: 'ses_12345678901234567890123456',
  };
  const mapping = { cloudAgentSessionId: 'agent_owned_root' };
  const refused = 'Session Ingest RPC caller refused';
  const unavailable = 'Session Ingest RPC authentication unavailable';
  let privateKey: CryptoKey;
  let kid: string;
  let jwks: TestSigner['jwks'];

  beforeAll(async () => {
    // The fixture's signer: the receiver keeps the production key set it loaded first.
    const signer = await rpcTestSigner();
    privateKey = signer.privateKey;
    kid = signer.kid;
    jwks = signer.jwks;
  });

  beforeEach(() => {
    vi.mocked(getWorkerDb).mockClear();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${issuer}/.well-known/jwks.json`) return Response.json(jwks);
      if (url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) {
        return new Response(null, { status: 503 });
      }
      throw new Error('Unexpected JWKS request');
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function token(overrides: Record<string, unknown> = {}, signingKey = privateKey) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: audience,
      sub: 'service:cloud-agent-next',
      client_id: 'cloud-agent-next',
      req: 'cloud-agent-next',
      scope,
      env: 'production',
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      ...overrides,
    })
      .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
      .sign(signingKey);
  }

  function rpcFor(environment = 'production', stsIssuer?: string, caller = 'cloud-agent-next') {
    vi.mocked(getWorkerDb).mockReturnValue(makeDbFakes([mapping]).db as never);
    return new SessionIngestRPC(
      { props: { caller }, waitUntil: () => undefined } as unknown as ExecutionContext,
      {
        STS_ENVIRONMENT: environment,
        STS_ISSUER: stsIssuer,
        HYPERDRIVE: { connectionString: 'postgres://test' },
      } as never
    );
  }

  it('returns the owned tenant mapping with a valid token', async () => {
    await expect(
      rpcFor().resolveTenantCloudAgentRootSession(null, params, await token())
    ).resolves.toEqual(mapping);
  });

  it('refuses a tokenless call before DB access', async () => {
    await expect(rpcFor().resolveTenantCloudAgentRootSession(null, params)).rejects.toThrow(
      refused
    );
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('checks workspace visibility without requiring a second token', async () => {
    const rpc = rpcFor();
    const { db } = makeWorkspaceDbFakes([[], []]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    await expect(
      rpc.getCloudAgentWorkspaceStatus(
        {
          kiloUserId: params.kiloUserId,
          workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
        },
        await token()
      )
    ).resolves.toBeNull();
  });

  describe('refusal', () => {
    it.each([
      ['wrong scope', { scope: 'different:scope' }],
      ['wrong workload', { sub: 'service:web', client_id: 'web', req: 'web' }],
    ] as const)('refuses a signed token with %s before DB access', async (_label, claims) => {
      await expect(
        rpcFor().resolveTenantCloudAgentRootSession(null, params, await token(claims))
      ).rejects.toThrow(refused);
      expect(getWorkerDb).not.toHaveBeenCalled();
    });

    it('refuses a token signed with an unrelated key before DB access', async () => {
      const { privateKey: unrelatedKey } = await generateKeyPair('EdDSA');
      await expect(
        rpcFor().resolveTenantCloudAgentRootSession(null, params, await token({}, unrelatedKey))
      ).rejects.toThrow(refused);
      expect(getWorkerDb).not.toHaveBeenCalled();
    });

    it('refuses a valid token when binding caller props are not cloud-agent-next', async () => {
      const rpc = rpcFor('production', undefined, 'web');
      await expect(
        rpc.resolveTenantCloudAgentRootSession(null, params, await token())
      ).rejects.toThrow(refused);
      expect(getWorkerDb).not.toHaveBeenCalled();
    });
  });

  it('reports a JWKS outage as unavailable without falling back to the binding caller', async () => {
    const rpc = rpcFor('development', LOCAL_STS_ISSUER);
    const auth = await token({ iss: LOCAL_STS_ISSUER, env: 'development' });
    await expect(rpc.resolveTenantCloudAgentRootSession(null, params, auth)).rejects.toThrow(
      unavailable
    );
    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});

describe('worktree deletion RPC diagnostics', () => {
  const params = {
    worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
    kiloUserId: 'user-1',
  } as const;

  it('does not report an E-prefixed errno chain as a SQLSTATE', async () => {
    const cause = Object.assign(new Error('fixture socket message'), { code: 'EPIPE' });
    const failure = new DrizzleQueryError('select $1 as fixture', ['fixture-param'], cause);
    const transaction = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getWorkerDb).mockReturnValueOnce({ transaction } as never);
    const rpc = cloudAgentRpc(
      { props: { caller: 'cloud-agent-next' } } as ExecutionContext,
      {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
      } as never
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(rpc.beginCloudAgentWorktreeDeletion(params)).rejects.toBe(failure);
      expect(errorLog.mock.calls).toStrictEqual([
        [
          {
            event: 'cloud_agent_worktree_deletion_failed',
            method: 'beginCloudAgentWorktreeDeletion',
            worktreeId: params.worktreeId,
            errorClass: 'DrizzleQueryError',
            sqlState: null,
          },
        ],
      ]);
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
    }
  });

  it('reports a SQLSTATE reached through an originalError wrapper', async () => {
    const failure = Object.assign(new Error('fixture database message'), {
      originalError: { code: '57P01' },
    });
    const transaction = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getWorkerDb).mockReturnValueOnce({ transaction } as never);
    const rpc = cloudAgentRpc(
      { props: { caller: 'cloud-agent-next' } } as ExecutionContext,
      {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
      } as never
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(rpc.beginCloudAgentWorktreeDeletion(params)).rejects.toBe(failure);
      expect(errorLog.mock.calls).toStrictEqual([
        [
          {
            event: 'cloud_agent_worktree_deletion_failed',
            method: 'beginCloudAgentWorktreeDeletion',
            worktreeId: params.worktreeId,
            errorClass: 'Error',
            sqlState: '57P01',
          },
        ],
      ]);
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
    }
  });

  it('logs only safe database diagnostics and rethrows the original failure', async () => {
    const cause = Object.assign(new Error('fixture database message'), {
      code: '57P01',
      detail: 'fixture database detail',
    });
    const failure = new DrizzleQueryError('select $1 as fixture', ['fixture-param'], cause);
    const transaction = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getWorkerDb).mockReturnValueOnce({ transaction } as never);
    const rpc = cloudAgentRpc(
      { props: { caller: 'cloud-agent-next' } } as ExecutionContext,
      {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
      } as never
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(rpc.beginCloudAgentWorktreeDeletion(params)).rejects.toBe(failure);
      expect(transaction).toHaveBeenCalledOnce();
      expect(errorLog.mock.calls).toStrictEqual([
        [
          {
            event: 'cloud_agent_worktree_deletion_failed',
            method: 'beginCloudAgentWorktreeDeletion',
            worktreeId: params.worktreeId,
            errorClass: 'DrizzleQueryError',
            sqlState: '57P01',
          },
        ],
      ]);
      const logged = JSON.stringify([...errorLog.mock.calls, ...warnLog.mock.calls]);
      for (const excluded of [
        cause.message,
        cause.detail,
        failure.query,
        failure.params[0],
        params.kiloUserId,
      ]) {
        expect(logged).not.toContain(excluded);
      }
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
    }
  });
});

const sdkSessionInfoFixture = {
  id: 'ses_12345678901234567890123456',
  slug: 'quiet-forest',
  projectID: 'project-cloud-agent',
  directory: '/workspace/cloud-agent',
  title: 'SDK attach session',
  agent: 'build',
  model: { id: 'anthropic/claude-sonnet-4', providerID: 'openrouter' },
  version: '7.2.52',
  time: { created: 1761000000000, updated: 1761000001000 },
};

const sdkUserMessageFixture = {
  id: 'msg_user_01',
  sessionID: sdkSessionInfoFixture.id,
  role: 'user' as const,
  time: { created: 1761000000100 },
  agent: 'build',
  model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
};
const sdkTextPartFixture = {
  id: 'prt_user_01',
  sessionID: sdkSessionInfoFixture.id,
  messageID: sdkUserMessageFixture.id,
  type: 'text' as const,
  text: 'Attach to this persisted turn',
};
const sdkStoredMessageFixture = { info: sdkUserMessageFixture, parts: [sdkTextPartFixture] };

type MappingRow = {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  workspaceId?: string | null;
  userId?: string;
  organizationId?: string | null;
  title?: string | null;
  gitUrl?: string | null;
  gitBranch?: string | null;
  profileId?: string | null;
  createdOnPlatform?: string;
  createdAt?: string;
  updatedAt?: string;
};

type WorkspaceRow = {
  workspaceId: string | null;
  userId: string;
  organizationId: string | null;
  name: string | null;
  gitUrl: string | null;
  worktreeGitBranch: string | null;
  rootSessionGitBranch: string | null;
  profileId: string | null;
  deletionStartedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
};

type SessionTitleRow = {
  session_id: string;
  kilo_user_id: string;
  title: string | null;
  updated_at: string;
};

function makeSessionTitleDbFakes(params: {
  existing?: SessionTitleRow;
  updated?: SessionTitleRow;
}) {
  let selectCondition: SQL | undefined;
  let updateCondition: SQL | undefined;
  const select = {
    from: vi.fn(() => select),
    where: vi.fn((condition: SQL) => {
      selectCondition = condition;
      return select;
    }),
    limit: vi.fn(async () => (params.existing ? [params.existing] : [])),
  };
  const updateSet = vi.fn((_values: unknown) => update);
  const update = {
    set: updateSet,
    where: vi.fn((condition: SQL) => {
      updateCondition = condition;
      return update;
    }),
    returning: vi.fn(async () => (params.updated ? [params.updated] : [])),
  };
  const db = {
    select: vi.fn(() => select),
    update: vi.fn(() => update),
  };
  return {
    db,
    selectCondition: () => selectCondition,
    updateCondition: () => updateCondition,
    updateSet,
  };
}

type TitleEligibilitySessionRow = {
  session_id: string;
  title: string | null;
  cloud_agent_worktree_id: string | null;
  organization_id: string | null;
};

type TitleEligibilityEarliestRootRow = {
  session_id: string;
  title: string | null;
  workspace_name: string | null;
};

function makeCanGenerateTitleDbFakes(params: {
  current?: TitleEligibilitySessionRow;
  earliestRoot?: TitleEligibilityEarliestRootRow;
}) {
  const currentWhereConditions: SQL[] = [];
  const currentLimits: number[] = [];
  const currentBuilder = {
    from: vi.fn(() => currentBuilder),
    where: vi.fn((condition: SQL) => {
      currentWhereConditions.push(condition);
      return currentBuilder;
    }),
    limit: vi.fn(async (limit: number) => {
      currentLimits.push(limit);
      return params.current ? [params.current] : [];
    }),
  };

  const earliestWhereConditions: SQL[] = [];
  const earliestJoinConditions: SQL[] = [];
  const earliestJoinTables: unknown[] = [];
  const earliestOrder: unknown[] = [];
  const earliestLimits: number[] = [];
  const earliestRootBuilder = {
    from: vi.fn(() => earliestRootBuilder),
    leftJoin: vi.fn((table: unknown, condition: SQL) => {
      earliestJoinTables.push(table);
      earliestJoinConditions.push(condition);
      return earliestRootBuilder;
    }),
    where: vi.fn((condition: SQL) => {
      earliestWhereConditions.push(condition);
      return earliestRootBuilder;
    }),
    orderBy: vi.fn((...args: unknown[]) => {
      earliestOrder.push(...args);
      return earliestRootBuilder;
    }),
    limit: vi.fn(async (limit: number) => {
      earliestLimits.push(limit);
      return params.earliestRoot ? [params.earliestRoot] : [];
    }),
  };

  const select = vi.fn(() =>
    select.mock.calls.length === 1 ? currentBuilder : earliestRootBuilder
  );
  const db = { select };
  return {
    db,
    currentWhereConditions,
    currentLimits,
    earliestWhereConditions,
    earliestJoinConditions,
    earliestJoinTables,
    earliestOrder,
    earliestLimits,
  };
}

function makeWorkspaceDbFakes(results: unknown[][], zeroChatResults: unknown[][] = []) {
  const queuedResults = [...results];
  const queuedZeroChat = [...zeroChatResults];
  const whereConditions: SQL[] = [];
  const havingConditions: Array<SQL | undefined> = [];
  const builders: Array<Record<string, ReturnType<typeof vi.fn>>> = [];
  const queryDb = {
    select: vi.fn((columns?: Record<string, unknown>) => {
      // The zero-chat workspace query is the only select that projects a
      // worktree `gitUrl`, `gitBranch` and `name` without a session aggregate.
      const zeroChat =
        columns !== undefined && 'gitUrl' in columns && 'gitBranch' in columns && 'name' in columns;
      const rows = zeroChat ? (queuedZeroChat.shift() ?? []) : (queuedResults.shift() ?? []);
      const builder = {
        from: vi.fn(() => builder),
        leftJoin: vi.fn(() => builder),
        where: vi.fn((condition: SQL) => {
          whereConditions.push(condition);
          return builder;
        }),
        groupBy: vi.fn(() => builder),
        having: vi.fn((condition: SQL | undefined) => {
          havingConditions.push(condition);
          return builder;
        }),
        orderBy: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        as: vi.fn(() => ({
          rank: sql<number>`rank`,
          workspaceId: sql<string>`workspace_id`,
        })),
        then: vi.fn((resolve: (value: unknown) => unknown) => resolve(rows)),
      };
      builders.push(builder);
      return builder;
    }),
  };
  const db = {
    ...queryDb,
    transaction: vi.fn((run: (tx: typeof queryDb) => unknown) => run(queryDb)),
  };
  return { db, builders, havingConditions, whereConditions };
}

function makeDbFakes(rows: MappingRow[]) {
  const selectResult = vi.fn(async () => rows);
  let whereCondition: SQL | undefined;
  const select = {
    from: vi.fn(() => select),
    leftJoin: vi.fn((_table: unknown, _condition?: unknown) => select),
    where: vi.fn((condition: SQL) => {
      whereCondition = condition;
      return select;
    }),
    orderBy: vi.fn(() => select),
    limit: vi.fn(() => select),
    unionAll: vi.fn(async () => (await selectResult()).map(row => ({ sourcePriority: 1, ...row }))),
    then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
  };
  const db = {
    select: vi.fn(() => select),
  };
  return { db, select, selectResult, whereCondition: () => whereCondition };
}

function makeRpc(
  db: ReturnType<typeof makeDbFakes>['db'] | ReturnType<typeof makeWorkspaceDbFakes>['db']
) {
  vi.mocked(getWorkerDb).mockReturnValue(db as never);
  const ctx = {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: { caller: 'cloud-agent-next' },
  } as unknown as ConstructorParameters<typeof SessionIngestRPC>[0];
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://test' },
  } as unknown as ConstructorParameters<typeof SessionIngestRPC>[1];
  return cloudAgentRpc(ctx, env);
}

function makeRootWriteDb(params: {
  created?: Record<string, unknown>;
  existing?: Record<string, unknown>;
  member?: boolean;
  retired?: boolean;
}) {
  const values = vi.fn(() => insert);
  const insert = {
    values,
    onConflictDoNothing: vi.fn(() => insert),
    returning: vi.fn(async () => (params.created ? [params.created] : [])),
  };
  let worktree: Record<string, unknown> | undefined;
  let selectedTable: unknown;
  const select = {
    from: vi.fn((table: unknown) => {
      selectedTable = table;
      return select;
    }),
    innerJoin: vi.fn(() => select),
    where: vi.fn(() => select),
    limit: vi.fn(() => select),
    for: vi.fn(async () =>
      selectedTable === cli_session_retirements
        ? params.retired
          ? [{ session_id: 'retired' }]
          : []
        : selectedTable === cloud_agent_worktrees
          ? worktree
            ? [worktree]
            : []
          : params.existing
            ? [params.existing]
            : []
    ),
    then: (resolve: (rows: unknown[]) => unknown) =>
      resolve(
        selectedTable === organization_memberships && params.member !== false
          ? [{ id: 'membership' }]
          : selectedTable === cli_session_retirements && params.retired === true
            ? [{ session_id: 'retired' }]
            : []
      ),
  };
  const worktreeInsert = {
    values: (values: Record<string, unknown>) => {
      worktree = {
        ...values,
        deletion_started_at: null,
        deletion_completed_at: null,
        runtime_locations: [],
      };
      return { onConflictDoNothing: async () => undefined };
    },
  };
  const updateSet = vi.fn((_values: unknown) => update);
  const update = {
    set: updateSet,
    where: vi.fn(() => update),
    returning: vi.fn(async () => (params.existing ? [params.existing] : [])),
  };
  const tx = {
    execute: vi.fn(),
    insert: vi.fn((table: unknown) => (table === cloud_agent_worktrees ? worktreeInsert : insert)),
    select: vi.fn(() => select),
    update: vi.fn(() => update),
    // Worktree registration opens a nested transaction (a savepoint) on the root write.
    transaction: vi.fn(async (callback: (nested: unknown) => unknown) => callback(tx)),
  };
  return {
    db: { select: vi.fn(() => select), transaction: vi.fn(async callback => callback(tx)) },
    values,
    updateSet,
    select,
  };
}

describe('cloudAgentWorktreeIdSchema', () => {
  it('accepts a canonical worktree UUID', () => {
    expect(cloudAgentWorktreeIdSchema.parse('worktree_11111111-1111-4111-8111-111111111111')).toBe(
      'worktree_11111111-1111-4111-8111-111111111111'
    );
  });

  it.each([
    'workspace_11111111-1111-4111-8111-111111111111',
    'worktree_11111111-1111-4111-8111-111111111111/../other',
    'worktree_11111111-1111-1111-1111-111111111111',
    'worktree_11111111-1111-4111-8111-11111111111',
  ])('rejects malformed worktree ID %s', value => {
    expect(cloudAgentWorktreeIdSchema.safeParse(value).success).toBe(false);
  });
});

describe('createSessionForCloudAgent', () => {
  const params = {
    sessionId: 'ses_12345678901234567890123456',
    kiloUserId: 'usr_test',
    cloudAgentSessionId: 'cloud-agent-session-1',
    organizationId: '11111111-1111-4111-8111-111111111111',
    createdOnPlatform: 'cloud-agent',
  };

  beforeEach(() => {
    vi.mocked(canCreateCliSessionForUser).mockReset().mockResolvedValue(true);
    // The availability probe runs before every create; default it to an
    // available destination so each test opts into the refusal.
    vi.mocked(getSessionIngestDO)
      .mockReset()
      .mockReturnValue({
        isDeleted: vi.fn(async () => false),
      } as never);
  });

  it('creates a root with both Cloud Agent identity columns', async () => {
    const row = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const fake = makeRootWriteDb({ created: row });
    const rpc = makeRpc(fake.db as never);

    await rpc.createSessionForCloudAgent(params);

    expect(fake.values).toHaveBeenCalledWith(
      expect.objectContaining({
        cloud_agent_session_id: params.cloudAgentSessionId,
        cloud_agent_session_scope_id: params.cloudAgentSessionId,
        cloud_agent_worktree_id: null,
      })
    );
  });

  it('persists the resolved profileId on the created root', async () => {
    const profileId = '22222222-2222-4222-8222-222222222222';
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);

    await rpc.createSessionForCloudAgent({ ...params, profileId });

    expect(fake.values).toHaveBeenCalledWith(expect.objectContaining({ profile_id: profileId }));
  });

  it('writes a null profile_id when the caller sends none', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);

    await rpc.createSessionForCloudAgent(params);

    expect(fake.values).toHaveBeenCalledWith(expect.objectContaining({ profile_id: null }));
  });

  it('records the organization when the acting user is a member', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: params.sessionId, copiedItemCount: 0 },
    });
    expect(fake.values).toHaveBeenCalledWith(
      expect.objectContaining({ organization_id: params.organizationId })
    );
  });

  it('rejects an organization the acting user does not belong to before any write', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId }, member: false });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
      status: 'rejected',
      code: 'organization_access_denied',
    });
    expect(fake.values).not.toHaveBeenCalled();
  });

  it('skips the membership query for a personal create', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);
    const { organizationId: _organizationId, ...personalParams } = params;

    await rpc.createSessionForCloudAgent(personalParams);

    expect(fake.select.from).not.toHaveBeenCalledWith(organization_memberships);
  });

  it('persists the worktree ID when creating a grouped root', async () => {
    const cloudAgentWorktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const row = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      cloud_agent_worktree_id: cloudAgentWorktreeId,
      organization_id: params.organizationId,
      parent_session_id: null,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const fake = makeRootWriteDb({ created: row });
    const rpc = makeRpc(fake.db as never);

    await rpc.createSessionForCloudAgent({ ...params, cloudAgentWorktreeId });

    expect(fake.values).toHaveBeenCalledWith(
      expect.objectContaining({ cloud_agent_worktree_id: cloudAgentWorktreeId })
    );
  });

  it('rejects a malformed worktree ID before any session write', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.createSessionForCloudAgent({
        ...params,
        cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111/../other',
      })
    ).rejects.toThrow();
    expect(fake.values).not.toHaveBeenCalled();
  });

  it('refuses to claim an existing non-Cloud-Agent session as a root', async () => {
    const fake = makeRootWriteDb({
      existing: {
        session_id: params.sessionId,
        kilo_user_id: params.kiloUserId,
        cloud_agent_session_id: null,
        cloud_agent_session_scope_id: null,
        organization_id: null,
        parent_session_id: null,
      },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).rejects.toThrow(
      'Cloud Agent root session identity conflict'
    );
  });

  it('rejects a blocked or missing user before any session write', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    vi.mocked(canCreateCliSessionForUser).mockResolvedValueOnce(false);
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).rejects.toThrow(
      'User session creation is not allowed'
    );
    expect(fake.values).not.toHaveBeenCalled();
  });

  it('refuses to change the payer organization of an existing root', async () => {
    const fake = makeRootWriteDb({
      existing: {
        session_id: params.sessionId,
        kilo_user_id: params.kiloUserId,
        cloud_agent_session_id: params.cloudAgentSessionId,
        cloud_agent_session_scope_id: params.cloudAgentSessionId,
        organization_id: null,
        parent_session_id: null,
      },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).rejects.toThrow(
      'Cloud Agent root session identity conflict'
    );
  });

  it('refuses to remove the payer organization of an existing root', async () => {
    const fake = makeRootWriteDb({
      existing: {
        session_id: params.sessionId,
        kilo_user_id: params.kiloUserId,
        cloud_agent_session_id: params.cloudAgentSessionId,
        cloud_agent_session_scope_id: params.cloudAgentSessionId,
        organization_id: params.organizationId,
        parent_session_id: null,
      },
    });
    const rpc = makeRpc(fake.db as never);
    const { organizationId: _organizationId, ...personalParams } = params;

    await expect(rpc.createSessionForCloudAgent(personalParams)).rejects.toThrow(
      'Cloud Agent root session identity conflict'
    );
  });

  it('accepts an idempotent retry with the same payer organization', async () => {
    const existing = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
    };
    const fake = makeRootWriteDb({ existing });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: params.sessionId, copiedItemCount: 0 },
    });
    expect(fake.values).toHaveBeenCalledTimes(1);
  });

  it('accepts an idempotent retry with the same immutable worktree', async () => {
    const cloudAgentWorktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
    const existing = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      cloud_agent_worktree_id: cloudAgentWorktreeId,
      organization_id: params.organizationId,
      parent_session_id: null,
    };
    const fake = makeRootWriteDb({ existing });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.createSessionForCloudAgent({ ...params, cloudAgentWorktreeId })
    ).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: params.sessionId, copiedItemCount: 0 },
    });
    expect(fake.updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ cloud_agent_worktree_id: expect.anything() })
    );
  });

  it.each([
    {
      stored: null,
      requested: 'worktree_11111111-1111-4111-8111-111111111111',
    },
    {
      stored: 'worktree_11111111-1111-4111-8111-111111111111',
      requested: undefined,
    },
    {
      stored: 'worktree_11111111-1111-4111-8111-111111111111',
      requested: 'worktree_22222222-2222-4222-8222-222222222222',
    },
  ] as const)(
    'refuses to change an existing root worktree from $stored to $requested',
    async values => {
      const fake = makeRootWriteDb({
        existing: {
          session_id: params.sessionId,
          kilo_user_id: params.kiloUserId,
          cloud_agent_session_id: params.cloudAgentSessionId,
          cloud_agent_session_scope_id: params.cloudAgentSessionId,
          cloud_agent_worktree_id: values.stored,
          organization_id: params.organizationId,
          parent_session_id: null,
        },
      });
      const rpc = makeRpc(fake.db as never);

      await expect(
        rpc.createSessionForCloudAgent({
          ...params,
          ...(values.requested === undefined ? {} : { cloudAgentWorktreeId: values.requested }),
        })
      ).rejects.toThrow('Cloud Agent root session identity conflict');
      expect(fake.updateSet).not.toHaveBeenCalled();
    }
  );

  it('accepts an idempotent retry for a personal root', async () => {
    const { organizationId: _organizationId, ...personalParams } = params;
    const existing = {
      session_id: personalParams.sessionId,
      kilo_user_id: personalParams.kiloUserId,
      cloud_agent_session_id: personalParams.cloudAgentSessionId,
      cloud_agent_session_scope_id: personalParams.cloudAgentSessionId,
      organization_id: null,
      parent_session_id: null,
    };
    const fake = makeRootWriteDb({ existing });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(personalParams)).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: personalParams.sessionId, copiedItemCount: 0 },
    });
    expect(fake.values).toHaveBeenCalledTimes(1);
  });

  it('persists a normalized git_url on first insert', async () => {
    const row = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      git_url: 'https://github.com/acme/repo',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const fake = makeRootWriteDb({ created: row });
    const rpc = makeRpc(fake.db as never);

    await rpc.createSessionForCloudAgent({ ...params, gitUrl: 'https://github.com/acme/repo.git' });

    expect(fake.values).toHaveBeenCalledWith(
      expect.objectContaining({ git_url: 'https://github.com/acme/repo' })
    );
  });

  it('accepts an identical repository retry without rewriting git_url', async () => {
    const existing = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      git_url: 'https://github.com/acme/repo',
    };
    const fake = makeRootWriteDb({ existing });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.createSessionForCloudAgent({ ...params, gitUrl: 'https://github.com/acme/repo.git' })
    ).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: params.sessionId, copiedItemCount: 0 },
    });
    expect(fake.values).toHaveBeenCalledTimes(1);
    const setArg = fake.updateSet.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).not.toHaveProperty('git_url');
  });

  it('leaves an existing repository unchanged when old workers omit gitUrl', async () => {
    const existing = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      git_url: 'https://github.com/acme/repo',
    };
    const fake = makeRootWriteDb({ existing });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: params.sessionId, copiedItemCount: 0 },
    });
    expect(fake.values).toHaveBeenCalledTimes(1);
    const setArg = fake.updateSet.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).not.toHaveProperty('git_url');
  });

  it('heals a null repository URL to the input URL and invalidates the access cache', async () => {
    const existing = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      git_url: null,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const fake = makeRootWriteDb({ existing });
    const cacheRemove = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({ remove: cacheRemove } as never);
    const rpc = makeRpc(fake.db as never);

    await rpc.createSessionForCloudAgent({ ...params, gitUrl: 'https://github.com/acme/repo.git' });

    expect(fake.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ git_url: 'https://github.com/acme/repo' })
    );
    expect(cacheRemove).toHaveBeenCalledWith(params.sessionId);
    expect(notifyUserSessionEvent).toHaveBeenCalledWith(
      expect.anything(),
      params.kiloUserId,
      expect.objectContaining({ type: 'session.updated' }),
      expect.anything()
    );
  });

  it('rejects a conflicting repository URL', async () => {
    const existing = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      git_url: 'https://github.com/acme/repo',
    };
    const fake = makeRootWriteDb({ existing });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.createSessionForCloudAgent({ ...params, gitUrl: 'https://github.com/other/repo' })
    ).rejects.toThrow('Cloud Agent root session identity conflict');
  });

  it('refuses an unavailable destination before writing anything', async () => {
    const row = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const fake = makeRootWriteDb({ created: row });
    const rpc = makeRpc(fake.db as never);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      isDeleted: vi.fn(async () => true),
    } as never);

    await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
      status: 'rejected',
      code: 'session_retired',
    });
    expect(fake.values).not.toHaveBeenCalled();
  });

  it('refuses an unavailable clone destination before reading the source', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);
    const isDeleted = vi.fn(async () => true);
    vi.mocked(getSessionIngestDO).mockReturnValue({ isDeleted } as never);

    await expect(
      rpc.createSessionForCloudAgent({
        ...params,
        cloneFromKiloSessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      })
    ).resolves.toEqual({ status: 'rejected', code: 'session_retired' });
    expect(isDeleted).toHaveBeenCalledOnce();
    expect(fake.values).not.toHaveBeenCalled();
  });

  it('refuses an ID with a committed retirement', async () => {
    const row = {
      session_id: params.sessionId,
      kilo_user_id: params.kiloUserId,
      cloud_agent_session_id: params.cloudAgentSessionId,
      cloud_agent_session_scope_id: params.cloudAgentSessionId,
      organization_id: params.organizationId,
      parent_session_id: null,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const fake = makeRootWriteDb({ created: row, retired: true });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
      status: 'rejected',
      code: 'session_retired',
    });
    expect(fake.values).not.toHaveBeenCalled();
  });

  it('keeps root creation available on a DO probe outage', async () => {
    const fake = makeRootWriteDb({ created: { session_id: params.sessionId } });
    const rpc = makeRpc(fake.db as never);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      isRetired: vi.fn(async () => {
        throw new Error('probe unavailable');
      }),
    } as never);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
        status: 'ready',
        clone: { sessionId: params.sessionId, copiedItemCount: 0 },
      });
      expect(fake.values).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: params.sessionId })
      );
    } finally {
      log.mockRestore();
    }
  });
});

describe('setGeneratedTitleForCloudAgent', () => {
  const sessionId = sdkSessionInfoFixture.id;
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const existingRow: SessionTitleRow = {
    session_id: sessionId,
    kilo_user_id: 'usr_owner',
    title: 'New session - 2026-08-04T10:00:00.000Z',
    updated_at: '2026-08-04T10:00:00.000Z',
  };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('applies a generated title scoped to the Cloud Agent session and emits session.updated', async () => {
    const fake = makeSessionTitleDbFakes({
      existing: existingRow,
      updated: { ...existingRow, title: 'Fix the login redirect' },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.setGeneratedTitleForCloudAgent({
        sessionId,
        kiloUserId: 'usr_owner',
        cloudAgentSessionId,
        title: 'Fix the login redirect',
      })
    ).resolves.toEqual({ applied: true });

    const updateSet = fake.updateSet.mock.calls[0]?.[0] as {
      title?: unknown;
      updated_at?: unknown;
    };
    expect(updateSet.title).toBe('Fix the login redirect');
    expect(updateSet.updated_at).toBeInstanceOf(SQL);
    expect(new PgDialect().sqlToQuery(updateSet.updated_at as SQL).sql).toBe(
      '"cli_sessions_v2"."updated_at"'
    );
    const selectQuery = new PgDialect().sqlToQuery(fake.selectCondition()!);
    expect(selectQuery.sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" = $');
    expect(selectQuery.params).toEqual(
      expect.arrayContaining([sessionId, 'usr_owner', cloudAgentSessionId])
    );
    const updateQuery = new PgDialect().sqlToQuery(fake.updateCondition()!);
    expect(updateQuery.sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" = $');
    expect(updateQuery.sql).toContain('"cli_sessions_v2"."title" = $');
    expect(updateQuery.params).toEqual(
      expect.arrayContaining([sessionId, 'usr_owner', cloudAgentSessionId, existingRow.title])
    );
    expect(notifyUserSessionEvent).toHaveBeenCalledWith(
      expect.anything(),
      'usr_owner',
      {
        type: 'session.updated',
        data: {
          source: 'v2',
          session: { id: sessionId, updatedAt: existingRow.updated_at },
          changedAt: existingRow.updated_at,
        },
      },
      expect.anything()
    );
  });

  it('trims the generated title before persisting it', async () => {
    const fake = makeSessionTitleDbFakes({
      existing: existingRow,
      updated: { ...existingRow, title: 'Fix the login redirect' },
    });
    const rpc = makeRpc(fake.db as never);

    await rpc.setGeneratedTitleForCloudAgent({
      sessionId,
      kiloUserId: 'usr_owner',
      cloudAgentSessionId,
      title: '  Fix the login redirect  ',
    });

    expect(fake.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Fix the login redirect' })
    );
  });

  it('returns applied false without a write or event when the session is not found', async () => {
    const fake = makeSessionTitleDbFakes({});
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.setGeneratedTitleForCloudAgent({
        sessionId,
        kiloUserId: 'usr_owner',
        cloudAgentSessionId,
        title: 'Fix the login redirect',
      })
    ).resolves.toEqual({ applied: false });

    expect(fake.db.update).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it('returns applied false when the title is no longer the creation placeholder', async () => {
    const fake = makeSessionTitleDbFakes({
      existing: { ...existingRow, title: 'User chosen title' },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.setGeneratedTitleForCloudAgent({
        sessionId,
        kiloUserId: 'usr_owner',
        cloudAgentSessionId,
        title: 'Fix the login redirect',
      })
    ).resolves.toEqual({ applied: false });

    expect(fake.db.update).not.toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it('returns applied false without an event when the guarded write loses the race', async () => {
    const fake = makeSessionTitleDbFakes({ existing: existingRow });
    const rpc = makeRpc(fake.db as never);

    await expect(
      rpc.setGeneratedTitleForCloudAgent({
        sessionId,
        kiloUserId: 'usr_owner',
        cloudAgentSessionId,
        title: 'Fix the login redirect',
      })
    ).resolves.toEqual({ applied: false });

    expect(fake.db.update).toHaveBeenCalled();
    expect(notifyUserSessionEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['not-a-session', cloudAgentSessionId, 'Title'],
    [sessionId, 'workspace_not-a-uuid', 'Title'],
    [sessionId, cloudAgentSessionId, ''],
    [sessionId, cloudAgentSessionId, 'x'.repeat(201)],
  ])(
    'rejects invalid input before opening the database',
    async (badSessionId, badCloudId, title) => {
      const fake = makeSessionTitleDbFakes({ existing: existingRow });
      const rpc = makeRpc(fake.db as never);
      vi.mocked(getWorkerDb).mockClear();

      await expect(
        rpc.setGeneratedTitleForCloudAgent({
          sessionId: badSessionId,
          kiloUserId: 'usr_owner',
          cloudAgentSessionId:
            badCloudId as SetGeneratedTitleForCloudAgentParams['cloudAgentSessionId'],
          title,
        })
      ).rejects.toThrow();

      expect(getWorkerDb).not.toHaveBeenCalled();
    }
  );
});

describe('canGenerateTitleForCloudAgent', () => {
  const sessionId = sdkSessionInfoFixture.id;
  const secondarySessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
  const kiloUserId = 'usr_owner';
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
  const organizationId = '22222222-2222-4222-8222-222222222222';
  const placeholderTitle = 'New session - 2026-08-04T10:00:00.000Z';

  const current: TitleEligibilitySessionRow = {
    session_id: sessionId,
    title: placeholderTitle,
    cloud_agent_worktree_id: worktreeId,
    organization_id: organizationId,
  };

  function makeParams(
    overrides: Partial<CanGenerateTitleForCloudAgentParams> = {}
  ): CanGenerateTitleForCloudAgentParams {
    return { sessionId, kiloUserId, cloudAgentSessionId, ...overrides };
  }

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('allows the earliest root with a placeholder title and no explicit workspace name', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: { session_id: sessionId, title: placeholderTitle, workspace_name: null },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(true);

    expect(fake.currentLimits).toEqual([1]);
    expect(fake.earliestLimits).toEqual([1]);
  });

  it('treats an empty workspace name as untitled', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: { session_id: sessionId, title: placeholderTitle, workspace_name: '' },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(true);
  });

  it('refuses a secondary root even when its title is still a placeholder', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: {
        session_id: secondarySessionId,
        title: placeholderTitle,
        workspace_name: null,
      },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(false);
  });

  it('refuses a workspace with an explicit custom name', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: {
        session_id: sessionId,
        title: placeholderTitle,
        workspace_name: 'My custom workspace',
      },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(false);
  });

  it('refuses a workspace explicitly named "New session"', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: {
        session_id: sessionId,
        title: placeholderTitle,
        workspace_name: 'New session',
      },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(false);
  });

  it('refuses a current root that already has a generated or manual title', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current: { ...current, title: 'Fix the login redirect' },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(false);

    expect(fake.db.select).toHaveBeenCalledTimes(1);
  });

  it('refuses when the owned current root is missing', async () => {
    const fake = makeCanGenerateTitleDbFakes({});
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(false);

    expect(fake.db.select).toHaveBeenCalledTimes(1);
  });

  it('scopes the current root lookup to the exact owner, session, Cloud Agent id, and root row', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: { session_id: sessionId, title: placeholderTitle, workspace_name: null },
    });
    const rpc = makeRpc(fake.db as never);

    await rpc.canGenerateTitleForCloudAgent(makeParams());

    const query = new PgDialect().sqlToQuery(fake.currentWhereConditions[0]!);
    expect(query.sql).toContain('"cli_sessions_v2"."session_id" = $');
    expect(query.sql).toContain('"cli_sessions_v2"."kilo_user_id" = $');
    expect(query.sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" = $');
    expect(query.sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(query.params).toEqual(
      expect.arrayContaining([sessionId, kiloUserId, cloudAgentSessionId])
    );
  });

  it('allows an untitled standalone session without querying a workspace', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current: { ...current, cloud_agent_worktree_id: null, organization_id: null },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(true);

    expect(fake.db.select).toHaveBeenCalledTimes(1);
  });

  it('refuses a titled standalone session', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current: {
        ...current,
        title: 'Fix the login redirect',
        cloud_agent_worktree_id: null,
        organization_id: null,
      },
    });
    const rpc = makeRpc(fake.db as never);

    await expect(rpc.canGenerateTitleForCloudAgent(makeParams())).resolves.toBe(false);
  });

  it('scopes and orders the earliest root within the same owner, worktree, and organization', async () => {
    const fake = makeCanGenerateTitleDbFakes({
      current,
      earliestRoot: { session_id: sessionId, title: placeholderTitle, workspace_name: null },
    });
    const rpc = makeRpc(fake.db as never);

    await rpc.canGenerateTitleForCloudAgent(makeParams());

    const where = new PgDialect().sqlToQuery(fake.earliestWhereConditions[0]!);
    expect(where.sql).toContain('"cli_sessions_v2"."kilo_user_id" = $');
    expect(where.sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" = $');
    expect(where.sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(where.sql).toContain('IS NOT DISTINCT FROM');
    expect(where.params).toEqual(expect.arrayContaining([kiloUserId, worktreeId, organizationId]));

    const join = new PgDialect().sqlToQuery(fake.earliestJoinConditions[0]!);
    expect(join.sql).toContain(
      '"cloud_agent_worktrees"."kilo_user_id" = "cli_sessions_v2"."kilo_user_id"'
    );
    expect(join.sql).toContain(
      '"cloud_agent_worktrees"."worktree_id" = "cli_sessions_v2"."cloud_agent_worktree_id"'
    );
    expect(join.sql).toContain('IS NOT DISTINCT FROM');
    expect(fake.earliestJoinTables).toEqual([cloud_agent_worktrees]);

    const order = fake.earliestOrder.map(
      argument => new PgDialect().sqlToQuery(argument as SQL).sql
    );
    expect(order).toHaveLength(2);
    expect(order[0]).toContain('"cli_sessions_v2"."created_at"');
    expect(order[1]).toContain('"cli_sessions_v2"."session_id"');
    expect(fake.earliestLimits).toEqual([1]);
  });

  it.each([
    ['not-a-session', cloudAgentSessionId],
    [sessionId, 'workspace_not-a-uuid'],
  ])('rejects invalid input before opening the database', async (badSessionId, badCloudId) => {
    const fake = makeCanGenerateTitleDbFakes({ current });
    const rpc = makeRpc(fake.db as never);
    vi.mocked(getWorkerDb).mockClear();

    await expect(
      rpc.canGenerateTitleForCloudAgent(
        makeParams({
          sessionId: badSessionId,
          cloudAgentSessionId:
            badCloudId as CanGenerateTitleForCloudAgentParams['cloudAgentSessionId'],
        })
      )
    ).rejects.toThrow();

    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});

describe('createSessionForCloudAgent clone path', () => {
  const sourceSessionId = 'ses_12345678901234567890123456';
  const destinationSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
  const kiloUserId = 'usr_test';
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const cloudAgentWorktreeId = 'worktree_11111111-1111-4111-8111-111111111111';

  type CloneItem = {
    itemId: string;
    itemType: string;
    itemData: string;
    itemDataR2Key: string | null;
    ingestedAt: number | null;
  };

  const sourceSessionItem = (): CloneItem => ({
    itemId: 'session',
    itemType: 'session',
    itemData: JSON.stringify({
      id: sourceSessionId,
      slug: 'quiet-forest',
      projectID: 'project-cloud-agent',
      directory: '/workspace/cloud-agent',
      title: 'SDK attach session',
      agent: 'build',
      model: { id: 'anthropic/claude-sonnet-4', providerID: 'openrouter' },
      version: '7.2.52',
      time: { created: 1761000000000, updated: 1761000001000 },
    }),
    itemDataR2Key: null,
    ingestedAt: 1,
  });

  const sourceMessageItem = (): CloneItem => ({
    itemId: 'message/msg_user_01',
    itemType: 'message',
    itemData: JSON.stringify({
      id: 'msg_user_01',
      sessionID: sourceSessionId,
      role: 'user',
      time: { created: 1761000000100 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    }),
    itemDataR2Key: null,
    ingestedAt: 2,
  });

  const sourcePartItem = (): CloneItem => ({
    itemId: 'part/msg_user_01/prt_user_01',
    itemType: 'part',
    itemData: JSON.stringify({
      id: 'prt_user_01',
      sessionID: sourceSessionId,
      messageID: 'msg_user_01',
      type: 'text',
      text: 'Attach to this persisted turn',
    }),
    itemDataR2Key: null,
    ingestedAt: 3,
  });

  function makePagedSourceStub(items: CloneItem[], pageSize: number) {
    const exportCloneBatch = vi.fn(
      async (cursor: { ingestedAt: number | null; id: number } | null, limit: number) => {
        const startIndex = cursor === null ? 0 : cursor.id;
        const page = items.slice(startIndex, startIndex + Math.min(limit, pageSize));
        const lastIndex = startIndex + page.length;
        const done = lastIndex >= items.length;
        const nextCursor = done
          ? null
          : { ingestedAt: items[lastIndex - 1]?.ingestedAt ?? null, id: lastIndex };
        return { rows: page, nextCursor, done };
      }
    );
    return { exportCloneBatch };
  }

  function makeDestinationStub() {
    const state = {
      kind: 'empty' as 'empty' | 'in_progress' | 'complete',
      sourceSessionId: null as string | null,
      destinationSessionId: null as string | null,
      upToMessageId: null as string | null,
      nextCursor: null as { ingestedAt: number | null; id: number } | null,
      rollingDigest: '',
      copiedItemCount: 0,
      verifyCursor: null as { ingestedAt: number | null; id: number } | null,
      verifyChain: '',
      verifyRows: 0,
      stagedRows: [] as CloneItem[],
    };

    const inspectCloneStage = vi.fn((params?: { upToMessageId?: string }) => {
      if (state.kind === 'empty') return { status: 'empty' };
      const sameIdentity =
        state.sourceSessionId === sourceSessionId &&
        state.destinationSessionId === destinationSessionId &&
        state.upToMessageId === (params?.upToMessageId ?? null);
      if (!sameIdentity) {
        return {
          status: 'mismatch',
          storedSourceSessionId: state.sourceSessionId,
          storedDestinationSessionId: state.destinationSessionId,
          storedStage: state.kind === 'complete' ? 'complete' : 'in_progress',
        };
      }
      if (state.kind === 'complete') {
        return {
          status: 'complete',
          sourceSessionId: state.sourceSessionId,
          destinationSessionId: state.destinationSessionId,
          rollingDigest: state.rollingDigest,
          copiedItemCount: state.copiedItemCount,
        };
      }
      return {
        status: 'in_progress',
        sourceSessionId: state.sourceSessionId,
        destinationSessionId: state.destinationSessionId,
        nextCursor: state.nextCursor,
        rollingDigest: state.rollingDigest,
        copiedItemCount: state.copiedItemCount,
        verifyCursor: state.verifyCursor,
        verifyChain: state.verifyChain,
        verifyRows: state.verifyRows,
      };
    });

    const stageCloneBatch = vi.fn(
      (
        _owner: string,
        params: {
          sourceSessionId: string;
          destinationSessionId: string;
          upToMessageId?: string;
          rows: CloneItem[];
          nextCursor: { ingestedAt: number | null; id: number } | null;
          rollingDigest: string;
          copiedItemCount: number;
        }
      ) => {
        if (state.kind === 'complete') {
          if (
            state.sourceSessionId === params.sourceSessionId &&
            state.destinationSessionId === params.destinationSessionId
          ) {
            return {
              status: 'complete',
              sourceSessionId: params.sourceSessionId,
              destinationSessionId: params.destinationSessionId,
            };
          }
          return {
            status: 'mismatch',
            storedSourceSessionId: state.sourceSessionId,
            storedDestinationSessionId: state.destinationSessionId,
          };
        }
        if (
          state.kind === 'in_progress' &&
          (state.sourceSessionId !== params.sourceSessionId ||
            state.destinationSessionId !== params.destinationSessionId ||
            state.upToMessageId !== (params.upToMessageId ?? null))
        ) {
          return {
            status: 'mismatch',
            storedSourceSessionId: state.sourceSessionId,
            storedDestinationSessionId: state.destinationSessionId,
          };
        }
        state.kind = 'in_progress';
        state.sourceSessionId = params.sourceSessionId;
        state.destinationSessionId = params.destinationSessionId;
        state.upToMessageId = params.upToMessageId ?? null;
        state.nextCursor = params.nextCursor;
        state.rollingDigest = params.rollingDigest;
        state.copiedItemCount = params.copiedItemCount;
        for (const row of params.rows) state.stagedRows.push(row);
        return {
          status: 'staged',
          sourceSessionId: params.sourceSessionId,
          destinationSessionId: params.destinationSessionId,
          nextCursor: params.nextCursor,
          rollingDigest: params.rollingDigest,
          copiedItemCount: params.copiedItemCount,
        };
      }
    );

    const finalizeCloneStage = vi.fn(
      (
        _owner: string,
        params: {
          sourceSessionId: string;
          destinationSessionId: string;
          finalDigest: string;
          finalItemCount: number;
        }
      ) => {
        if (state.kind === 'empty') return { status: 'empty' };
        if (
          state.sourceSessionId !== params.sourceSessionId ||
          state.destinationSessionId !== params.destinationSessionId
        ) {
          return {
            status: 'mismatch',
            storedSourceSessionId: state.sourceSessionId,
            storedDestinationSessionId: state.destinationSessionId,
          };
        }
        if (state.kind === 'complete') {
          return {
            status: 'complete',
            sourceSessionId: params.sourceSessionId,
            destinationSessionId: params.destinationSessionId,
          };
        }
        if (
          state.rollingDigest !== params.finalDigest ||
          state.copiedItemCount !== params.finalItemCount
        ) {
          return {
            status: 'digest_mismatch',
            expectedDigest: params.finalDigest,
            actualDigest: state.rollingDigest,
            expectedItemCount: params.finalItemCount,
            actualItemCount: state.copiedItemCount,
          };
        }
        state.kind = 'complete';
        return {
          status: 'complete',
          sourceSessionId: params.sourceSessionId,
          destinationSessionId: params.destinationSessionId,
        };
      }
    );

    const stageCloneVerification = vi.fn(
      (
        _owner: string,
        params: {
          sourceSessionId: string;
          destinationSessionId: string;
          upToMessageId?: string;
          verifyCursor: { ingestedAt: number | null; id: number } | null;
          verifyChain: string;
          verifyRows: number;
        }
      ) => {
        if (
          state.kind !== 'in_progress' ||
          state.sourceSessionId !== params.sourceSessionId ||
          state.destinationSessionId !== params.destinationSessionId ||
          state.upToMessageId !== (params.upToMessageId ?? null)
        ) {
          return {
            status: 'mismatch',
            storedSourceSessionId: state.sourceSessionId,
            storedDestinationSessionId: state.destinationSessionId,
          };
        }
        state.verifyCursor = params.verifyCursor;
        state.verifyChain = params.verifyChain;
        state.verifyRows = params.verifyRows;
        return { status: 'staged' };
      }
    );

    const resetCloneStage = vi.fn(async () => {
      state.kind = 'empty';
      state.sourceSessionId = null;
      state.destinationSessionId = null;
      state.upToMessageId = null;
      state.nextCursor = null;
      state.rollingDigest = '';
      state.copiedItemCount = 0;
      state.verifyCursor = null;
      state.verifyChain = '';
      state.verifyRows = 0;
      state.stagedRows = [];
    });

    return {
      stub: {
        isDeleted: vi.fn(async () => false),
        stageCloneR2Object: vi.fn(
          async (_owner: string, _id: string, _key: string, _body: string) => true
        ),
        inspectCloneStage,
        stageCloneBatch,
        stageCloneVerification,
        finalizeCloneStage,
        resetCloneStage,
      },
      state,
    };
  }

  function makeCloneDb(options: {
    sourceRows: Array<{ sessionId: string; organizationId: string | null }>;
    destinationRows?: Array<Record<string, unknown>>;
    created?: Record<string, unknown>;
    existing?: Record<string, unknown>;
    insertError?: Error;
    retired?: boolean;
  }) {
    // Join shape identifies the query: the membership lookup inner-joins
    // organizations, the source ownership lookup left-joins, and the
    // destination pre-check joins neither. `from` resets the shape so each
    // query chain starts clean.
    let joined: 'membership' | 'source' | 'destination' = 'destination';
    const selectResult = vi.fn(async () =>
      joined === 'source' ? options.sourceRows : (options.destinationRows ?? [])
    );
    const select = {
      from: vi.fn(() => {
        joined = 'destination';
        return select;
      }),
      innerJoin: vi.fn(() => {
        joined = 'membership';
        return select;
      }),
      leftJoin: vi.fn(() => {
        joined = 'source';
        return select;
      }),
      where: vi.fn(() => select),
      orderBy: vi.fn(() => select),
      limit: vi.fn(() => select),
      unionAll: vi.fn(async () =>
        (await selectResult()).map(row => ({ sourcePriority: 1, ...row }))
      ),
      for: vi.fn(async () => (options.retired ? [{ sessionId: destinationSessionId }] : [])),
      then: vi.fn((resolve: (value: unknown) => unknown) =>
        resolve(joined === 'membership' ? [{ id: 'membership' }] : selectResult())
      ),
    };
    const values = vi.fn(() => insert);
    const insert = {
      values,
      onConflictDoNothing: vi.fn(() => insert),
      returning: vi.fn(async () => {
        if (options.insertError) throw options.insertError;
        return options.created ? [options.created] : [];
      }),
    };
    const txSelect = {
      from: vi.fn(() => txSelect),
      where: vi.fn(() => txSelect),
      limit: vi.fn(() => txSelect),
      for: vi.fn(async (mode: string) =>
        mode === 'key share'
          ? options.retired
            ? [{ sessionId: destinationSessionId }]
            : []
          : options.existing
            ? [options.existing]
            : []
      ),
      then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
    };
    const update = {
      set: vi.fn(() => update),
      where: vi.fn(() => update),
      returning: vi.fn(async () => (options.existing ? [options.existing] : [])),
    };
    const tx = {
      execute: vi.fn(),
      insert: vi.fn(() => insert),
      select: vi.fn(() => txSelect),
      update: vi.fn(() => update),
    };
    const db = {
      select: vi.fn(() => select),
      transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(tx)),
    };
    return { db, values, selectResult };
  }

  function makeCloneRpc(options: {
    db: ReturnType<typeof makeCloneDb>['db'];
    sourceStub: { exportCloneBatch: ReturnType<typeof vi.fn> };
    destStub: ReturnType<typeof makeDestinationStub>['stub'];
    r2: {
      get: ReturnType<typeof vi.fn>;
      put: ReturnType<typeof vi.fn>;
      delete?: ReturnType<typeof vi.fn>;
    };
  }) {
    vi.mocked(getWorkerDb).mockReturnValue(options.db as never);
    vi.mocked(getSessionIngestDO).mockImplementation(
      (_env, { sessionId }) =>
        (sessionId === sourceSessionId ? options.sourceStub : options.destStub) as never
    );
    const ctx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
      props: { caller: 'cloud-agent-next' },
    } as unknown as ConstructorParameters<typeof SessionIngestRPC>[0];
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://test' },
      SESSION_INGEST_R2: options.r2,
    } as unknown as ConstructorParameters<typeof SessionIngestRPC>[1];
    return cloudAgentRpc(ctx, env);
  }

  const cloneParams = (overrides: Record<string, unknown> = {}) => ({
    sessionId: destinationSessionId,
    kiloUserId,
    cloudAgentSessionId: 'cloud-agent-session-clone',
    organizationId,
    createdOnPlatform: 'cloud-agent',
    cloneFromKiloSessionId: sourceSessionId,
    ...overrides,
  });

  const createdRow = {
    session_id: destinationSessionId,
    kilo_user_id: kiloUserId,
    cloud_agent_session_id: 'cloud-agent-session-clone',
    cloud_agent_session_scope_id: 'cloud-agent-session-clone',
    organization_id: organizationId,
    parent_session_id: null,
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(canCreateCliSessionForUser).mockReset().mockResolvedValue(true);
  });

  it('clones inline session, message, and part rows, rewrites sessionID, and returns ready', async () => {
    const sourceItems = [sourceSessionItem(), sourceMessageItem(), sourcePartItem()];
    const sourceStub = makePagedSourceStub(sourceItems, sourceItems.length);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 3 },
    });

    const stagedSession = dest.state.stagedRows.find(row => row.itemId === 'session');
    expect(stagedSession).toBeDefined();
    expect(JSON.parse(stagedSession!.itemData)).toMatchObject({
      id: destinationSessionId,
      slug: 'quiet-forest',
      directory: '',
    });
    expect(JSON.parse(stagedSession!.itemData)).not.toHaveProperty('path');
    expect(JSON.parse(stagedSession!.itemData)).not.toHaveProperty('parentID');

    const stagedMessage = dest.state.stagedRows.find(row => row.itemId === 'message/msg_user_01');
    expect(JSON.parse(stagedMessage!.itemData)).toMatchObject({
      id: 'msg_user_01',
      sessionID: destinationSessionId,
    });

    const stagedPart = dest.state.stagedRows.find(
      row => row.itemId === 'part/msg_user_01/prt_user_01'
    );
    expect(JSON.parse(stagedPart!.itemData)).toMatchObject({
      id: 'prt_user_01',
      messageID: 'msg_user_01',
      sessionID: destinationSessionId,
    });
  });

  it('copies an R2-backed message body to a deterministic destination key', async () => {
    const r2MessageBody = JSON.stringify({
      id: 'msg_r2_01',
      sessionID: sourceSessionId,
      role: 'user',
      time: { created: 1761000000200 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    });
    const sourceItems = [
      sourceSessionItem(),
      {
        itemId: 'message/msg_r2_01',
        itemType: 'message',
        itemData: '{}',
        itemDataR2Key: 'items/blob-msg',
        ingestedAt: 2,
      },
    ];
    const sourceStub = makePagedSourceStub(sourceItems, sourceItems.length);
    const dest = makeDestinationStub();
    const put = vi.fn(async () => {});
    const r2 = {
      get: vi.fn(async (key: string) =>
        key === 'items/blob-msg' ? { text: async () => r2MessageBody } : null
      ),
      put,
    };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 2 },
    });

    const destinationKey = `items/${kiloUserId}/${destinationSessionId}/clone/message/msg_r2_01`;
    expect(dest.stub.stageCloneR2Object).toHaveBeenCalledWith(
      kiloUserId,
      destinationSessionId,
      destinationKey,
      expect.stringContaining(`"sessionID":"${destinationSessionId}"`)
    );
    const stagedMessage = dest.state.stagedRows.find(row => row.itemId === 'message/msg_r2_01');
    expect(stagedMessage).toMatchObject({ itemData: '{}', itemDataR2Key: destinationKey });
  });

  it('rejects a retired clone destination before reading the source or touching the destination', async () => {
    const sourceStub = makePagedSourceStub([sourceSessionItem()], 1);
    const dest = makeDestinationStub();
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      retired: true,
    });
    const rpc = makeCloneRpc({
      db,
      sourceStub,
      destStub: dest.stub,
      r2: { get: vi.fn(), put: vi.fn() },
    });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'session_retired',
    });
    expect(sourceStub.exportCloneBatch).not.toHaveBeenCalled();
    expect(dest.stub.inspectCloneStage).not.toHaveBeenCalled();
  });

  it('rejects with source_access_denied and leaves no row when the source is not owned', async () => {
    const sourceStub = makePagedSourceStub([], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({ sourceRows: [] });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'source_access_denied',
    });
    expect(values).not.toHaveBeenCalled();
    expect(sourceStub.exportCloneBatch).not.toHaveBeenCalled();
  });

  it('rejects with organization_mismatch when source and destination organizations differ', async () => {
    const sourceStub = makePagedSourceStub([], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId: 'other-org' }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'organization_mismatch',
    });
    expect(values).not.toHaveBeenCalled();
    expect(sourceStub.exportCloneBatch).not.toHaveBeenCalled();
  });

  it('rejects with malformed_source_data and resets the destination stage', async () => {
    const sourceItems = [
      sourceSessionItem(),
      {
        itemId: 'message/msg_bad_01',
        itemType: 'message',
        itemData: 'not-json',
        itemDataR2Key: null,
        ingestedAt: 2,
      },
    ];
    const sourceStub = makePagedSourceStub(sourceItems, sourceItems.length);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'malformed_source_data',
    });
    expect(values).not.toHaveBeenCalled();
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
  });

  it('rejects with missing_source_body and resets the destination stage', async () => {
    const sourceItems = [
      sourceSessionItem(),
      {
        itemId: 'message/msg_r2_missing',
        itemType: 'message',
        itemData: '{}',
        itemDataR2Key: 'items/missing-blob',
        ingestedAt: 2,
      },
    ];
    const sourceStub = makePagedSourceStub(sourceItems, sourceItems.length);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'missing_source_body',
    });
    expect(values).not.toHaveBeenCalled();
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
  });

  it('rejects with source_digest_changed when the source changes before finalization', async () => {
    let exportCalls = 0;
    const sourceStub = makePagedSourceStub([], 100);
    sourceStub.exportCloneBatch.mockImplementation(
      async (cursor: { ingestedAt: number | null; id: number } | null, limit: number) => {
        exportCalls += 1;
        const items =
          exportCalls === 1 ? [sourceSessionItem(), sourceMessageItem()] : [sourceSessionItem()];
        const startIndex = cursor === null ? 0 : cursor.id;
        const page = items.slice(startIndex, startIndex + limit);
        const lastIndex = startIndex + page.length;
        const done = lastIndex >= items.length;
        const nextCursor = done
          ? null
          : { ingestedAt: items[lastIndex - 1]?.ingestedAt ?? null, id: lastIndex };
        return { rows: page, nextCursor, done, digest: 'page-digest' };
      }
    );
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'source_digest_changed',
    });
    expect(values).not.toHaveBeenCalled();
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
  });

  it('synthesizes a minimal destination session for an empty source and returns ready', async () => {
    const sourceStub = makePagedSourceStub([], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams({ title: 'Cloned' }))).resolves.toEqual(
      {
        status: 'ready',
        clone: { sessionId: destinationSessionId, copiedItemCount: 0 },
      }
    );

    const stagedSession = dest.state.stagedRows.find(row => row.itemId === 'session');
    expect(stagedSession).toBeDefined();
    expect(JSON.parse(stagedSession!.itemData)).toMatchObject({
      id: destinationSessionId,
      projectID: 'cloud-agent',
      title: 'Cloned',
      directory: '',
    });
  });

  it('returns in_progress when the request budget is exhausted and resumes on a same-key retry', async () => {
    const items = Array.from({ length: 20 }, (_, index) => ({
      itemId: `message/msg_${String(index).padStart(2, '0')}`,
      itemType: 'message',
      itemData: JSON.stringify({
        id: `msg_${String(index).padStart(2, '0')}`,
        sessionID: sourceSessionId,
        role: 'user',
        time: { created: index },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      }),
      itemDataR2Key: null,
      ingestedAt: index,
    }));
    const sourceStub = makePagedSourceStub(items, 1);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'in_progress',
    });
    expect(dest.state.kind).toBe('in_progress');
    expect(dest.state.copiedItemCount).toBe(16);

    // The second request finishes the copy and verifies 16 rows; the window cap
    // ends it before the last 4 rows.
    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'in_progress',
    });
    expect(dest.state.copiedItemCount).toBe(20);
    expect(dest.state.verifyRows).toBe(16);

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 20 },
    });
    expect(dest.state.kind).toBe('complete');
  });

  const bulkItems = (count: number): CloneItem[] =>
    Array.from({ length: count }, (_, index) => ({
      itemId: `message/msg_${String(index).padStart(4, '0')}`,
      itemType: 'message',
      itemData: JSON.stringify({
        id: `msg_${String(index).padStart(4, '0')}`,
        sessionID: sourceSessionId,
        role: 'user',
        time: { created: index },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      }),
      itemDataR2Key: null,
      ingestedAt: index,
    }));

  it('clones a source longer than one request budget over several bounded requests', async () => {
    // 1700 rows against a 1600-row request budget: the copy needs two requests
    // and the verification another two, and no request reads past the budget.
    const items = bulkItems(1700);
    const sourceStub = makePagedSourceStub(items, 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'in_progress',
    });
    const afterFirstRequest = sourceStub.exportCloneBatch.mock.calls.length;
    expect(dest.state.copiedItemCount).toBe(1600);

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'in_progress',
    });
    const afterSecondRequest = sourceStub.exportCloneBatch.mock.calls.length;
    expect(dest.state.copiedItemCount).toBe(1700);
    expect(dest.state.verifyRows).toBe(1500);

    // The third request finishes the verification from the recorded progress.
    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 1700 },
    });
    const afterThirdRequest = sourceStub.exportCloneBatch.mock.calls.length;

    expect(dest.state.stagedRows).toHaveLength(1700);
    // Each request reads at most 16 windows of 100 rows: the copy fills the
    // first, the second finishes the copy and verifies 1500 rows, and the third
    // verifies the remaining 200 from the recorded progress.
    expect(afterFirstRequest).toBe(16);
    expect(afterSecondRequest - afterFirstRequest).toBe(16);
    expect(afterThirdRequest - afterSecondRequest).toBe(2);
  });

  it('splits a window when one batch would exceed the materialized byte budget', async () => {
    const largeMessage = (id: string, ingestedAt: number): CloneItem => ({
      itemId: `message/${id}`,
      itemType: 'message',
      itemData: JSON.stringify({
        id,
        sessionID: sourceSessionId,
        role: 'assistant',
        time: { created: ingestedAt },
        text: 'x'.repeat(3 * 1024 * 1024),
      }),
      itemDataR2Key: null,
      ingestedAt,
    });
    const items = [sourceSessionItem(), largeMessage('msg_a', 2), largeMessage('msg_b', 3)];
    const sourceStub = makePagedSourceStub(items, 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 3 },
    });

    // The third row does not fit the batch that holds the session row plus the
    // first large message, so the batch stops after two rows and the request
    // re-exports that prefix for the resume cursor.
    expect(sourceStub.exportCloneBatch).toHaveBeenCalledWith(null, 2);
    expect(dest.state.stagedRows.map(row => row.itemId)).toEqual([
      'session',
      'message/msg_a',
      'message/msg_b',
    ]);
  });

  it('returns ready for a repeated clone of a complete stage without reading the source', async () => {
    const sourceStub = makePagedSourceStub([sourceSessionItem(), sourceMessageItem()], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 2 },
    });
    const readsAfterFirstClone = sourceStub.exportCloneBatch.mock.calls.length;
    const stagesAfterFirstClone = dest.stub.stageCloneBatch.mock.calls.length;

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 2 },
    });
    expect(sourceStub.exportCloneBatch).toHaveBeenCalledTimes(readsAfterFirstClone);
    expect(dest.stub.stageCloneBatch).toHaveBeenCalledTimes(stagesAfterFirstClone);
    expect(dest.state.kind).toBe('complete');
  });

  it('rejects a source whose already-copied inline body changed', async () => {
    // One row per window, so the first request stages 16 rows and the second
    // request resumes, copies the last rows, and verifies from row 1 against
    // the staged digest.
    const items = [sourceSessionItem(), ...bulkItems(17)];
    const sourceStub = makePagedSourceStub(items, 1);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'in_progress',
    });
    const stagedDigest = dest.state.rollingDigest;
    expect(stagedDigest).not.toBe('');

    // Rewrite a body that was already copied, without changing the row count,
    // before the resumed request verifies it against the staged digest.
    const copiedRow = items[1];
    if (copiedRow === undefined) throw new Error('missing copied row fixture');
    copiedRow.itemData = JSON.stringify({
      id: 'msg_0000',
      sessionID: sourceSessionId,
      role: 'user',
      time: { created: 0 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      text: 'rewritten after the copy',
    });

    // The resumed request finishes the copy and verifies 16 of the 18 rows
    // before the window cap ends it.
    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'in_progress',
    });
    expect(dest.state.copiedItemCount).toBe(18);
    expect(dest.state.verifyRows).toBe(16);

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'source_digest_changed',
    });
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  it('rejects a destination identity conflict and leaves the claimed session untouched', async () => {
    const sourceStub = makePagedSourceStub([], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      destinationRows: [
        {
          session_id: destinationSessionId,
          kilo_user_id: kiloUserId,
          cloud_agent_session_id: 'some-other-agent',
          cloud_agent_session_scope_id: 'some-other-agent',
          organization_id: organizationId,
          parent_session_id: null,
        },
      ],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'destination_conflict',
    });
    // The claimed session's DO, R2, and row are never touched.
    expect(dest.stub.inspectCloneStage).not.toHaveBeenCalled();
    expect(sourceStub.exportCloneBatch).not.toHaveBeenCalled();
    expect(r2.put).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  it('rejects a destination claimed by another worktree before cloning', async () => {
    const sourceStub = makePagedSourceStub([], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      destinationRows: [
        {
          ...createdRow,
          cloud_agent_worktree_id: 'worktree_22222222-2222-4222-8222-222222222222',
        },
      ],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(
      rpc.createSessionForCloudAgent(cloneParams({ cloudAgentWorktreeId }))
    ).resolves.toEqual({ status: 'rejected', code: 'destination_conflict' });
    expect(dest.stub.inspectCloneStage).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  it('reconciles an ambiguously committed clone only when its worktree matches', async () => {
    const sourceStub = makePagedSourceStub([sourceSessionItem()], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, selectResult } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      destinationRows: [{ ...createdRow, cloud_agent_worktree_id: cloudAgentWorktreeId }],
      insertError: new Error('postgres outcome unknown'),
    });
    selectResult.mockResolvedValueOnce([]);
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(
      rpc.createSessionForCloudAgent(cloneParams({ cloudAgentWorktreeId }))
    ).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 1 },
    });
    expect(dest.stub.resetCloneStage).not.toHaveBeenCalled();
  });

  it.each([
    {
      identity: 'worktree',
      overrides: { cloud_agent_worktree_id: 'worktree_22222222-2222-4222-8222-222222222222' },
    },
    {
      identity: 'organization',
      overrides: {
        cloud_agent_worktree_id: cloudAgentWorktreeId,
        organization_id: '22222222-2222-4222-8222-222222222222',
      },
    },
    {
      identity: 'session scope',
      overrides: {
        cloud_agent_worktree_id: cloudAgentWorktreeId,
        cloud_agent_session_scope_id: 'another-session-scope',
      },
    },
  ])(
    'rejects an ambiguously committed clone with another $identity without clearing it',
    async ({ overrides }) => {
      const sourceStub = makePagedSourceStub([sourceSessionItem()], 100);
      const dest = makeDestinationStub();
      const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
      const { db, selectResult } = makeCloneDb({
        sourceRows: [{ sessionId: sourceSessionId, organizationId }],
        destinationRows: [{ ...createdRow, ...overrides }],
        insertError: new Error('postgres outcome unknown'),
      });
      selectResult.mockResolvedValueOnce([]);
      const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

      await expect(
        rpc.createSessionForCloudAgent(cloneParams({ cloudAgentWorktreeId }))
      ).resolves.toEqual({ status: 'rejected', code: 'destination_conflict' });
      expect(dest.stub.resetCloneStage).not.toHaveBeenCalled();
    }
  );

  it('resets the destination stage and rethrows when the insert fails without committing', async () => {
    const sourceStub = makePagedSourceStub([sourceSessionItem()], 100);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      insertError: new Error('postgres unavailable'),
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).rejects.toThrow(
      'postgres unavailable'
    );
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
  });

  it('does not copy excluded item types', async () => {
    const sourceItems = [
      sourceSessionItem(),
      {
        itemId: 'kilo_meta/1',
        itemType: 'kilo_meta',
        itemData: JSON.stringify({ platform: 'cli' }),
        itemDataR2Key: null,
        ingestedAt: 2,
      },
      sourceMessageItem(),
    ];
    const sourceStub = makePagedSourceStub(sourceItems, sourceItems.length);
    const dest = makeDestinationStub();
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'ready',
      clone: { sessionId: destinationSessionId, copiedItemCount: 2 },
    });
    expect(dest.state.stagedRows.map(row => row.itemType)).toEqual(['session', 'message']);
  });

  it('rejects a resumed clone whose source digest changed since the prior request', async () => {
    const sourceStub = makePagedSourceStub([sourceSessionItem(), sourceMessageItem()], 100);
    const dest = makeDestinationStub();
    dest.state.kind = 'in_progress';
    dest.state.sourceSessionId = sourceSessionId;
    dest.state.destinationSessionId = destinationSessionId;
    dest.state.nextCursor = null;
    dest.state.rollingDigest = 'stale-digest';
    dest.state.copiedItemCount = 2;
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'source_digest_changed',
    });
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
  });

  it('rejects a complete destination that belongs to another source without resetting it', async () => {
    const sourceStub = makePagedSourceStub([sourceSessionItem()], 100);
    const dest = makeDestinationStub();
    dest.state.kind = 'complete';
    dest.state.sourceSessionId = 'ses_other_000000000000000000000';
    dest.state.destinationSessionId = destinationSessionId;
    const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'destination_conflict',
    });
    expect(dest.stub.resetCloneStage).not.toHaveBeenCalled();
    expect(r2.put).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  it('deletes destination R2 bodies written before a rejection', async () => {
    const r2MessageBody = JSON.stringify({
      id: 'msg_r2_01',
      sessionID: sourceSessionId,
      role: 'user',
      time: { created: 1761000000200 },
      agent: 'build',
      model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
    });
    const sourceItems = [
      sourceSessionItem(),
      {
        itemId: 'message/msg_r2_01',
        itemType: 'message',
        itemData: '{}',
        itemDataR2Key: 'items/blob-msg',
        ingestedAt: 2,
      },
      {
        itemId: 'message/msg_bad_01',
        itemType: 'message',
        itemData: 'not-json',
        itemDataR2Key: null,
        ingestedAt: 3,
      },
    ];
    const sourceStub = makePagedSourceStub(sourceItems, sourceItems.length);
    const dest = makeDestinationStub();
    const put = vi.fn(async () => {});
    const deleteFn = vi.fn(async () => {});
    const r2 = {
      get: vi.fn(async (key: string) =>
        key === 'items/blob-msg'
          ? { size: r2MessageBody.length, text: async () => r2MessageBody }
          : null
      ),
      put,
      delete: deleteFn,
    };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'malformed_source_data',
    });
    expect(deleteFn).toHaveBeenCalledWith([
      `items/${kiloUserId}/${destinationSessionId}/clone/message/msg_r2_01`,
    ]);
    expect(values).not.toHaveBeenCalled();
  });

  it('rejects a first row above the row budget before reading its body', async () => {
    const hugeMessageText = vi.fn(async () =>
      JSON.stringify({
        id: 'msg_huge',
        sessionID: sourceSessionId,
        role: 'user',
        time: { created: 1761000000200 },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
        text: 'x'.repeat(5 * 1024 * 1024),
      })
    );
    const sourceItems = [
      {
        itemId: 'message/msg_huge',
        itemType: 'message',
        itemData: '{}',
        itemDataR2Key: 'items/huge-blob',
        ingestedAt: 0,
      },
      sourceSessionItem(),
      sourceMessageItem(),
    ];
    const sourceStub = makePagedSourceStub(sourceItems, 100);
    const dest = makeDestinationStub();
    const put = vi.fn(async () => {});
    const r2 = {
      get: vi.fn(async (key: string) =>
        key === 'items/huge-blob' ? { size: 5 * 1024 * 1024, text: hugeMessageText } : null
      ),
      put,
    };
    const { db, values } = makeCloneDb({
      sourceRows: [{ sessionId: sourceSessionId, organizationId }],
      created: createdRow,
    });
    const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });

    await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
      status: 'rejected',
      code: 'clone_setup_failed',
    });
    // The stored size decides before the body is pulled into the Worker.
    expect(hugeMessageText).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(dest.stub.stageCloneBatch).not.toHaveBeenCalled();
    expect(dest.stub.resetCloneStage).toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  describe('with cloneUpToMessageId', () => {
    const cutMessage = (id: string, ingestedAt: number, role = 'user'): CloneItem => ({
      itemId: `message/${id}`,
      itemType: 'message',
      itemData: JSON.stringify({
        id,
        sessionID: sourceSessionId,
        role,
        time: { created: ingestedAt },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      }),
      itemDataR2Key: null,
      ingestedAt,
    });

    const cutPart = (messageId: string, partId: string, ingestedAt: number): CloneItem => ({
      itemId: `${messageId}/${partId}`,
      itemType: 'part',
      itemData: JSON.stringify({
        id: partId,
        sessionID: sourceSessionId,
        messageID: messageId,
        type: 'text',
        text: `text of ${partId}`,
      }),
      itemDataR2Key: null,
      ingestedAt,
    });

    const sessionDiffItem = (ingestedAt: number): CloneItem => ({
      itemId: 'session_diff',
      itemType: 'session_diff',
      itemData: JSON.stringify([{ file: 'src/a.ts', additions: 1, deletions: 0 }]),
      itemDataR2Key: null,
      ingestedAt,
    });

    // Ingest order is not message order: a late part of msg_02 lands after msg_03.
    const interleavedSource = (): CloneItem[] => [
      sourceSessionItem(),
      cutMessage('msg_01', 2),
      cutPart('msg_01', 'prt_01', 3),
      cutMessage('msg_02', 4, 'assistant'),
      cutMessage('msg_03', 5),
      cutPart('msg_02', 'prt_02', 6),
      cutPart('msg_03', 'prt_03', 7),
      sessionDiffItem(8),
    ];

    function makeCutRpc(items: CloneItem[], pageSize: number) {
      const sourceStub = {
        ...makePagedSourceStub(items, pageSize),
        hasMessageItem: vi.fn(async (messageId: string) =>
          items.some(item => item.itemType === 'message' && item.itemId === `message/${messageId}`)
        ),
      };
      const dest = makeDestinationStub();
      const r2 = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
      const { db, values } = makeCloneDb({
        sourceRows: [{ sessionId: sourceSessionId, organizationId }],
        created: createdRow,
      });
      const rpc = makeCloneRpc({ db, sourceStub, destStub: dest.stub, r2 });
      return { rpc, sourceStub, dest, r2, values };
    }

    it('copies messages up to the inclusive cut with their parts and drops the session diff', async () => {
      const { rpc, sourceStub, dest, r2 } = makeCutRpc(interleavedSource(), 100);

      await expect(
        rpc.createSessionForCloudAgent(cloneParams({ cloneUpToMessageId: 'msg_02' }))
      ).resolves.toEqual({
        status: 'ready',
        clone: { sessionId: destinationSessionId, copiedItemCount: 5 },
      });

      expect(dest.state.stagedRows.map(row => row.itemId)).toEqual([
        'session',
        'message/msg_01',
        'msg_01/prt_01',
        'message/msg_02',
        'msg_02/prt_02',
      ]);
      expect(dest.state.kind).toBe('complete');
      expect(dest.state.upToMessageId).toBe('msg_02');
      expect(dest.stub.inspectCloneStage).toHaveBeenCalledWith({
        sourceSessionId,
        destinationSessionId,
        upToMessageId: 'msg_02',
      });
      expect(dest.stub.finalizeCloneStage).toHaveBeenCalledWith(
        kiloUserId,
        expect.objectContaining({ upToMessageId: 'msg_02', finalItemCount: 5 })
      );
      expect(sourceStub.hasMessageItem).toHaveBeenCalledWith('msg_02');
      expect(r2.get).not.toHaveBeenCalled();
    });

    it('keeps the full clone, including the session diff, when no cut is given', async () => {
      const { rpc, sourceStub, dest } = makeCutRpc(interleavedSource(), 100);

      await expect(rpc.createSessionForCloudAgent(cloneParams())).resolves.toEqual({
        status: 'ready',
        clone: { sessionId: destinationSessionId, copiedItemCount: 8 },
      });

      expect(dest.state.stagedRows.map(row => row.itemId)).toEqual(
        interleavedSource().map(item => item.itemId)
      );
      expect(dest.state.upToMessageId).toBeNull();
      expect(dest.stub.inspectCloneStage.mock.calls[0]?.[0]).toStrictEqual({
        sourceSessionId,
        destinationSessionId,
      });
      expect(sourceStub.hasMessageItem).not.toHaveBeenCalled();
    });

    it('rejects clone_cut_not_found before touching the destination when the cut message is absent', async () => {
      // A part may reference the ID, but only a message row satisfies the cut.
      const { rpc, sourceStub, dest, values } = makeCutRpc(
        [...interleavedSource(), cutPart('msg_99', 'prt_99', 9)],
        100
      );

      await expect(
        rpc.createSessionForCloudAgent(cloneParams({ cloneUpToMessageId: 'msg_99' }))
      ).resolves.toEqual({ status: 'rejected', code: 'clone_cut_not_found' });

      expect(dest.stub.inspectCloneStage).not.toHaveBeenCalled();
      expect(dest.stub.stageCloneBatch).not.toHaveBeenCalled();
      expect(dest.stub.resetCloneStage).not.toHaveBeenCalled();
      expect(sourceStub.exportCloneBatch).not.toHaveBeenCalled();
      expect(values).not.toHaveBeenCalled();
    });

    it('resets an unpublished stage built for another cut and restarts from scratch', async () => {
      const { rpc, dest } = makeCutRpc(interleavedSource(), 100);
      Object.assign(dest.state, {
        kind: 'in_progress',
        sourceSessionId,
        destinationSessionId,
        upToMessageId: 'msg_01',
        nextCursor: { ingestedAt: 3, id: 3 },
        rollingDigest: 'digest-for-msg_01',
        copiedItemCount: 3,
        stagedRows: interleavedSource().slice(0, 3),
      });

      await expect(
        rpc.createSessionForCloudAgent(cloneParams({ cloneUpToMessageId: 'msg_02' }))
      ).resolves.toEqual({
        status: 'ready',
        clone: { sessionId: destinationSessionId, copiedItemCount: 5 },
      });

      expect(dest.stub.resetCloneStage).toHaveBeenCalledTimes(1);
      expect(dest.state.upToMessageId).toBe('msg_02');
      expect(dest.state.stagedRows.map(row => row.itemId)).toEqual([
        'session',
        'message/msg_01',
        'msg_01/prt_01',
        'message/msg_02',
        'msg_02/prt_02',
      ]);
    });

    it('rejects destination_conflict for a published stage built for another cut', async () => {
      const { rpc, dest } = makeCutRpc(interleavedSource(), 100);
      Object.assign(dest.state, {
        kind: 'complete',
        sourceSessionId,
        destinationSessionId,
        upToMessageId: 'msg_01',
      });

      await expect(
        rpc.createSessionForCloudAgent(cloneParams({ cloneUpToMessageId: 'msg_02' }))
      ).resolves.toEqual({ status: 'rejected', code: 'destination_conflict' });

      expect(dest.stub.resetCloneStage).not.toHaveBeenCalled();
      expect(dest.stub.stageCloneBatch).not.toHaveBeenCalled();
    });

    it('resumes a cut clone across requests with a digest over the kept rows only', async () => {
      // A dropped row first, then 20 messages; one row per page so the first
      // request stops after 16 batches with 15 kept rows staged.
      const items = [
        cutPart('msg_19', 'prt_19', 0),
        ...Array.from({ length: 20 }, (_, index) =>
          cutMessage(`msg_${String(index).padStart(2, '0')}`, index + 1)
        ),
      ];
      const { rpc, dest } = makeCutRpc(items, 1);
      const params = cloneParams({ cloneUpToMessageId: 'msg_14' });

      await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
        status: 'in_progress',
      });
      expect(dest.state.copiedItemCount).toBe(15);

      // The second request finishes the copy and verifies 16 windows before the
      // window cap ends it.
      await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
        status: 'in_progress',
      });
      expect(dest.state.copiedItemCount).toBe(15);
      // The verification counts kept rows only: one row per window ended the
      // pass at 16 windows with 15 kept rows verified.
      expect(dest.state.verifyRows).toBe(15);

      await expect(rpc.createSessionForCloudAgent(params)).resolves.toEqual({
        status: 'ready',
        clone: { sessionId: destinationSessionId, copiedItemCount: 15 },
      });
      expect(dest.state.kind).toBe('complete');
      expect(dest.stub.resetCloneStage).not.toHaveBeenCalled();
    });

    it('never reads a body above the row budget that the cut drops', async () => {
      const items: CloneItem[] = [
        sourceSessionItem(),
        { ...cutPart('msg_09', 'prt_09', 1), itemData: '{}', itemDataR2Key: 'items/huge' },
        sessionDiffItem(2),
        cutMessage('msg_01', 3),
        cutMessage('msg_02', 4, 'assistant'),
        cutMessage('msg_09', 5),
        cutPart('msg_02', 'prt_02', 6),
      ];
      const { rpc, dest, r2 } = makeCutRpc(items, 100);
      r2.get.mockImplementation((async (key: string) =>
        key === 'items/huge'
          ? { size: 5 * 1024 * 1024, text: async () => JSON.stringify({ text: 'x'.repeat(4096) }) }
          : null) as never);

      await expect(
        rpc.createSessionForCloudAgent(cloneParams({ cloneUpToMessageId: 'msg_02' }))
      ).resolves.toEqual({
        status: 'ready',
        clone: { sessionId: destinationSessionId, copiedItemCount: 4 },
      });
      expect(r2.get).not.toHaveBeenCalled();
      expect(dest.state.stagedRows.map(row => row.itemId)).toEqual([
        'session',
        'message/msg_01',
        'message/msg_02',
        'msg_02/prt_02',
      ]);
    });
  });
});

describe('SessionIngestRPC.eraseManagedPersonalSession', () => {
  const ownerId = 'usr_managed_owner';
  const sessionId = 'ses_12345678901234567890123456';
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('rejects with a fixed code when the erase worklist query fails', async () => {
    vi.mocked(commitPersonalSessionErase).mockResolvedValue({
      kind: 'deleted',
      ids: [],
      rows: [],
      bindings: [],
    });
    const queryError = Object.assign(
      new Error(`erase worklist query failed for ${ownerId} / ${sessionId}`),
      { kiloUserId: ownerId, sessionId }
    );
    const db = {
      select: vi.fn(() => {
        throw queryError;
      }),
    };
    const rpc = makeRpc(db as never);

    const rejection = await rpc
      .eraseManagedPersonalSession({ kiloUserId: ownerId, sessionId, cloudAgentSessionId })
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe('session_erase_query_failed');
    expect((rejection as Error).message).not.toContain(ownerId);
    expect((rejection as Error).message).not.toContain(sessionId);
    expect((rejection as Error).message).not.toContain('erase worklist query failed');
  });
});

describe('deleteSessionForCloudAgent clone rollback', () => {
  const sourceSessionId = 'ses_12345678901234567890123456';
  const destinationSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
  const kiloUserId = 'usr_test';

  function makeDeleteDb(row?: Record<string, unknown>) {
    const deleteFn = vi.fn(() => ({ where: vi.fn(async () => {}) }));
    const selectResult = vi.fn(async () => (row ? [row] : []));
    const select = {
      from: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      for: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
    };
    const db = {
      select: vi.fn(() => select),
      delete: deleteFn,
      transaction: vi.fn(async callback => callback(db)),
    };
    db.transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => run(db));
    return { db, selectResult, deleteFn };
  }

  function makeDeleteRpc(options: {
    db: ReturnType<typeof makeDeleteDb>['db'];
    destStub: {
      inspectCloneStage: ReturnType<typeof vi.fn>;
      resetCloneStage: ReturnType<typeof vi.fn>;
    };
  }) {
    vi.mocked(getWorkerDb).mockReturnValue(options.db as never);
    vi.mocked(getSessionIngestDO).mockReturnValue(options.destStub as never);
    const ctx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
      props: { caller: 'cloud-agent-next' },
    } as unknown as ConstructorParameters<typeof SessionIngestRPC>[0];
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as ConstructorParameters<typeof SessionIngestRPC>[1];
    return cloudAgentRpc(ctx, env);
  }

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('deletes the row and resets the clone stage only when the clone matches the source', async () => {
    const inspectCloneStage = vi.fn(() => ({
      status: 'complete',
      sourceSessionId,
      destinationSessionId,
    }));
    const resetCloneStage = vi.fn(async () => {});
    const { db, deleteFn } = makeDeleteDb({
      session_id: destinationSessionId,
      kilo_user_id: kiloUserId,
    });
    const rpc = makeDeleteRpc({ db, destStub: { inspectCloneStage, resetCloneStage } });

    await rpc.deleteSessionForCloudAgent({
      sessionId: destinationSessionId,
      kiloUserId,
      cloneSourceSessionId: sourceSessionId,
    });

    expect(inspectCloneStage).toHaveBeenCalledWith({
      sourceSessionId,
      destinationSessionId,
    });
    expect(resetCloneStage).toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalled();
  });

  it('rolls back a clone stage built with a message cut for the same source', async () => {
    // The cut is part of the stage identity, so a cut-less inspect reports
    // mismatch with the same stored source and destination.
    const inspectCloneStage = vi.fn(() => ({
      status: 'mismatch',
      storedSourceSessionId: sourceSessionId,
      storedDestinationSessionId: destinationSessionId,
      storedStage: 'complete',
    }));
    const resetCloneStage = vi.fn(async () => {});
    const { db, deleteFn } = makeDeleteDb({
      session_id: destinationSessionId,
      kilo_user_id: kiloUserId,
    });
    const rpc = makeDeleteRpc({ db, destStub: { inspectCloneStage, resetCloneStage } });

    await rpc.deleteSessionForCloudAgent({
      sessionId: destinationSessionId,
      kiloUserId,
      cloneSourceSessionId: sourceSessionId,
    });

    expect(resetCloneStage).toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalled();
  });

  it('never clears a destination clone that belongs to another source', async () => {
    const inspectCloneStage = vi.fn(() => ({
      status: 'mismatch',
      storedSourceSessionId: 'ses_other_000000000000000000000',
      storedDestinationSessionId: destinationSessionId,
    }));
    const resetCloneStage = vi.fn(async () => {});
    const { db, deleteFn } = makeDeleteDb({
      session_id: destinationSessionId,
      kilo_user_id: kiloUserId,
    });
    const rpc = makeDeleteRpc({ db, destStub: { inspectCloneStage, resetCloneStage } });

    await rpc.deleteSessionForCloudAgent({
      sessionId: destinationSessionId,
      kiloUserId,
      cloneSourceSessionId: sourceSessionId,
    });

    expect(resetCloneStage).not.toHaveBeenCalled();
    expect(deleteFn).not.toHaveBeenCalled();
  });
});

describe('deleteHostedWorkspaceSession pending hosted tombstone', () => {
  it('reports the pending tombstone as a post-commit result and logs safely', async () => {
    const userId = 'oauth/delete-hosted-owner';
    const sessionId = 'ses_12345678901234567890123456';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    hostedRpcMocks.rows.mockResolvedValue({
      deleted: false,
      deletedSessionIds: [],
      rows: [],
    });
    hostedRpcMocks.tombstone.mockRejectedValue(
      new Error(`query failed for ${userId} ${sessionId}`)
    );
    const ctx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
      props: { caller: 'cloud-agent-next' },
    } as unknown as ConstructorParameters<typeof SessionIngestRPC>[0];
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as ConstructorParameters<typeof SessionIngestRPC>[1];
    const rpc = cloudAgentRpc(ctx, env);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(
        rpc.deleteHostedWorkspaceSession({
          kiloUserId: userId,
          workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
          sessionId,
          cloudAgentSessionId,
        })
      ).resolves.toEqual({
        success: true,
        sessionId,
        deletedSessionIds: [],
        hostedCleanupPending: true,
      });
      const logged = errorSpy.mock.calls
        .flat()
        .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
        .join('\n');
      expect(logged).not.toContain(userId);
      expect(logged).not.toContain(sessionId);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('session delete transaction failures', () => {
  const userId = 'oauth/delete-ledger-owner';
  const sessionId = 'ses_12345678901234567890123456';
  const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111' as const;
  const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
  const ctx = {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: { caller: 'cloud-agent-next' },
  } as unknown as ConstructorParameters<typeof SessionIngestRPC>[0];
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://test' },
  } as unknown as ConstructorParameters<typeof SessionIngestRPC>[1];

  const failure = () =>
    new DrizzleQueryError(
      'insert into operation_ledgers (kilo_user_id, operation_key) values ($1, $2)',
      [userId, sessionId],
      new Error(`ledger write failed for ${userId} ${sessionId}`)
    );

  beforeEach(() => {
    hostedRpcMocks.rows.mockReset();
    personalTreeMocks.commit.mockReset();
    personalTreeMocks.prepare.mockReset();
    personalTreeMocks.confirm.mockReset();
    personalTreeMocks.settle.mockReset();
  });

  it('sanitizes a failed hosted-delete transaction into the retryable refusal', async () => {
    hostedRpcMocks.rows.mockRejectedValue(failure());
    const logs = captureLogs();

    try {
      await expect(
        cloudAgentRpc(ctx, env).deleteHostedWorkspaceSession({
          kiloUserId: userId,
          workspaceId,
          sessionId,
          cloudAgentSessionId,
        })
      ).rejects.toThrow(SESSION_DELETE_RETRY);

      expect(logs.error.mock.calls).toStrictEqual([
        [
          'hosted_delete_failed',
          { route: 'rpc_delete_hosted_workspace', reason: 'database_error' },
        ],
      ]);
      expectNoLeak(logs.calls, [userId, sessionId, 'ledger write failed']);
    } finally {
      logs.restore();
    }
  });

  it('sanitizes a failed managed-delete reservation and keeps the identity conflict', async () => {
    personalTreeMocks.prepare.mockRejectedValueOnce(failure());
    const logs = captureLogs();

    try {
      await expect(
        cloudAgentRpc(ctx, env).prepareManagedPersonalSessionDelete({
          kiloUserId: userId,
          sessionId,
          cloudAgentSessionId,
          generation: null,
        })
      ).rejects.toThrow(SESSION_DELETE_RETRY);

      expect(logs.error.mock.calls).toStrictEqual([
        [
          'hosted_delete_failed',
          { route: 'rpc_prepare_managed_personal_delete', reason: 'database_error' },
        ],
      ]);
      expectNoLeak(logs.calls, [userId, sessionId, 'ledger write failed']);

      personalTreeMocks.prepare.mockRejectedValueOnce(new Error(WORKSPACE_IDENTITY_CONFLICT));
      await expect(
        cloudAgentRpc(ctx, env).prepareManagedPersonalSessionDelete({
          kiloUserId: userId,
          sessionId,
          cloudAgentSessionId,
          generation: null,
        })
      ).rejects.toThrow(WORKSPACE_IDENTITY_CONFLICT);
      expect(logs.error).toHaveBeenCalledTimes(1);
    } finally {
      logs.restore();
    }
  });

  it('sanitizes a failed managed-delete confirmation', async () => {
    personalTreeMocks.confirm.mockRejectedValue(failure());
    const logs = captureLogs();

    try {
      await expect(
        cloudAgentRpc(ctx, env).confirmManagedPersonalSessionTeardown({
          kiloUserId: userId,
          sessionId,
          cloudAgentSessionId,
          generation: null,
        })
      ).rejects.toThrow(SESSION_DELETE_RETRY);

      expect(logs.error.mock.calls).toStrictEqual([
        [
          'hosted_delete_failed',
          { route: 'rpc_confirm_managed_personal_teardown', reason: 'database_error' },
        ],
      ]);
      expectNoLeak(logs.calls, [userId, sessionId, 'ledger write failed']);
    } finally {
      logs.restore();
    }
  });

  it('sanitizes a failed erase transaction and a failed settle', async () => {
    const params = { kiloUserId: userId, sessionId, cloudAgentSessionId };
    personalTreeMocks.commit.mockRejectedValueOnce(failure());
    const logs = captureLogs();

    try {
      await expect(cloudAgentRpc(ctx, env).eraseManagedPersonalSession(params)).rejects.toThrow(
        SESSION_DELETE_RETRY
      );
      expect(logs.error.mock.calls).toStrictEqual([
        [
          'hosted_delete_failed',
          { route: 'rpc_erase_managed_personal_session', reason: 'database_error' },
        ],
      ]);
      expectNoLeak(logs.calls, [userId, sessionId, 'ledger write failed']);

      personalTreeMocks.commit.mockResolvedValueOnce({
        kind: 'deleted',
        ids: [],
        rows: [],
        bindings: [],
      });
      personalTreeMocks.settle.mockRejectedValueOnce(failure());
      await expect(cloudAgentRpc(ctx, env).eraseManagedPersonalSession(params)).rejects.toThrow(
        SESSION_DELETE_RETRY
      );
      expect(logs.error).toHaveBeenCalledTimes(2);
      expectNoLeak(logs.calls, [userId, sessionId, 'ledger write failed']);
    } finally {
      logs.restore();
    }
  });
});

describe('Kilo SDK persisted identity schemas', () => {
  it('accepts every stored message id family and rejects non-message, slash-bearing, or NUL-bearing IDs', () => {
    // The stored rule checks the shared stem, not the canonical shape: a row the
    // store already holds keeps the id its sender supplied. Tightening this to
    // MESSAGE_ID_PATTERN would fail the whole stored page for these ids.
    expect(messageIdSchema.safeParse('msg_8bcfe5680000ABZa012ABCDEFp').success).toBe(true);
    expect(messageIdSchema.safeParse('msg_storage').success).toBe(true);
    expect(messageIdSchema.safeParse('msgsynthetic1').success).toBe(true);
    expect(messageIdSchema.safeParse('msg_1b4e28ba-2fa1-11d2-883f-0016d3cca427').success).toBe(
      true
    );
    expect(messageIdSchema.safeParse('other_storage').success).toBe(false);
    expect(messageIdSchema.safeParse('msg_storage/child').success).toBe(false);
    expect(messageIdSchema.safeParse('msg_storage\u0000child').success).toBe(false);
  });

  it('accepts generated part IDs and rejects non-part, slash-bearing, or NUL-bearing IDs', () => {
    expect(partIdSchema.safeParse('prt_storage').success).toBe(true);
    expect(partIdSchema.safeParse('other_storage').success).toBe(false);
    expect(partIdSchema.safeParse('prt_storage/child').success).toBe(false);
    expect(partIdSchema.safeParse('prt_storage\u0000child').success).toBe(false);
  });
});

describe('Kilo SDK message cursor codec', () => {
  it('round-trips the existing opaque base64url wire encoding', () => {
    const cursor = { id: 'msg_user_01', time: 1761000000100 };
    const encoded = encodeKiloSdkMessagesCursor(cursor);

    expect(encoded).toBe('eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MTc2MTAwMDAwMDEwMH0');
    expect(decodeKiloSdkMessagesCursor(encoded)).toEqual(cursor);
    expect(validateKiloSdkMessagesCursor(encoded)).toBe(true);
  });

  it('rejects malformed, non-message, and non-strict cursor payloads', () => {
    const encodeUnchecked = (value: unknown) =>
      btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

    expect(validateKiloSdkMessagesCursor('not-valid')).toBe(false);
    expect(validateKiloSdkMessagesCursor(encodeUnchecked({ id: 'other_01', time: 1 }))).toBe(false);
    expect(
      validateKiloSdkMessagesCursor(encodeUnchecked({ id: 'msg_parent/child', time: 1 }))
    ).toBe(false);
    expect(
      validateKiloSdkMessagesCursor(encodeUnchecked({ id: 'msg_parent\u0000child', time: 1 }))
    ).toBe(false);
    expect(
      validateKiloSdkMessagesCursor(encodeUnchecked({ id: 'msg_user_01', time: 1, extra: true }))
    ).toBe(false);
    expect(validateKiloSdkMessagesCursor(encodeUnchecked({ id: 'msg_user_01', time: -1 }))).toBe(
      false
    );
    expect(
      validateKiloSdkMessagesCursor(encodeUnchecked({ version: 2, beforeMessageId: 'msg_user_01' }))
    ).toBe(false);
    expect(() =>
      decodeKiloSdkMessagesCursor(encodeUnchecked({ id: 'other_01', time: 1 }))
    ).toThrow();
  });

  it('round-trips the longest cursor the schemas accept', () => {
    const cursor = {
      id: `msg${'a'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES - 3)}`,
      time: 1761000000100,
    };
    const encoded = encodeKiloSdkMessagesCursor(cursor);

    expect(encoded.length).toBeLessThanOrEqual(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH);
    expect(decodeKiloSdkMessagesCursor(encoded)).toEqual(cursor);
    expect(validateKiloSdkMessagesCursor(encoded)).toBe(true);
  });

  it('round-trips a multi-byte id at the cursor id byte limit', () => {
    const id = `msg${'😀'.repeat(15)}a`;
    const cursor = { id, time: 1761000000100 };
    const encoded = encodeKiloSdkMessagesCursor(cursor);

    expect(new TextEncoder().encode(id).length).toBe(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES);
    expect(encoded.length).toBeLessThanOrEqual(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH);
    expect(decodeKiloSdkMessagesCursor(encoded)).toEqual(cursor);
  });

  it('rejects an encoded cursor longer than the wire cap without decoding it', () => {
    const oversized = 'A'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH + 1);

    expect(validateKiloSdkMessagesCursor(oversized)).toBe(false);
    expect(() => decodeKiloSdkMessagesCursor(oversized)).toThrow();
    expect(validateKiloSdkMessagesCursor(btoa('x'.repeat(65536)))).toBe(false);
  });

  it('rejects a cursor whose decoded message id is longer than the id cap', () => {
    const oversized = btoa(
      JSON.stringify({
        id: `msg${'a'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES - 2)}`,
        time: 1,
      })
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    expect(oversized.length).toBeLessThanOrEqual(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH);
    expect(validateKiloSdkMessagesCursor(oversized)).toBe(false);
    expect(() => decodeKiloSdkMessagesCursor(oversized)).toThrow();
  });

  it('counts UTF-8 bytes rather than UTF-16 code units for the id cap', () => {
    const overByteCap = `msg${'😀'.repeat(16)}`;
    const payload = btoa(
      String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ id: overByteCap, time: 1 })))
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    expect(overByteCap.length).toBeLessThan(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES);
    expect(validateKiloSdkMessagesCursor(payload)).toBe(false);
    expect(() => encodeKiloSdkMessagesCursor({ id: overByteCap, time: 1 })).toThrow();
  });

  it('counts JSON-escaped bytes in the id cap', () => {
    const escapesAtLimit = Math.floor((MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES - 3) / 2);
    const escapedAtLimit = `msg${'"'.repeat(escapesAtLimit)}`;
    const escapedOverLimit = `msg${'"'.repeat(escapesAtLimit + 1)}`;

    expect(escapedAtLimit.length).toBeLessThan(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES);
    expect(fitsKiloSdkMessagesCursorId(escapedAtLimit)).toBe(true);
    expect(fitsKiloSdkMessagesCursorId(escapedOverLimit)).toBe(false);
    expect(encodeKiloSdkMessagesCursor({ id: escapedAtLimit, time: 1 }).length).toBeLessThanOrEqual(
      MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH
    );
    expect(tryEncodeKiloSdkMessagesCursor({ id: escapedOverLimit, time: 1 })).toBeNull();
  });

  it('reports the wire form of a cursor that satisfies the contract', () => {
    const cursor = { id: 'msg_user_01', time: 1761000000100 };

    expect(tryEncodeKiloSdkMessagesCursor(cursor)).toBe(encodeKiloSdkMessagesCursor(cursor));
  });

  it('rejects characters outside the base64 cursor alphabet', () => {
    expect(validateKiloSdkMessagesCursor('not-valid')).toBe(false);
    expect(validateKiloSdkMessagesCursor('cursor with spaces')).toBe(false);
    expect(validateKiloSdkMessagesCursor('eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MX0=')).toBe(true);
  });

  it('rejects an over-length before cursor at the history request schemas', () => {
    const oversized = 'A'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH + 1);
    const generic = getSessionMessagesSchema.safeParse({
      kiloUserId: 'usr_owner',
      kiloSessionId: sdkSessionInfoFixture.id,
      before: oversized,
    });

    expect(generic.success).toBe(false);
    if (generic.success) throw new Error('expected the oversized cursor to be rejected');
    expect(generic.error.issues.map(issue => issue.path[0])).toContain('before');
    expect(
      getCloudAgentRootSessionMessagesSchema.safeParse({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 10,
        before: oversized,
      }).success
    ).toBe(false);
  });

  it('accepts an encoded cursor at the history request schemas', () => {
    const before = encodeKiloSdkMessagesCursor({ id: 'msg_user_01', time: 1761000000100 });

    expect(
      getSessionMessagesSchema.safeParse({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        before,
      }).success
    ).toBe(true);
    expect(
      getCloudAgentRootSessionMessagesSchema.safeParse({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 10,
        before,
      }).success
    ).toBe(true);
  });
});

/**
 * Every opaque cursor family must accept exactly the canonical unpadded
 * base64url form of its own payload, so the shared codec is exercised the same
 * way for each family.
 */
function describeOpaqueCursorWireRules<TPayload extends { updatedAt: string }>(params: {
  title: string;
  encode(cursor: TPayload): string;
  decode(cursor: string): TPayload;
  validate(cursor: string): boolean;
  payload: TPayload;
}): void {
  describe(params.title, () => {
    it('round-trips a canonical cursor', () => {
      const encoded = params.encode(params.payload);

      expect(params.decode(encoded)).toEqual({ version: 1, ...params.payload });
      expect(params.validate(encoded)).toBe(true);
    });

    it('rejects values outside the base64url charset', () => {
      expect(params.validate('abc+def')).toBe(false);
      expect(params.validate('abc/def')).toBe(false);
    });

    it('rejects a non-canonical encoding of an otherwise valid payload', () => {
      const spaced = JSON.stringify({ version: 1, ...params.payload }).replace(',', ', ');
      const nonCanonical = btoa(spaced).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

      expect(params.validate(nonCanonical)).toBe(false);
      expect(() => params.decode(nonCanonical)).toThrow(/cursor/);
    });

    it('rejects bytes that are not valid UTF-8', () => {
      const invalidUtf8 = btoa(String.fromCharCode(0xff, 0xfe))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');

      expect(params.validate(invalidUtf8)).toBe(false);
    });
  });
}

const cursorUpdatedAt = '2026-05-28 09:13:37.651263+00';

describeOpaqueCursorWireRules<{ updatedAt: string; sessionId: string }>({
  title: 'Cloud Agent root sessions cursor codec',
  encode: encodeCloudAgentRootSessionsCursor,
  decode: decodeCloudAgentRootSessionsCursor,
  validate: validateCloudAgentRootSessionsCursor,
  payload: { updatedAt: cursorUpdatedAt, sessionId: sdkSessionInfoFixture.id },
});

describeOpaqueCursorWireRules<{ updatedAt: string; workspaceId: string }>({
  title: 'Cloud Agent workspaces cursor codec',
  encode: encodeCloudAgentWorkspacesCursor,
  decode: decodeCloudAgentWorkspacesCursor,
  validate: validateCloudAgentWorkspacesCursor,
  payload: {
    updatedAt: cursorUpdatedAt,
    workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
  },
});

describe('SessionIngestRPC.resolveCloudAgentRootSessionForKiloSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns the Cloud Agent session ID for an owned root Kilo session mapping', async () => {
    const { db, select } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    const rpc = makeRpc(db);

    const result = await rpc.resolveCloudAgentRootSessionForKiloSession({
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
    });

    expect(result).toEqual({ cloudAgentSessionId: 'agent_owned_root' });
    expect(db.select).toHaveBeenCalledWith({ cloudAgentSessionId: expect.anything() });
    expect(select.leftJoin).toHaveBeenCalledWith(organization_memberships, expect.anything());
    expect(or).toHaveBeenCalled();
  });

  it('returns null when no owned Cloud Agent root mapping is found', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    const result = await rpc.resolveCloudAgentRootSessionForKiloSession({
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
    });

    expect(result).toBeNull();
  });

  it('returns null when the selected row has no Cloud Agent mapping', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: null }]);
    const rpc = makeRpc(db);

    const result = await rpc.resolveCloudAgentRootSessionForKiloSession({
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
    });

    expect(result).toBeNull();
  });

  it('rejects invalid Kilo session IDs before querying the database', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await expect(
      rpc.resolveCloudAgentRootSessionForKiloSession({
        kiloUserId: 'usr_owner',
        kiloSessionId: 'not-a-session',
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('SessionIngestRPC.getCloudAgentRootSessionSnapshot', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns a materialized SDK snapshot only for an owned root Cloud Agent mapping', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkSessionSnapshot: vi.fn(async () => ({
        kind: 'value',
        info: sdkSessionInfoFixture,
        byteLength: 512,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionSnapshot({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      snapshot: { kind: 'value', info: sdkSessionInfoFixture, byteLength: 512 },
    });

    const { db: missingDb } = makeDbFakes([]);
    const missingRpc = makeRpc(missingDb);
    await expect(
      missingRpc.getCloudAgentRootSessionSnapshot({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toBeNull();
  });

  it('preserves explicit bounded and pending outcomes for an authorized root', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_pending_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkSessionSnapshot: vi
        .fn()
        .mockResolvedValueOnce({ kind: 'pending' })
        .mockResolvedValueOnce({ kind: 'too_large', maximumBytes: 8 * 1024 * 1024 })
        .mockResolvedValueOnce({ kind: 'retryable_failure' }),
    } as never);
    const rpc = makeRpc(db);

    for (const snapshot of [
      { kind: 'pending' },
      { kind: 'too_large', maximumBytes: 8 * 1024 * 1024 },
      { kind: 'retryable_failure' },
    ]) {
      await expect(
        rpc.getCloudAgentRootSessionSnapshot({
          kiloUserId: 'usr_owner',
          kiloSessionId: sdkSessionInfoFixture.id,
        })
      ).resolves.toEqual({
        kiloSessionId: sdkSessionInfoFixture.id,
        cloudAgentSessionId: 'agent_pending_root',
        snapshot,
      });
    }
  });

  it('returns invalid_data when a persisted snapshot is outside the strict outward contract', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_invalid_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkSessionSnapshot: vi.fn(async () => ({
        kind: 'value',
        info: { ...sdkSessionInfoFixture, time: { created: 'invalid', updated: 1761000001000 } },
        byteLength: 512,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionSnapshot({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_invalid_root',
      snapshot: { kind: 'invalid_data' },
    });
  });

  it('does not convert snapshot DO failures into invalid_data', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_failed_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkSessionSnapshot: vi.fn(async () => {
        throw new Error('snapshot unavailable');
      }),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionSnapshot({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).rejects.toThrow('snapshot unavailable');
  });
});

describe('SessionIngestRPC.getCloudAgentRootSessionMessages', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns null for an unavailable root and distinguishes pending from empty materialized history', async () => {
    const { db: missingDb } = makeDbFakes([]);
    const missingRpc = makeRpc(missingDb);
    await expect(
      missingRpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toBeNull();

    const { db: ownedDb } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ messages: [], nextCursor: null }),
    } as never);
    const ownedRpc = makeRpc(ownedDb);

    await expect(
      ownedRpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: null,
    });
    await expect(
      ownedRpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });
  });

  it('returns full materialized history for native limit zero requests', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [sdkStoredMessageFixture],
      nextCursor: null,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 0,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { messages: [sdkStoredMessageFixture], nextCursor: null, omittedItemCount: 0 },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({ limit: 0, before: undefined });
  });

  it('normalizes legacy history pages without omission metadata to zero', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({ messages: [], nextCursor: null })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toMatchObject({
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });
  });

  it('returns exact persisted SDK message history and forwards native paging input', async () => {
    const cursor = 'eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MTc2MTAwMDAwMDEwMH0';
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [sdkStoredMessageFixture],
      nextCursor: cursor,
      omittedItemCount: 3,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 2,
        before: cursor,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { messages: [sdkStoredMessageFixture], nextCursor: cursor, omittedItemCount: 3 },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({ limit: 2, before: cursor });
  });

  it('omits identity-valid future parts from persisted history and reports the omission', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: sdkUserMessageFixture,
            parts: [
              sdkTextPartFixture,
              {
                id: 'prt_future_01',
                sessionID: sdkSessionInfoFixture.id,
                messageID: sdkUserMessageFixture.id,
                type: 'future-safe-part',
                payload: { value: 'new CLI field' },
              },
            ],
          },
        ],
        nextCursor: null,
        omittedItemCount: 3,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: {
        messages: [sdkStoredMessageFixture],
        nextCursor: null,
        omittedItemCount: 4,
      },
    });
  });

  it('returns invalid_data for future parts with malformed persisted identities', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: sdkUserMessageFixture,
            parts: [
              {
                id: 'other_future_01',
                sessionID: sdkSessionInfoFixture.id,
                messageID: sdkUserMessageFixture.id,
                type: 'future-safe-part',
              },
            ],
          },
        ],
        nextCursor: null,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { kind: 'invalid_data' },
    });
  });

  it('normalizes a persisted textless reasoning part instead of failing the whole history', async () => {
    // Mirrors the e1 device fixture: message 2 carries a reasoning part with
    // NO text field. Before the read-seam normalization the strict part schema
    // rejected it and the whole page degraded to invalid_data, so the agent
    // chat screen never rendered the transcript.
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    const assistantInfo = {
      id: 'msg_asst_01',
      sessionID: sdkSessionInfoFixture.id,
      role: 'assistant' as const,
      time: { created: 2, completed: 3 },
      parentID: sdkUserMessageFixture.id,
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    };
    const textlessReasoningPart = {
      id: 'prt_r_bad',
      sessionID: sdkSessionInfoFixture.id,
      messageID: assistantInfo.id,
      type: 'reasoning' as const,
      time: { start: 1, end: 2 },
    };
    const whitespaceReasoningPart = {
      ...textlessReasoningPart,
      id: 'prt_r_ws',
      time: { start: 2, end: 3 },
      text: '   \n\t  ',
    };
    const answerPart = {
      id: 'prt_t_ok',
      sessionID: sdkSessionInfoFixture.id,
      messageID: assistantInfo.id,
      type: 'text' as const,
      text: 'Release ships on Tuesday',
    };
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          { info: sdkUserMessageFixture, parts: [sdkTextPartFixture] },
          {
            info: assistantInfo,
            parts: [textlessReasoningPart, whitespaceReasoningPart, answerPart],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: {
        messages: [
          sdkStoredMessageFixture,
          {
            info: assistantInfo,
            parts: [{ ...textlessReasoningPart, text: '' }, whitespaceReasoningPart, answerPart],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });
  });

  it('strips additive fields from recognized persisted parts', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: sdkUserMessageFixture,
            parts: [{ ...sdkTextPartFixture, futureField: 'not-yet-reviewed' }],
          },
        ],
        nextCursor: null,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { messages: [sdkStoredMessageFixture], nextCursor: null, omittedItemCount: 0 },
    });
  });

  it('omits legacy before/after summary diffs while preserving current patch diffs for public projection', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    const currentDiff = {
      file: '/workspace/private/current.ts',
      patch: '@@ -1 +1 @@',
      additions: 1,
      deletions: 1,
    };
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: {
              ...sdkUserMessageFixture,
              summary: {
                title: 'Persisted summary',
                diffs: [
                  {
                    file: '/workspace/private/historical.ts',
                    before: 'const value = 1;',
                    after: 'const value = 2;',
                    additions: 1,
                    deletions: 1,
                  },
                  currentDiff,
                ],
              },
            },
            parts: [sdkTextPartFixture],
          },
        ],
        nextCursor: null,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: {
        messages: [
          {
            info: {
              ...sdkUserMessageFixture,
              summary: { title: 'Persisted summary', diffs: [currentDiff] },
            },
            parts: [sdkTextPartFixture],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });
  });

  it('returns invalid_data for ambiguous summary diffs instead of silently discarding current patch detail', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: {
              ...sdkUserMessageFixture,
              summary: {
                diffs: [
                  {
                    file: '/workspace/private/ambiguous.ts',
                    patch: '@@ -1 +1 @@',
                    before: 'const value = 1;',
                    after: 'const value = 2;',
                    additions: 1,
                    deletions: 1,
                  },
                ],
              },
            },
            parts: [sdkTextPartFixture],
          },
        ],
        nextCursor: null,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { kind: 'invalid_data' },
    });
  });

  it('returns invalid_data for malformed historical summary diffs instead of silently dropping them', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [
          {
            info: {
              ...sdkUserMessageFixture,
              summary: {
                diffs: [
                  {
                    file: '/workspace/private/historical.ts',
                    before: 1,
                    after: 'const value = 2;',
                    additions: 1,
                    deletions: 1,
                  },
                ],
              },
            },
            parts: [sdkTextPartFixture],
          },
        ],
        nextCursor: null,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { kind: 'invalid_data' },
    });
  });

  it('does not convert transcript DO failures into invalid_data', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_failed_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => {
        throw new Error('transcript unavailable');
      }),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).rejects.toThrow('transcript unavailable');
  });

  it('preserves a retryable history outcome for facade error mapping', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        kind: 'retryable_failure',
        phase: 'page_parts',
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 1,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: { kind: 'retryable_failure', phase: 'page_parts' },
    });
  });

  it('preserves a durable too-large history outcome for facade error mapping', async () => {
    const { db } = makeDbFakes([{ cloudAgentSessionId: 'agent_owned_root' }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        kind: 'too_large',
        maximumBytes: 8 * 1024 * 1024,
        phase: 'message_scan',
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 1,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      cloudAgentSessionId: 'agent_owned_root',
      history: {
        kind: 'too_large',
        maximumBytes: 8 * 1024 * 1024,
        phase: 'message_scan',
      },
    });
  });

  it('rejects before without a positive limit and invalid paging input before mapping lookup', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        before: 'not-valid',
      })
    ).rejects.toThrow();
    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 0,
        before: 'not-valid',
      })
    ).rejects.toThrow();
    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 2,
        before: 'not-valid',
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects a decodable non-message cursor before mapping lookup', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);
    const cursor = btoa(JSON.stringify({ id: 'other_01', time: 1 })).replace(/=+$/g, '');

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 2,
        before: cursor,
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects positive page limits above the shared maximum before mapping lookup', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentRootSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE + 1,
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('SessionIngestRPC.listCloudAgentRootSessions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns a stable page for equal timestamps without opening session DOs', async () => {
    const secondSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    const createdAt = '2026-05-27 20:53:24.190157+00';
    const updatedAt = '2026-05-28 09:13:37.651263+00';
    const thirdSessionId = 'ses_00000000000000000000000000';
    const { db, select } = makeDbFakes([
      {
        kiloSessionId: secondSessionId,
        cloudAgentSessionId: 'agent_same_time_b',
        workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
        userId: 'usr_owner',
        organizationId: null,
        title: 'Second',
        gitUrl: 'https://token:secret@github.com/acme/repo.git?token=secret#readme',
        gitBranch: 'feature/equal-timestamps',
        profileId: '11111111-1111-4111-8111-111111111111',
        createdOnPlatform: 'cloud-agent-web',
        createdAt,
        updatedAt,
      },
      {
        kiloSessionId: sdkSessionInfoFixture.id,
        cloudAgentSessionId: 'agent_same_time_a',
        workspaceId: 'worktree_22222222-2222-4222-8222-222222222222',
        userId: 'usr_owner',
        organizationId: '22222222-2222-4222-8222-222222222222',
        title: 'First',
        gitUrl: null,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'cloud-agent-desktop',
        createdAt,
        updatedAt,
      },
      {
        kiloSessionId: thirdSessionId,
        cloudAgentSessionId: 'agent_same_time_0',
        workspaceId: 'worktree_33333333-3333-4333-8333-333333333333',
        userId: 'usr_owner',
        organizationId: null,
        title: 'Overflow sentinel',
        gitUrl: null,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'cloud-agent-web',
        createdAt,
        updatedAt,
      },
    ]);
    const rpc = makeRpc(db);

    const page = await rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner', limit: 2 });

    expect(page.items).toEqual([
      {
        kiloSessionId: secondSessionId,
        cloudAgentSessionId: 'agent_same_time_b',
        workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
        userId: 'usr_owner',
        organizationId: null,
        title: 'Second',
        gitUrl: 'https://github.com/acme/repo.git',
        gitBranch: 'feature/equal-timestamps',
        profileId: '11111111-1111-4111-8111-111111111111',
        createdOnPlatform: 'cloud-agent-web',
        created: new Date(createdAt).getTime(),
        updated: new Date(updatedAt).getTime(),
      },
      {
        kiloSessionId: sdkSessionInfoFixture.id,
        cloudAgentSessionId: 'agent_same_time_a',
        workspaceId: 'worktree_22222222-2222-4222-8222-222222222222',
        userId: 'usr_owner',
        organizationId: '22222222-2222-4222-8222-222222222222',
        title: 'First',
        gitUrl: null,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'cloud-agent-desktop',
        created: new Date(createdAt).getTime(),
        updated: new Date(updatedAt).getTime(),
      },
    ]);
    expect(page.nextCursor).not.toBeNull();
    expect(decodeCloudAgentRootSessionsCursor(page.nextCursor!)).toEqual({
      version: 1,
      updatedAt,
      sessionId: sdkSessionInfoFixture.id,
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
    expect(select.leftJoin).toHaveBeenCalledWith(organization_memberships, expect.anything());
    expect(select.leftJoin).toHaveBeenCalledWith(organizations, expect.anything());
    expect(or).toHaveBeenCalled();
    expect(isNotNull).toHaveBeenCalledWith(cli_sessions_v2.cloud_agent_session_id);
    expect(desc).toHaveBeenNthCalledWith(1, cli_sessions_v2.updated_at);
    expect(desc).toHaveBeenNthCalledWith(2, cli_sessions_v2.session_id);
    expect(select.orderBy).toHaveBeenCalled();
    expect(select.limit).toHaveBeenCalledWith(3);
  });

  it('uses the descending timestamp and session ID continuation predicate', async () => {
    const updatedAt = '2026-05-28 09:13:37.651263+00';
    const cursor = encodeCloudAgentRootSessionsCursor({
      updatedAt,
      sessionId: sdkSessionInfoFixture.id,
    });
    const { db, whereCondition } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner', cursor, limit: 10 });

    expect(lt).toHaveBeenCalledWith(cli_sessions_v2.updated_at, updatedAt);
    expect(lt).toHaveBeenCalledWith(cli_sessions_v2.session_id, sdkSessionInfoFixture.id);
    const condition = whereCondition();
    expect(condition).toBeDefined();
    const query = new PgDialect().sqlToQuery(condition!);
    expect(query.sql).toContain('"cli_sessions_v2"."updated_at" < $');
    expect(query.sql).toContain('"cli_sessions_v2"."updated_at" = $');
    expect(query.sql).toContain('"cli_sessions_v2"."session_id" < $');
    expect(query.params).toEqual(
      expect.arrayContaining(['usr_owner', updatedAt, sdkSessionInfoFixture.id])
    );
  });

  it('includes personal and current organizations while excluding revoked and deleted organizations', async () => {
    const { db, whereCondition } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner' });

    const condition = whereCondition();
    expect(condition).toBeDefined();
    const query = new PgDialect().sqlToQuery(condition!);
    expect(query.sql).toContain('"cli_sessions_v2"."organization_id" is null');
    expect(query.sql).toContain('"organization_memberships"."id" is not null');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.params).toContain('usr_owner');
  });

  it('returns mapped roots without requiring a materialized SDK snapshot and bounds fields', async () => {
    const timestamp = '2026-05-28 09:13:37.651263+00';
    const longTitle = 'x'.repeat(600);
    const { db } = makeDbFakes([
      {
        kiloSessionId: sdkSessionInfoFixture.id,
        cloudAgentSessionId: 'agent_org_root',
        workspaceId: null,
        userId: 'usr_owner',
        organizationId: null,
        title: longTitle,
        gitUrl: 'not a repository URL with token=secret',
        gitBranch: 'bad\nbranch',
        profileId: null,
        createdOnPlatform: 'cloud-agent-web',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);
    const rpc = makeRpc(db);

    await expect(rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner' })).resolves.toEqual({
      items: [
        {
          kiloSessionId: sdkSessionInfoFixture.id,
          cloudAgentSessionId: 'agent_org_root',
          workspaceId: null,
          userId: 'usr_owner',
          organizationId: null,
          title: longTitle.slice(0, 512),
          gitUrl: null,
          gitBranch: null,
          profileId: null,
          createdOnPlatform: 'cloud-agent-web',
          created: new Date(timestamp).getTime(),
          updated: new Date(timestamp).getTime(),
        },
      ],
      nextCursor: null,
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('keeps the legacy start lower bound for compatible callers', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await rpc.listCloudAgentRootSessions({
      kiloUserId: 'usr_owner',
      start: 1761000000000,
    });

    expect(gte).toHaveBeenCalledWith(
      cli_sessions_v2.updated_at,
      new Date(1761000000000).toISOString()
    );
  });

  it('rejects unsafe list bounds and cursors before querying root mappings', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);
    vi.mocked(getWorkerDb).mockClear();

    await expect(
      rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner', limit: 0 })
    ).rejects.toThrow();
    await expect(
      rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner', limit: 101 })
    ).rejects.toThrow();
    await expect(
      rpc.listCloudAgentRootSessions({ kiloUserId: 'usr_owner', cursor: 'eyJzcWwiOiJkcm9wIn0' })
    ).rejects.toThrow();
    await expect(
      rpc.listCloudAgentRootSessions({
        kiloUserId: 'usr_owner',
        cursor: btoa(
          JSON.stringify({
            version: 1,
            updatedAt: '2026-05-28T09:13:37.651Z',
            sessionId: sdkSessionInfoFixture.id,
            sql: 'arbitrary content',
          })
        ).replace(/=+$/g, ''),
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});

describe('SessionIngestRPC hosted workspace catalog', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('groups distinct workspace IDs with workspace and root metadata and bounded nested roots', async () => {
    const firstWorkspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const secondWorkspaceId = 'worktree_22222222-2222-4222-8222-222222222222';
    const createdAt = '2026-05-27 20:53:24.190157+00';
    const updatedAt = '2026-05-28 09:13:37.651263+00';
    const workspaceRows: WorkspaceRow[] = [
      {
        workspaceId: firstWorkspaceId,
        userId: 'usr_owner',
        organizationId: null,
        name: 'First workspace',
        gitUrl: 'https://github.com/acme/repo',
        worktreeGitBranch: 'kilo/first',
        rootSessionGitBranch: 'feature/first',
        profileId: null,
        deletionStartedAt: null,
        createdAt,
        updatedAt,
        lastActivityAt: updatedAt,
      },
      {
        workspaceId: secondWorkspaceId,
        userId: 'usr_owner',
        organizationId: null,
        name: null,
        gitUrl: 'https://gitlab.com/acme/repo',
        worktreeGitBranch: null,
        rootSessionGitBranch: 'feature/second',
        profileId: '11111111-1111-4111-8111-111111111111',
        deletionStartedAt: updatedAt,
        createdAt,
        updatedAt,
        lastActivityAt: updatedAt,
      },
    ];
    const nestedRows = workspaceRows.map((workspace, index) => ({
      kiloSessionId: index === 0 ? sdkSessionInfoFixture.id : 'ses_abcdefghijklmnopqrstuvwxyz',
      cloudAgentSessionId: `workspace_${index}`,
      workspaceId: workspace.workspaceId,
      userId: workspace.userId,
      organizationId: workspace.organizationId,
      title: `Root ${index}`,
      gitUrl: workspace.gitUrl,
      gitBranch: workspace.rootSessionGitBranch,
      profileId: workspace.profileId,
      createdOnPlatform: 'cloud-agent-web',
      createdAt,
      updatedAt,
      rank: 1,
    }));
    const { db, builders, havingConditions, whereConditions } = makeWorkspaceDbFakes([
      workspaceRows,
      [],
      nestedRows,
    ]);
    const rpc = makeRpc(db);

    const page = await rpc.listCloudAgentWorkspaces({
      kiloUserId: 'usr_owner',
      repositoryUrl: 'git@github.com:ACME/REPO.git',
      sessionLimit: 1,
    });

    expect(page.items).toEqual([
      expect.objectContaining({
        workspaceId: secondWorkspaceId,
        repositoryProvider: 'gitlab',
        gitBranch: 'feature/second',
        deletionState: 'deleting',
        sessions: [expect.objectContaining({ workspaceId: secondWorkspaceId })],
      }),
      expect.objectContaining({
        workspaceId: firstWorkspaceId,
        repositoryProvider: 'github',
        gitUrl: 'https://github.com/acme/repo',
        gitBranch: 'kilo/first',
        deletionState: 'active',
        sessions: [
          expect.objectContaining({ workspaceId: firstWorkspaceId, gitBranch: 'feature/first' }),
        ],
      }),
    ]);
    expect(page.nextCursor).toBeNull();
    const query = new PgDialect().sqlToQuery(whereConditions[0]!);
    expect(query.sql).toContain('"cli_sessions_v2"."parent_session_id" is null');
    expect(query.sql).toContain('"cli_sessions_v2"."cloud_agent_session_id" is not null');
    expect(query.sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" is not null');
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_completed_at" is null');
    const havingQuery = new PgDialect().sqlToQuery(havingConditions[0]!);
    expect(havingQuery.sql).toContain('array_agg');
    expect(havingQuery.params).toContain('https://github.com/acme/repo');
    expect(builders[0]!.limit).toHaveBeenCalledWith(51);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('projects a worktree-only workspace without a chat profile', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const timestamp = '2026-05-28 09:13:37.651263+00';
    const { db } = makeWorkspaceDbFakes(
      [[], [], []],
      [
        [
          {
            workspaceId,
            userId: 'user-1',
            organizationId: null,
            name: 'Blank workspace',
            gitUrl: null,
            gitBranch: null,
            deletionStartedAt: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
      ]
    );

    const rpc = makeRpc(db);
    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: 'user-1', workspaceId })
    ).resolves.toMatchObject({ workspaceId, sessions: [], profileId: null });
  });

  it('uses a stable workspace cursor and rejects guessed owner/cursor input before IO', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const updatedAt = '2026-05-28 09:13:37.651263+00';
    const overflowRows: WorkspaceRow[] = Array.from({ length: 2 }, (_, index) => ({
      workspaceId: index === 0 ? workspaceId : 'worktree_22222222-2222-4222-8222-222222222222',
      userId: 'usr_owner',
      organizationId: null,
      name: null,
      gitUrl: null,
      worktreeGitBranch: null,
      rootSessionGitBranch: null,
      profileId: null,
      deletionStartedAt: null,
      createdAt: updatedAt,
      updatedAt,
      lastActivityAt: updatedAt,
    }));
    const { db } = makeWorkspaceDbFakes([overflowRows, [], []]);
    const rpc = makeRpc(db);

    const page = await rpc.listCloudAgentWorkspaces({ kiloUserId: 'usr_owner', limit: 1 });

    expect(decodeCloudAgentWorkspacesCursor(page.nextCursor!)).toEqual({
      version: 1,
      updatedAt,
      workspaceId: 'worktree_22222222-2222-4222-8222-222222222222',
    });

    vi.mocked(getWorkerDb).mockClear();
    await expect(
      rpc.listCloudAgentWorkspaces({
        kiloUserId: 'usr_owner',
        cursor: 'not-a-cursor',
      })
    ).rejects.toThrow();
    await expect(
      rpc.getCloudAgentWorkspace({
        kiloUserId: 'usr_owner',
        workspaceId: 'not-a-worktree',
      } as never)
    ).rejects.toThrow();
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('returns only an authorized completed tombstone when no active root exists', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const timestamp = '2026-05-28 09:13:37.651263+00';
    const { db, whereConditions } = makeWorkspaceDbFakes([
      [],
      [
        {
          workspaceId,
          userId: 'usr_owner',
          organizationId: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    ]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentWorkspace({ kiloUserId: 'usr_owner', workspaceId })
    ).resolves.toEqual({
      workspaceId,
      userId: 'usr_owner',
      organizationId: null,
      name: null,
      repositoryProvider: null,
      gitUrl: null,
      gitBranch: null,
      profileId: null,
      deletionState: 'deleted',
      created: new Date(timestamp).getTime(),
      updated: new Date(timestamp).getTime(),
      lastActivity: new Date(timestamp).getTime(),
      sessions: [],
      nextSessionCursor: null,
    });
    const tombstoneQuery = new PgDialect().sqlToQuery(whereConditions.at(-1)!);
    expect(tombstoneQuery.sql).toContain('"cloud_agent_worktrees"."worktree_id" = $');
    expect(tombstoneQuery.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" = $');
    expect(tombstoneQuery.sql).toContain('"deletion_completed_at" is not null');
    expect(tombstoneQuery.params).toEqual(expect.arrayContaining([workspaceId, 'usr_owner']));
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('reports stored activity and journal progress for an active workspace', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const timestamp = '2026-05-28 09:13:37.651263+00';
    const workspaceRow: WorkspaceRow = {
      workspaceId,
      userId: 'usr_owner',
      organizationId: null,
      name: null,
      gitUrl: null,
      worktreeGitBranch: null,
      rootSessionGitBranch: null,
      profileId: null,
      deletionStartedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastActivityAt: timestamp,
    };
    const { db, whereConditions } = makeWorkspaceDbFakes([
      [workspaceRow],
      [],
      [
        {
          kiloSessionId: sdkSessionInfoFixture.id,
          cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
          workspaceId,
          userId: 'usr_owner',
          organizationId: null,
          title: 'Root',
          gitUrl: null,
          gitBranch: null,
          profileId: null,
          createdOnPlatform: 'cloud-agent-web',
          createdAt: timestamp,
          updatedAt: timestamp,
          rank: 1,
        },
      ],
      [
        {
          deletionStartedAt: null,
          deletionCompletedAt: null,
          deletionManifest: null,
          runtimeLocations: [],
          deletedSessionIds: null,
        },
      ],
      [{ activeSessionCount: 2 }],
    ]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentWorkspaceStatus({ kiloUserId: 'usr_owner', workspaceId })
    ).resolves.toEqual({
      workspaceId,
      userId: 'usr_owner',
      organizationId: null,
      deletionState: 'active',
      sandboxId: null,
      activeSessionCount: 2,
      deletion: {
        started: false,
        completed: false,
        startedAt: null,
        phase: 'not_started',
        sessionCount: 0,
        runtimeLocationCount: 0,
        completedRuntimeLocationCount: 0,
        remainingRuntimeLocationCount: 0,
        deletedSessionIds: [],
      },
    });
    const activityQuery = new PgDialect().sqlToQuery(whereConditions.at(-1)!);
    expect(activityQuery.sql).toContain('"cli_sessions_v2"."kilo_user_id" = $');
    expect(activityQuery.sql).toContain('"cli_sessions_v2"."cloud_agent_worktree_id" = $');
    expect(activityQuery.sql).toContain(
      '"cli_sessions_v2"."cloud_agent_session_scope_id" is not null'
    );
    expect(activityQuery.params).toEqual(expect.arrayContaining([workspaceId, 'usr_owner']));
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('reuses a caller-authorized workspace without repeating the catalog query', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const { db, builders } = makeWorkspaceDbFakes([
      [
        {
          deletionStartedAt: null,
          deletionCompletedAt: null,
          deletionManifest: null,
          runtimeLocations: [],
          deletedSessionIds: null,
        },
      ],
      [{ activeSessionCount: 1 }],
    ]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentWorkspaceStatus({
        kiloUserId: 'usr_owner',
        workspaceId,
        authorizedWorkspace: {
          userId: 'usr_owner',
          organizationId: null,
          deletionState: 'active',
        },
      })
    ).resolves.toMatchObject({ workspaceId, activeSessionCount: 1 });
    expect(builders).toHaveLength(2);
  });

  it.each([
    {
      version: 2,
      runtimeLocations: [
        { sandboxId: 'invalid-provider', provider: 'unknown' },
        { sandboxId: 'sandbox-1', provider: 'cloudflare-containers' },
        { sandboxId: 'sandbox-2', provider: 'cloudflare-containers' },
      ],
      expectedSandboxId: 'sandbox-1',
    },
    { version: 2, runtimeLocations: [], expectedSandboxId: null },
    {
      version: 1,
      runtimeLocations: [{ sandboxId: 'sandbox-1', provider: 'cloudflare-containers' }],
      expectedSandboxId: null,
    },
  ])(
    'returns sandboxId $expectedSandboxId for a version $version workspace',
    async ({ version, runtimeLocations, expectedSandboxId }) => {
      const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
      const { db } = makeWorkspaceDbFakes([
        [{ version, runtimeLocations }],
        [{ activeSessionCount: 0 }],
      ]);
      const rpc = makeRpc(db);
      await expect(
        rpc.getCloudAgentWorkspaceStatus({
          kiloUserId: 'user-1',
          workspaceId,
          authorizedWorkspace: {
            userId: 'user-1',
            organizationId: null,
            deletionState: 'active',
          },
        })
      ).resolves.toMatchObject({ sandboxId: expectedSandboxId });
    }
  );

  it('reports incomplete journal progress without touching a deleted workspace twice', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const timestamp = '2026-05-28 09:13:37.651263+00';
    const workspaceRow: WorkspaceRow = {
      workspaceId,
      userId: 'usr_owner',
      organizationId: null,
      name: null,
      gitUrl: null,
      worktreeGitBranch: null,
      rootSessionGitBranch: null,
      profileId: null,
      deletionStartedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastActivityAt: timestamp,
    };
    const { db } = makeWorkspaceDbFakes([
      [workspaceRow],
      [],
      [],
      [
        {
          deletionStartedAt: timestamp,
          deletionCompletedAt: null,
          deletionManifest: {
            version: 1,
            sessions: [
              {
                sessionId: sdkSessionInfoFixture.id,
                cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
              },
              { sessionId: 'ses_22222222222222222222222222', cloudAgentSessionId: null },
            ],
            completedRuntimeLocations: [
              { sandboxId: 'usr-original-route', provider: 'cloudflare' },
            ],
          },
          runtimeLocations: [
            { sandboxId: 'usr-original-route', provider: 'cloudflare' },
            { sandboxId: 'usr-pending-route', provider: 'cloudflare' },
          ],
          deletedSessionIds: null,
        },
      ],
      [{ activeSessionCount: 0 }],
    ]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentWorkspaceStatus({ kiloUserId: 'usr_owner', workspaceId })
    ).resolves.toMatchObject({
      deletionState: 'deleting',
      activeSessionCount: 0,
      deletion: {
        started: true,
        completed: false,
        startedAt: new Date(timestamp).getTime(),
        phase: 'runtime_cleanup',
        sessionCount: 2,
        runtimeLocationCount: 2,
        completedRuntimeLocationCount: 1,
        remainingRuntimeLocationCount: 1,
        deletedSessionIds: [],
      },
    });
  });

  it('reports a completed tombstone without counting stored sessions', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const timestamp = '2026-05-28 09:13:37.651263+00';
    const { db } = makeWorkspaceDbFakes([
      [],
      [
        {
          workspaceId,
          userId: 'usr_owner',
          organizationId: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      [
        {
          deletionStartedAt: timestamp,
          deletionCompletedAt: timestamp,
          deletionManifest: null,
          runtimeLocations: [],
          deletedSessionIds: [sdkSessionInfoFixture.id],
        },
      ],
    ]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentWorkspaceStatus({ kiloUserId: 'usr_owner', workspaceId })
    ).resolves.toEqual({
      workspaceId,
      userId: 'usr_owner',
      organizationId: null,
      deletionState: 'deleted',
      sandboxId: null,
      activeSessionCount: 0,
      deletion: {
        started: true,
        completed: true,
        startedAt: new Date(timestamp).getTime(),
        phase: 'completed',
        sessionCount: 1,
        runtimeLocationCount: 0,
        completedRuntimeLocationCount: 0,
        remainingRuntimeLocationCount: 0,
        deletedSessionIds: [sdkSessionInfoFixture.id],
      },
    });
  });

  it('returns null for an unknown or foreign workspace', async () => {
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
    const { db } = makeWorkspaceDbFakes([[], []]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getCloudAgentWorkspaceStatus({ kiloUserId: 'usr_owner', workspaceId })
    ).resolves.toBeNull();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });
});

describe('SessionIngestRPC.getSessionMessages (authorized generic history)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns the bounded latest page for an owned Kilo session with the default limit', async () => {
    const { db } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [sdkStoredMessageFixture],
      nextCursor: 'eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MTc2MTAwMDAwMDEwMH0',
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({ kiloUserId: 'usr_owner', kiloSessionId: sdkSessionInfoFixture.id })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: {
        messages: [sdkStoredMessageFixture],
        nextCursor: 'eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MTc2MTAwMDAwMDEwMH0',
        omittedItemCount: 0,
      },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({
      limit: DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE,
      before: undefined,
    });
  });

  it('requires the session organization to be live before reading messages', async () => {
    const { db, select } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => null),
    } as never);
    const rpc = makeRpc(db);

    await rpc.getSessionMessages({
      kiloUserId: 'usr_owner',
      kiloSessionId: sdkSessionInfoFixture.id,
    });

    expect(select.leftJoin).toHaveBeenCalledWith(organization_memberships, expect.anything());
    expect(select.leftJoin).toHaveBeenCalledWith(organizations, expect.anything());
    // The manifest membership read runs first; the legacy accessibility query follows it and
    // still proves the live organization.
    const generated = select.where.mock.calls
      .map(call => call[0])
      .filter((condition): condition is SQL => condition instanceof SQL)
      .map(condition => new PgDialect().sqlToQuery(condition).sql);
    expect(generated[0]).toContain('@>');
    expect(generated[0]).not.toContain('jsonb_array_elements');
    expect(generated.some(sql => /"organizations"\."deleted_at" is null/i.test(sql))).toBe(true);
  });

  it('defaults omitted limit to the shared page size and pairs it with a continuation cursor', async () => {
    const { db } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [sdkStoredMessageFixture],
      nextCursor: null,
      omittedItemCount: 0,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);
    const rpc = makeRpc(db);
    const cursor = encodeKiloSdkMessagesCursor({ id: 'msg_user_01', time: 1761000000100 });

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        before: cursor,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: {
        messages: [sdkStoredMessageFixture],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({
      limit: DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE,
      before: cursor,
    });
  });

  it('forwards an explicit limit and a decoded cursor to the DO bounded reader', async () => {
    const { db } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    const readKiloSdkMessages = vi.fn(async () => ({
      messages: [sdkStoredMessageFixture],
      nextCursor: null,
      omittedItemCount: 1,
    }));
    vi.mocked(getSessionIngestDO).mockReturnValue({ readKiloSdkMessages } as never);
    const rpc = makeRpc(db);
    const cursor = encodeKiloSdkMessagesCursor({ id: 'msg_user_01', time: 1761000000100 });

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 50,
        before: cursor,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: {
        messages: [sdkStoredMessageFixture],
        nextCursor: null,
        omittedItemCount: 1,
      },
    });
    expect(readKiloSdkMessages).toHaveBeenCalledWith({ limit: 50, before: cursor });
  });

  it('returns null when the session is not owned by the requesting user', async () => {
    const { db } = makeDbFakes([]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toBeNull();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('returns null when the org-scoped session has lost its organization membership', async () => {
    const { db } = makeDbFakes([]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toBeNull();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('returns an empty page for a valid session with no persisted messages', async () => {
    const { db } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });
  });

  it('preserves the durable retryable_failure outcome for bounded requests', async () => {
    const { db } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        kind: 'retryable_failure',
        phase: 'message_scan',
      })),
    } as never);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 10,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: { kind: 'retryable_failure', phase: 'message_scan' },
    });
  });

  it('preserves the durable too_large and invalid_data outcomes for bounded requests', async () => {
    const { db: dbTooLarge } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({
        kind: 'too_large',
        maximumBytes: 8 * 1024 * 1024,
        phase: 'page_parts',
      })),
    } as never);
    const rpc = makeRpc(dbTooLarge);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 10,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: {
        kind: 'too_large',
        maximumBytes: 8 * 1024 * 1024,
        phase: 'page_parts',
      },
    });

    const { db: dbInvalid } = makeDbFakes([{ kiloSessionId: sdkSessionInfoFixture.id }]);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      readKiloSdkMessages: vi.fn(async () => ({ kind: 'invalid_data' })),
    } as never);
    const invalidRpc = makeRpc(dbInvalid);

    await expect(
      invalidRpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
      })
    ).resolves.toEqual({
      kiloSessionId: sdkSessionInfoFixture.id,
      history: { kind: 'invalid_data' },
    });
  });

  it('rejects malformed Kilo session IDs, missing limits with cursors, and unknown cursors', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({ kiloUserId: 'usr_owner', kiloSessionId: 'not a session' })
    ).rejects.toThrow();
    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        before: 'not-valid',
      })
    ).rejects.toThrow();
    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 0,
        before: 'not-valid',
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects positive limits above the shared maximum before authorizing the request', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE + 1,
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects limit=0 (with or without a cursor) before authorizing the request', async () => {
    const { db } = makeDbFakes([]);
    const rpc = makeRpc(db);

    // limit=0 alone — the generic endpoint must always be bounded.
    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 0,
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();

    // limit=0 with a cursor — same rejection, no DB or DO access.
    await expect(
      rpc.getSessionMessages({
        kiloUserId: 'usr_owner',
        kiloSessionId: sdkSessionInfoFixture.id,
        limit: 0,
        before: 'eyJpZCI6Im1zZ191c2VyXzAxIiwidGltZSI6MTc2MTAwMDAwMDEwMH0',
      })
    ).rejects.toThrow();
    expect(db.select).not.toHaveBeenCalled();
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });
});
