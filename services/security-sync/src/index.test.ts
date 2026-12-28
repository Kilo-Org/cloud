import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { unstable_readConfig } from 'wrangler';
import {
  STS_ISSUERS,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_SECURITY_SYNC_MANUAL_SYNC,
} from '@kilocode/sts-contracts';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  createOrFindSecurityAgentCommandByOperationKey,
  createSecurityAgentCommand,
  markSecurityAgentCommandQueueAdmissionFailed,
  markSecurityAgentCommandRetriesExhausted,
  transitionSecurityAgentCommandWithCurrentState,
} from '@kilocode/db';
import type * as DbModule from '@kilocode/db';
import { redactedRepoRef } from './log-redaction.js';
import { getWorkerDb } from '@kilocode/db/client';
import { settleOperation } from '@kilocode/db/operation-ledger';
import worker, { collectScheduledSyncOwners, type SecuritySyncQueueMessage } from './index.js';
import { processSecurityFindingDismissal } from './dismiss.js';
import { runSecurityNotificationSweep } from './notifications/sweep.js';
import { syncOwner, releaseOwnerSyncLease } from './sync.js';
import type * as SyncModule from './sync.js';

vi.mock('@kilocode/db', async importOriginal => {
  const {
    isTerminalSecurityAgentCommandTransitionOutcome,
    requireSecurityAgentCommandTransitionOrTerminal,
  } = await importOriginal<typeof DbModule>();
  return {
    createOrFindSecurityAgentCommandByOperationKey: vi.fn(),
    createSecurityAgentCommand: vi.fn(),
    isTerminalSecurityAgentCommandTransitionOutcome,
    markSecurityAgentCommandQueueAdmissionFailed: vi.fn(),
    markSecurityAgentCommandRetriesExhausted: vi.fn(),
    requireSecurityAgentCommandTransitionOrTerminal,
    transitionSecurityAgentCommandWithCurrentState: vi.fn(),
  };
});
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('@kilocode/db/operation-ledger', () => ({ settleOperation: vi.fn() }));
vi.mock('./dismiss.js', () => ({ processSecurityFindingDismissal: vi.fn() }));
vi.mock('./notifications/sweep.js', () => ({ runSecurityNotificationSweep: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ waitUntil: vi.fn() }));
vi.mock('./sync.js', async importOriginal => {
  const actual = await importOriginal<typeof SyncModule>();
  return { ...actual, syncOwner: vi.fn(), releaseOwnerSyncLease: vi.fn() };
});

const issuer = STS_ISSUERS.production;
const productionOrigin = 'https://security-sync.kilosessions.ai';
const controlConfig = { STS_ENVIRONMENT: 'production', STS_RESOURCE_ORIGIN: productionOrigin };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const kid = 'security-sync-test';
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' };

function controlHeaders(scope: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ typ: 'at+jwt', kid, alg: 'EdDSA' }));
  const claims = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: 'security-sync',
      scope,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      env: 'production',
    })
  );
  const unsigned = `${header.toString('base64url')}.${claims.toString('base64url')}`;
  const token = `${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString('base64url')}`;
  return { authorization: `Bearer ${token}` };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(createSecurityAgentCommand).mockResolvedValue({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  } as never);
  vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValue({
    transitioned: true,
    command: {},
  } as never);
  vi.mocked(markSecurityAgentCommandRetriesExhausted).mockResolvedValue({
    transitioned: true,
    command: {},
  } as never);
  vi.mocked(runSecurityNotificationSweep).mockResolvedValue({} as never);
  vi.mocked(settleOperation).mockResolvedValue({ settled: true, row: {} } as never);
  vi.mocked(releaseOwnerSyncLease).mockResolvedValue({ released: true });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    expect(input).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json({ keys: [jwk] });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Worker database stub; every repository call it would serve is mocked. */
function workerDbStub(): never {
  return {} as never;
}

function ledgerDb(rows: { id: string }[]): never {
  return {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => rows }),
      }),
    }),
  } as never;
}

describe('collectScheduledSyncOwners', () => {
  it('skips owners whose automatic sync policy is disabled', () => {
    const owners = collectScheduledSyncOwners([
      {
        owned_by_organization_id: 'org-enabled',
        owned_by_user_id: null,
        config: { auto_sync_enabled: true },
      },
      {
        owned_by_organization_id: 'org-disabled',
        owned_by_user_id: null,
        config: { auto_sync_enabled: false },
      },
      {
        owned_by_organization_id: null,
        owned_by_user_id: 'user-default-enabled',
        config: {},
      },
    ]);

    expect(owners).toEqual([
      {
        owner: { organizationId: 'org-enabled' },
        ownerKey: 'org:org-enabled',
      },
      {
        owner: { userId: 'user-default-enabled' },
        ownerKey: 'user:user-default-enabled',
      },
    ]);
  });
});

describe('scheduled sync dispatch', () => {
  it('enqueues enabled owners and processes the scheduled queue message', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    vi.mocked(getWorkerDb)
      .mockReturnValueOnce({
        select: () => ({
          from: () => ({
            where: async () => [
              {
                owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                owned_by_user_id: null,
                config: { auto_sync_enabled: true },
              },
              {
                owned_by_organization_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                owned_by_user_id: null,
                config: { auto_sync_enabled: false },
              },
            ],
          }),
        }),
      } as never)
      .mockReturnValueOnce(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: [] } as never);

    await worker.scheduled(
      { cron: '0 */6 * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async batch => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    const queuedMessage = queuedBatches[0]?.[0]?.body;
    expect(queuedBatches).toHaveLength(1);
    expect(queuedMessage).toMatchObject({
      trigger: 'scheduled',
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
    const terminalEvent = JSON.parse(
      info.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('scheduled_job.completed')
      )?.[0] ?? '{}'
    );
    expect(terminalEvent).toMatchObject({
      schedule: '0 */6 * * *',
      scheduled_time: 1_700_000_000_000,
      event_name: 'scheduled_job.completed',
      job_name: 'security_sync.dispatch',
      outcome: 'succeeded',
      owner_count: 1,
      enqueued_message_count: 1,
    });
    info.mockRestore();

    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue(
      { messages: [{ body: queuedMessage, ack, retry }] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(syncOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'scheduled',
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        budgetMs: 120_000,
      })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('runs notification sweep on hourly notification cron without sync dispatch', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      SYNC_QUEUE: { sendBatch: vi.fn() },
      ENVIRONMENT: 'development',
    } as unknown as CloudflareEnv;
    vi.mocked(runSecurityNotificationSweep).mockResolvedValue({
      recovered: 1,
      stagedRecovered: 2,
      cancelled: 3,
      materialized: 4,
      reactivated: 5,
      processed: 6,
      sent: 7,
      retried: 8,
      failed: 9,
      deferred: 10,
      dispatchCapReached: true,
      materializationCapReached: false,
    } as never);

    await worker.scheduled(
      { cron: '15 * * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
      env
    );

    expect(runSecurityNotificationSweep).toHaveBeenCalledWith(env);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        info.mock.calls.find(
          ([message]) => typeof message === 'string' && message.includes('scheduled_job.completed')
        )?.[0] ?? '{}'
      )
    ).toMatchObject({
      job_name: 'security_sync.notification_sweep',
      outcome: 'succeeded',
      environment: 'development',
      scheduled_time: 1_700_000_000_000,
      schedule: '15 * * * *',
      staged_recovered: 2,
      dispatch_cap_reached: true,
      materialization_cap_reached: false,
    });
    info.mockRestore();
  });

  it('emits a dispatch failure event before rethrowing', async () => {
    const error = new Error('database unavailable');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getWorkerDb).mockReturnValueOnce({
      select: () => ({
        from: () => ({
          where: async () => {
            throw error;
          },
        }),
      }),
    } as never);

    await expect(
      worker.scheduled(
        { cron: '0 */6 * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
        { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
      )
    ).rejects.toThrow(error);
    expect(
      JSON.parse(
        errorLog.mock.calls.find(
          ([message]) => typeof message === 'string' && message.includes('scheduled_job.completed')
        )?.[0] ?? '{}'
      )
    ).toMatchObject({
      job_name: 'security_sync.dispatch',
      outcome: 'failed',
      exception_name: 'Error',
    });
    errorLog.mockRestore();
  });

  it('emits a notification sweep failure event before rethrowing', async () => {
    const error = new Error('notification database unavailable');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(runSecurityNotificationSweep).mockRejectedValue(error);

    await expect(
      worker.scheduled(
        { cron: '15 * * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
        { ENVIRONMENT: 'development' } as unknown as CloudflareEnv
      )
    ).rejects.toThrow(error);
    expect(
      JSON.parse(
        errorLog.mock.calls.find(
          ([message]) => typeof message === 'string' && message.includes('scheduled_job.completed')
        )?.[0] ?? '{}'
      )
    ).toMatchObject({
      job_name: 'security_sync.notification_sweep',
      outcome: 'failed',
      exception_name: 'Error',
    });
    errorLog.mockRestore();
  });

  it('does not emit a terminal event for an unknown cron expression', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    await worker.scheduled(
      { cron: '30 * * * *', scheduledTime: 1_700_000_000_000 } as ScheduledController,
      {} as CloudflareEnv
    );

    expect(info).toHaveBeenCalledWith('Ignoring unknown Security Sync cron expression', {
      cron: '30 * * * *',
    });
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining('scheduled_job.completed'));
    info.mockRestore();
  });
});

describe('manual sync dispatch', () => {
  it('compensates the accepted command when sync queue admission fails', async () => {
    await expect(
      worker.fetch(
        new Request('https://security-sync.test/internal/manual-sync', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
          },
          body: JSON.stringify({
            schemaVersion: 1,
            owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
            actor: { id: 'user-123' },
          }),
        }),
        {
          ...controlConfig,
          HYPERDRIVE: { connectionString: 'postgres://worker' },
          SYNC_QUEUE: {
            sendBatch: async () => {
              throw new Error('queue unavailable');
            },
          },
        } as unknown as CloudflareEnv
      )
    ).rejects.toThrow('queue unavailable');
    expect(markSecurityAgentCommandQueueAdmissionFailed).toHaveBeenCalledWith(
      {},
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      'Queue admission failed'
    );
  });

  it('accepts an authenticated repository command and enqueues worker processing', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: {
            id: 'user-123',
            email: 'owner@example.com',
            name: 'Owner Example',
          },
          repoFullName: 'kilo/repo',
        }),
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async batch => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ success: true, accepted: true });
    expect(queuedBatches).toHaveLength(1);
    expect(queuedBatches[0]?.[0]?.body).toMatchObject({
      trigger: 'manual',
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: {
        id: 'user-123',
        email: 'owner@example.com',
        name: 'Owner Example',
      },
      repoFullName: 'kilo/repo',
    });

    const workerDb = workerDbStub();
    vi.mocked(getWorkerDb).mockReturnValue(workerDb);
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: [] } as never);
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue(
      { messages: [{ body: queuedBatches[0]?.[0]?.body, ack, retry }] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(syncOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'manual',
        actor: { id: 'user-123', email: 'owner@example.com', name: 'Owner Example' },
        repoFullName: 'kilo/repo',
        budgetMs: undefined,
      })
    );
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
      1,
      workerDb,
      expect.objectContaining({ status: 'running' })
    );
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
      2,
      workerDb,
      expect.objectContaining({ status: 'succeeded', resultCode: 'SYNC_COMPLETED' })
    );
    expect(
      vi.mocked(transitionSecurityAgentCommandWithCurrentState).mock.invocationCallOrder[1]
    ).toBeLessThan(ack.mock.invocationCallOrder[0] ?? Infinity);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('acknowledges a scheduled sync and redacts completion logs', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 1,
      errors: 0,
      staleRepos: ['acme/widgets'],
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            body: {
              schemaVersion: 1,
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'scheduled-sync-message',
              trigger: 'scheduled',
              owner: { userId: 'user-123' },
              ownerKey: 'user:user-123',
              chunkIndex: 0,
              chunkCount: 1,
              dispatchedAt: '2026-06-11T10:00:00.000Z',
            },
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();

    const completion = info.mock.calls.find(
      ([message]) => message === 'Security sync completed for owner'
    );
    expect(completion?.[1]).toMatchObject({ staleRepos: [redactedRepoRef('acme/widgets')] });
    const emitted = JSON.stringify(info.mock.calls);
    expect(emitted).toContain(redactedRepoRef('acme/widgets'));
    expect(emitted).not.toContain('acme/widgets');
    info.mockRestore();
  });

  it('enqueues a continuation and keeps a manual command running when the owner budget is exhausted', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 1,
      errors: 0,
      staleRepos: [],
      exhaustedBudget: true,
      remainingRepoCount: 3,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'run:org:manual',
              trigger: 'manual',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              ownerKey: 'org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              chunkIndex: 0,
              chunkCount: 1,
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              actor: { id: 'user-123' },
            },
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
        SYNC_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    expect(queuedBatches[0]?.[0]?.body).toMatchObject({
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      trigger: 'manual',
      chunkIndex: 1,
      chunkCount: 2,
      messageId:
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:manual:1',
    });
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledTimes(1);
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'running' })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('accepts legacy OAuth user IDs in manual sync commands', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    const legacyUserId = 'oauth:google:1234567890';
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { userId: legacyUserId },
          actor: {
            id: legacyUserId,
            email: 'owner@example.com',
            name: 'Owner Example',
          },
        }),
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async batch => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    expect(response.status).toBe(202);
    expect(queuedBatches[0]?.[0]?.body).toMatchObject({
      trigger: 'manual',
      owner: { userId: legacyUserId },
      ownerKey: `user:${legacyUserId}`,
      actor: {
        id: legacyUserId,
      },
    });

    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: [] } as never);
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue(
      { messages: [{ body: queuedBatches[0]?.[0]?.body, ack, retry }] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(syncOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: { userId: legacyUserId },
      })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('skips duplicate manual sync work after the command is already terminal', async () => {
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: { status: 'succeeded', result_code: 'SYNC_COMPLETED' },
    } as never);
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 2,
            body: {
              schemaVersion: 1,
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'manual-sync-message',
              trigger: 'manual',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              ownerKey: 'org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              chunkIndex: 0,
              chunkCount: 1,
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              actor: { id: 'user-123' },
            },
            ack,
            retry,
          },
        ],
      } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );

    expect(syncOwner).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });
});

describe('manual sync lease dispositions', () => {
  function manualSyncBody() {
    return {
      schemaVersion: 1,
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      messageId: 'manual-sync-message',
      trigger: 'manual',
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      ownerKey: 'org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      chunkIndex: 1,
      chunkCount: 2,
      dispatchedAt: '2026-05-18T08:30:00.000Z',
      actor: { id: 'user-123', email: 'owner@example.com' },
    };
  }

  function leaseEnv(sendBatch: ReturnType<typeof vi.fn>) {
    return {
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      GIT_TOKEN_SERVICE: {},
      SYNC_QUEUE: { sendBatch },
    } as unknown as CloudflareEnv;
  }

  it('fails an unavailable GitHub integration without presenting it as disabled configuration or retrying', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 0,
      errors: 0,
      skipped: 0,
      authInvalid: 0,
      reauthRequired: false,
      staleRepos: [],
      commandResultCode: 'GITHUB_TOKEN_UNAVAILABLE',
      authInvalidRepos: [],
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
    const ack = vi.fn();
    const retry = vi.fn();
    const sendBatch = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 1, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(sendBatch)
    );

    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('fails a denied token mint with a neutral command outcome and no retry', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 0,
      errors: 1,
      skipped: 0,
      authInvalid: 0,
      reauthRequired: false,
      staleRepos: [],
      commandResultCode: 'GITHUB_TOKEN_DENIED',
      authInvalidRepos: [],
      exhaustedBudget: false,
      remainingRepoCount: 0,
    });
    const ack = vi.fn();
    const retry = vi.fn();
    const sendBatch = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 1, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(sendBatch)
    );

    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', resultCode: 'GITHUB_TOKEN_DENIED' })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('acks a stale chunk delivery without failing, settling, or enqueueing', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 0,
      errors: 0,
      staleRepos: [],
      staleChunk: true,
      exhaustedBudget: false,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();
    const sendBatch = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 1, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(sendBatch)
    );

    expect(syncOwner).toHaveBeenCalledWith(expect.objectContaining({ chunkIndex: 1 }));
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledTimes(1);
    expect(settleOperation).not.toHaveBeenCalled();
    expect(
      info.mock.calls.some(([message]) => message === 'Security sync completed for owner')
    ).toBe(false);
    info.mockRestore();
  });

  it.each([
    { disposition: { staleChunk: true }, expectedLog: 'Security sync stale chunk acknowledged' },
    {
      disposition: { claimDenied: true, holderRunId: 'other-run' },
      expectedLog: 'Security sync command terminated without continuation',
    },
  ])(
    'acks a scheduled delivery with $expectedLog and no command transition',
    async ({ disposition, expectedLog }) => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
      vi.mocked(syncOwner).mockResolvedValue({
        synced: 0,
        errors: 0,
        staleRepos: [],
        exhaustedBudget: false,
        ...disposition,
      } as never);
      const ack = vi.fn();
      const retry = vi.fn();
      const sendBatch = vi.fn();

      await worker.queue(
        {
          messages: [
            {
              attempts: 1,
              body: {
                schemaVersion: 1,
                runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                messageId: 'scheduled-sync-message',
                trigger: 'scheduled',
                owner: { userId: 'user-123' },
                ownerKey: 'user:user-123',
                chunkIndex: 0,
                chunkCount: 1,
                dispatchedAt: '2026-05-18T08:30:00.000Z',
              },
              ack,
              retry,
            },
          ],
        } as never,
        leaseEnv(sendBatch)
      );

      expect(info.mock.calls.some(([message]) => message === expectedLog)).toBe(true);
      expect(
        info.mock.calls.some(([message]) => message === 'Security sync completed for owner')
      ).toBe(false);
      expect(transitionSecurityAgentCommandWithCurrentState).not.toHaveBeenCalled();
      expect(settleOperation).not.toHaveBeenCalled();
      expect(sendBatch).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      info.mockRestore();
    }
  );

  it.each([
    {
      disposition: { claimDenied: true, holderRunId: 'other-run' },
      resultCode: 'SYNC_ALREADY_RUNNING',
      message: 'A sync is already in progress for this account. Wait for it to finish, then retry.',
    },
    {
      disposition: { checkpointRejected: true },
      resultCode: 'SYNC_SUPERSEDED',
      message: 'This sync lost its place and cannot continue. Retry.',
    },
    {
      disposition: { noProgress: true },
      resultCode: 'SYNC_NO_PROGRESS',
      message: 'Sync stopped because two consecutive passes made no progress. Retry.',
    },
  ])(
    'fails the manual command with $resultCode without enqueueing',
    async ({ disposition, resultCode, message }) => {
      vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
      vi.mocked(syncOwner).mockResolvedValue({
        synced: 0,
        errors: 0,
        staleRepos: [],
        exhaustedBudget: false,
        ...disposition,
      } as never);
      const ack = vi.fn();
      const retry = vi.fn();
      const sendBatch = vi.fn();

      await worker.queue(
        { messages: [{ attempts: 1, body: manualSyncBody(), ack, retry }] } as never,
        leaseEnv(sendBatch)
      );

      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({
          status: 'failed',
          resultCode,
          lastErrorRedacted: message,
        })
      );
      expect(sendBatch).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
    }
  );

  it('settles the ledger when a lease disposition fails a manual command', async () => {
    vi.mocked(transitionSecurityAgentCommandWithCurrentState)
      .mockResolvedValueOnce({ transitioned: true, command: {} } as never)
      .mockResolvedValueOnce({
        transitioned: true,
        command: {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          operation_key: 'retry-safe-key-123',
          status: 'failed',
          result_code: 'SYNC_ALREADY_RUNNING',
        },
      } as never);
    vi.mocked(getWorkerDb).mockReturnValue(ledgerDb([{ id: 'ledger-row-id' }]));
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 0,
      errors: 0,
      staleRepos: [],
      claimDenied: true,
      holderRunId: 'other-run',
      exhaustedBudget: false,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 1, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(vi.fn())
    );

    expect(settleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-id',
        status: 'failed',
        outcomeCode: 'SYNC_ALREADY_RUNNING',
      })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('releases the owner lease on the final delivery attempt before retrying', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockRejectedValue(new Error('sync failed'));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 4, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(vi.fn())
    );

    expect(releaseOwnerSyncLease).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      1
    );
    expect(vi.mocked(releaseOwnerSyncLease).mock.invocationCallOrder[0]).toBeLessThan(
      retry.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(retry).toHaveBeenCalledTimes(1);
    expect(
      info.mock.calls.some(
        ([message, meta]) =>
          message === 'Security sync lease released' &&
          (meta as { reason?: string } | undefined)?.reason === 'retries_exhausted'
      )
    ).toBe(true);
    info.mockRestore();
  });

  it('records exhaustion and still retries when the final-attempt lease release throws', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const workerDb = workerDbStub();
    vi.mocked(getWorkerDb).mockReturnValue(workerDb);
    vi.mocked(syncOwner).mockRejectedValue(new Error('sync failed'));
    vi.mocked(releaseOwnerSyncLease).mockRejectedValue(new Error('release unavailable'));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 4, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(vi.fn())
    );

    expect(releaseOwnerSyncLease).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      1
    );
    expect(
      errorLog.mock.calls.some(
        ([message, meta]) =>
          message === 'Security sync lease release rejected' &&
          (meta as { reason?: string; error_type?: string } | undefined)?.reason ===
            'retries_exhausted' &&
          (meta as { error_type?: string } | undefined)?.error_type === 'Error'
      )
    ).toBe(true);
    expect(markSecurityAgentCommandRetriesExhausted).toHaveBeenCalledWith(
      workerDb,
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    );
    expect(
      vi.mocked(markSecurityAgentCommandRetriesExhausted).mock.invocationCallOrder[0]
    ).toBeLessThan(retry.mock.invocationCallOrder[0] ?? Infinity);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it('does not release the lease below the final delivery attempt', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockRejectedValue(new Error('sync failed'));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 1, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(vi.fn())
    );

    expect(releaseOwnerSyncLease).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('releases the owner lease before settling an already-terminal delivery', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: { status: 'succeeded', result_code: 'SYNC_COMPLETED' },
    } as never);
    vi.mocked(getWorkerDb).mockReturnValue(ledgerDb([{ id: 'ledger-row-id' }]));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      { messages: [{ attempts: 2, body: manualSyncBody(), ack, retry }] } as never,
      leaseEnv(vi.fn())
    );

    expect(releaseOwnerSyncLease).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      1
    );
    expect(vi.mocked(releaseOwnerSyncLease).mock.invocationCallOrder[0]).toBeLessThan(
      ack.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(
      info.mock.calls.some(
        ([message, meta]) =>
          message === 'Security sync lease released' &&
          (meta as { reason?: string } | undefined)?.reason === 'command_terminal'
      )
    ).toBe(true);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    info.mockRestore();
  });
});

describe('manual dismissal dispatch', () => {
  it('accepts an authenticated dismissal command and enqueues actor-aware Worker processing', async () => {
    const queuedBatches: MessageSendRequest<unknown>[][] = [];
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/dismiss-finding', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_DISMISS_FINDING.scope),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123', email: 'owner@example.com' },
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          installationId: 'installation-123',
          reason: 'not_used',
          comment: 'No production usage',
        }),
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        DISMISS_QUEUE: {
          sendBatch: async (batch: MessageSendRequest<unknown>[]) => {
            queuedBatches.push(batch);
          },
        },
        SYNC_QUEUE: {
          sendBatch: async () => {
            throw new Error('dismiss must not use SYNC_QUEUE');
          },
        },
      } as unknown as CloudflareEnv
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ success: true, accepted: true });
    expect(queuedBatches[0]?.[0]?.body).toMatchObject({
      kind: 'dismiss',
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: { id: 'user-123', email: 'owner@example.com' },
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      installationId: 'installation-123',
      reason: 'not_used',
      comment: 'No production usage',
    });
  });

  it('accepts legacy OAuth user IDs in dismissal commands', async () => {
    const queuedBatches: MessageSendRequest<unknown>[][] = [];
    const legacyUserId = 'oauth:google:1234567890';
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/dismiss-finding', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_DISMISS_FINDING.scope),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { userId: legacyUserId },
          actor: { id: legacyUserId },
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          installationId: 'installation-123',
          reason: 'not_used',
          comment: 'No production usage',
        }),
      }),
      {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        DISMISS_QUEUE: {
          sendBatch: async batch => {
            queuedBatches.push(batch);
          },
        },
      } as CloudflareEnv
    );

    expect(response.status).toBe(202);
    expect(queuedBatches[0]?.[0]?.body).toMatchObject({
      kind: 'dismiss',
      owner: { userId: legacyUserId },
      actor: { id: legacyUserId },
    });
  });

  it('persists dismissal terminal state before acknowledging', async () => {
    vi.mocked(processSecurityFindingDismissal).mockResolvedValue({
      dismissed: true,
      findingSource: 'dependabot',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });
    const workerDb = workerDbStub();
    vi.mocked(getWorkerDb).mockReturnValue(workerDb);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              kind: 'dismiss',
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'dismiss-message-123',
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              actor: { id: 'user-123', email: 'owner@example.com' },
              findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              installationId: 'installation-123',
              reason: 'not_used',
            },
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
      2,
      workerDb,
      expect.objectContaining({ status: 'succeeded', resultCode: 'FINDING_DISMISSED' })
    );
    expect(
      vi.mocked(transitionSecurityAgentCommandWithCurrentState).mock.invocationCallOrder[1]
    ).toBeLessThan(ack.mock.invocationCallOrder[0] ?? Infinity);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('does not perform dismissal work when the running transition is rejected', async () => {
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: null,
    });
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              kind: 'dismiss',
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'dismiss-message-123',
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              actor: { id: 'user-123' },
              findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              installationId: 'installation-123',
              reason: 'not_used',
            },
            ack,
            retry,
          },
        ],
      } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );

    expect(processSecurityFindingDismissal).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('records exhausted dismissal retries before retrying final delivery to the DLQ', async () => {
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: null,
    });
    vi.mocked(markSecurityAgentCommandRetriesExhausted).mockResolvedValueOnce({
      transitioned: true,
      command: {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        operation_key: 'retry-safe-key-123',
        status: 'failed',
        result_code: 'QUEUE_RETRIES_EXHAUSTED',
      },
    } as never);
    const workerDb = ledgerDb([{ id: 'ledger-row-id' }]);
    vi.mocked(getWorkerDb).mockReturnValue(workerDb);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 4,
            body: {
              schemaVersion: 1,
              kind: 'dismiss',
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'dismiss-message-123',
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              actor: { id: 'user-123', email: 'owner@example.com' },
              findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              installationId: 'installation-123',
              reason: 'not_used',
            },
            ack,
            retry,
          },
        ],
      } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );

    expect(markSecurityAgentCommandRetriesExhausted).toHaveBeenCalledWith(
      workerDb,
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    );
    expect(
      vi.mocked(markSecurityAgentCommandRetriesExhausted).mock.invocationCallOrder[0]
    ).toBeLessThan(retry.mock.invocationCallOrder[0] ?? Infinity);
    expect(settleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-id',
        status: 'failed',
        outcomeCode: 'QUEUE_RETRIES_EXHAUSTED',
        outboxEvent: expect.objectContaining({ distinctId: 'owner@example.com' }),
      })
    );
    expect(vi.mocked(settleOperation).mock.invocationCallOrder[0]).toBeLessThan(
      retry.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(releaseOwnerSyncLease).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('retries queued dismissal messages when Worker processing throws', async () => {
    vi.mocked(getWorkerDb).mockReturnValue({} as never);
    vi.mocked(processSecurityFindingDismissal).mockRejectedValue(new Error('retry dismissal'));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              kind: 'dismiss',
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'dismiss-message-123',
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              actor: { id: 'user-123' },
              findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              installationId: 'installation-123',
              reason: 'not_used',
              comment: 'No production usage',
            },
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('persists the specific dismissal failure and acknowledges without retrying', async () => {
    vi.mocked(processSecurityFindingDismissal).mockResolvedValue({
      dismissed: false,
      findingSource: 'dependabot',
      commandStatus: 'failed',
      resultCode: 'GITHUB_DISMISSAL_PERMISSION_REQUIRED',
      lastErrorRedacted: 'GitHub App needs write access to Dependabot alerts.',
    });
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              kind: 'dismiss',
              commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'dismiss-message-123',
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              actor: { id: 'user-123' },
              findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              installationId: 'installation-123',
              reason: 'not_used',
            },
            ack,
            retry,
          },
        ],
      } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );

    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'failed',
        resultCode: 'GITHUB_DISMISSAL_PERMISSION_REQUIRED',
        lastErrorRedacted: 'GitHub App needs write access to Dependabot alerts.',
      })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(markSecurityAgentCommandRetriesExhausted).not.toHaveBeenCalled();
  });

  it('acks an invalid message on the dismiss queue without running sync', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        queue: 'security-dismiss-jobs',
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'scheduled-sync-message',
              trigger: 'scheduled',
              owner: { userId: 'user-123' },
              ownerKey: 'user:user-123',
              chunkIndex: 0,
              chunkCount: 1,
              dispatchedAt: '2026-06-11T10:00:00.000Z',
            },
            ack,
            retry,
          },
        ],
      } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );

    expect(processSecurityFindingDismissal).not.toHaveBeenCalled();
    expect(syncOwner).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });
});

describe('same-key command dedupe (P1-A-08e)', () => {
  function manualSyncEnv(queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][]) {
    return {
      ...controlConfig,
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      SYNC_QUEUE: {
        sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
          queuedBatches.push(batch);
        },
      },
    } as CloudflareEnv;
  }

  function dismissEnv(queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][]) {
    return {
      ...controlConfig,
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      DISMISS_QUEUE: {
        sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
          queuedBatches.push(batch);
        },
      },
      SYNC_QUEUE: {
        sendBatch: async () => {
          throw new Error('dismiss must not use SYNC_QUEUE');
        },
      },
    } as unknown as CloudflareEnv;
  }

  function manualSyncRequest(operationKey: string) {
    return new Request('https://security-sync.test/internal/manual-sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
      },
      body: JSON.stringify({
        schemaVersion: 1,
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
        origin: 'dashboard_refresh',
        operationKey,
      }),
    });
  }

  function dismissalRequest(operationKey: string) {
    return new Request('https://security-sync.test/internal/dismiss-finding', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...controlHeaders(STS_SECURITY_SYNC_DISMISS_FINDING.scope),
      },
      body: JSON.stringify({
        schemaVersion: 1,
        owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        actor: { id: 'user-123' },
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        installationId: 'installation-123',
        reason: 'not_used',
        operationKey,
      }),
    });
  }

  /** One stored command per operation key, as the partial unique index enforces. */
  function commandsByOperationKey() {
    const commands = new Map<string, string>();
    vi.mocked(createOrFindSecurityAgentCommandByOperationKey).mockImplementation(
      async (_db, input) => {
        const existing = commands.get(input.operationKey);
        if (existing) {
          return { command: { id: existing }, created: false } as never;
        }
        const id = `command-${commands.size + 1}`;
        commands.set(input.operationKey, id);
        return { command: { id }, created: true } as never;
      }
    );
    return commands;
  }

  it('creates the keyed manual sync command with its operation key and enqueues once', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    commandsByOperationKey();

    const response = await worker.fetch(
      manualSyncRequest('retry-safe-key-123'),
      manualSyncEnv(queuedBatches)
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      accepted: true,
      commandId: 'command-1',
    });
    expect(createOrFindSecurityAgentCommandByOperationKey).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        commandType: 'sync',
        origin: 'dashboard_refresh',
        owner: { type: 'org', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        operationKey: 'retry-safe-key-123',
      })
    );
    expect(createSecurityAgentCommand).not.toHaveBeenCalled();
    expect(queuedBatches).toHaveLength(1);
    expect(queuedBatches[0]?.[0]?.body).toMatchObject({ commandId: 'command-1' });
  });

  it('reuses the original command on a same-key manual sync retry without enqueueing a duplicate', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    commandsByOperationKey();

    const first = await worker.fetch(
      manualSyncRequest('retry-safe-key-123'),
      manualSyncEnv(queuedBatches)
    );
    const second = await worker.fetch(
      manualSyncRequest('retry-safe-key-123'),
      manualSyncEnv(queuedBatches)
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    await expect(first.json()).resolves.toMatchObject({ commandId: 'command-1' });
    await expect(second.json()).resolves.toMatchObject({ commandId: 'command-1' });
    expect(queuedBatches).toHaveLength(1);
  });

  it('reuses the original command on a same-key dismissal retry without re-running the dismissal', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    commandsByOperationKey();

    const first = await worker.fetch(
      dismissalRequest('dismiss-key-123'),
      dismissEnv(queuedBatches)
    );
    const second = await worker.fetch(
      dismissalRequest('dismiss-key-123'),
      dismissEnv(queuedBatches)
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    await expect(first.json()).resolves.toMatchObject({ commandId: 'command-1' });
    await expect(second.json()).resolves.toMatchObject({ commandId: 'command-1' });
    expect(createOrFindSecurityAgentCommandByOperationKey).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        commandType: 'dismiss_finding',
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        operationKey: 'dismiss-key-123',
      })
    );
    expect(queuedBatches).toHaveLength(1);
  });

  it('serializes concurrent same-key requests into one command and one queue batch', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    commandsByOperationKey();

    const [first, second] = await Promise.all([
      worker.fetch(manualSyncRequest('retry-safe-key-123'), manualSyncEnv(queuedBatches)),
      worker.fetch(manualSyncRequest('retry-safe-key-123'), manualSyncEnv(queuedBatches)),
    ]);

    const firstBody = (await first.json()) as { commandId?: string };
    const secondBody = (await second.json()) as { commandId?: string };
    expect(firstBody.commandId).toBe('command-1');
    expect(secondBody.commandId).toBe('command-1');
    expect(queuedBatches).toHaveLength(1);
  });

  it('compensates a fresh keyed command when queue admission fails', async () => {
    commandsByOperationKey();

    await expect(
      worker.fetch(manualSyncRequest('retry-safe-key-123'), {
        ...controlConfig,
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        SYNC_QUEUE: {
          sendBatch: async () => {
            throw new Error('queue unavailable');
          },
        },
      } as unknown as CloudflareEnv)
    ).rejects.toThrow('queue unavailable');

    expect(markSecurityAgentCommandQueueAdmissionFailed).toHaveBeenCalledWith(
      {},
      'command-1',
      'Queue admission failed'
    );
  });

  it('re-enqueues a same-key command whose first queue admission failed', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    vi.mocked(createOrFindSecurityAgentCommandByOperationKey).mockResolvedValue({
      command: {
        id: 'command-1',
        status: 'failed',
        result_code: 'QUEUE_ADMISSION_FAILED',
      },
      created: false,
    } as never);

    const response = await worker.fetch(
      manualSyncRequest('retry-safe-key-123'),
      manualSyncEnv(queuedBatches)
    );

    expect(response.status).toBe(202);
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledWith(
      {},
      {
        commandId: 'command-1',
        fromStatuses: ['failed'],
        status: 'accepted',
        resultCode: null,
        lastErrorRedacted: null,
      }
    );
    expect(queuedBatches).toHaveLength(1);
    expect(queuedBatches[0]?.[0]?.body).toMatchObject({ commandId: 'command-1' });
  });

  it('propagates a rejected operation key without creating a command or a queue message', async () => {
    const queuedBatches: MessageSendRequest<SecuritySyncQueueMessage>[][] = [];
    vi.mocked(createOrFindSecurityAgentCommandByOperationKey).mockRejectedValue(
      new Error(
        'Security Agent command operation key reuse-key was reused for another command type'
      )
    );

    await expect(
      worker.fetch(manualSyncRequest('reuse-key'), manualSyncEnv(queuedBatches))
    ).rejects.toThrow('was reused for another command type');
    expect(queuedBatches).toHaveLength(0);
  });
});

describe('security operation ledger settlement', () => {
  const terminalCommand = {
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    operation_key: 'retry-safe-key-123',
    status: 'succeeded',
    result_code: 'SYNC_COMPLETED',
  };

  async function processTerminalSync(rows: { id: string }[]) {
    vi.mocked(getWorkerDb).mockReturnValue(ledgerDb(rows));
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: terminalCommand,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: {
              schemaVersion: 1,
              commandId: terminalCommand.id,
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              messageId: 'manual-sync-message',
              trigger: 'manual',
              owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              ownerKey: 'org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              chunkIndex: 0,
              chunkCount: 1,
              dispatchedAt: '2026-05-18T08:30:00.000Z',
              actor: { id: 'user-123', email: 'owner@example.com' },
            },
            ack,
            retry,
          },
        ],
      } as never,
      { HYPERDRIVE: { connectionString: 'postgres://worker' } } as CloudflareEnv
    );
    return { ack, retry };
  }

  it('settles a terminal command without a client status poll', async () => {
    const { ack, retry } = await processTerminalSync([{ id: 'ledger-row-id' }]);

    expect(settleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-id',
        status: 'completed',
        outcomeCode: 'SYNC_COMPLETED',
        outboxEvent: expect.objectContaining({
          eventName: 'security_command_settled',
          distinctId: 'owner@example.com',
        }),
      })
    );
    expect(vi.mocked(settleOperation).mock.invocationCallOrder[0]).toBeLessThan(
      ack.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retries until the web handler records the command provider reference', async () => {
    const { ack, retry } = await processTerminalSync([]);

    expect(settleOperation).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

const LEGACY_KEY = 'legacy-internal-fixture';

/** The vars a route test sets; every other binding comes from `routeEnv`. */
function routeEnv(vars: Record<string, unknown>) {
  const getBundle = vi.fn<BundleBinding['getBundle']>();
  const storeGet = vi.fn();
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...vars,
    INTERNAL_API_SECRET: { get: storeGet },
    STS: { getBundle } satisfies BundleBinding,
    // Synthetic: every database call in these tests goes to the mocked `getWorkerDb`.
    HYPERDRIVE: { connectionString: 'postgres://synthetic-test' },
  } as unknown as CloudflareEnv;
  return { env, getBundle, storeGet };
}

/**
 * A valid service token gets to the invalid JSON body; an unauthorized request stops first.
 */
function routeRequest(path: string, key?: string): Request {
  return new Request(`https://security-sync.test${path}`, {
    method: 'POST',
    headers: key === undefined ? {} : { 'x-internal-api-key': key },
    body: 'not-json',
  });
}

const wranglerConfig = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('production command receiver configuration', () => {
  it('advertises only the Web command scopes and does not inherit the issuer in dev', async () => {
    const { vars } = unstable_readConfig({ config: wranglerConfig });
    expect(vars).toMatchObject({
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: productionOrigin,
    });
    const { env, getBundle, storeGet } = routeEnv(vars);
    const request = new Request(`${productionOrigin}/.well-known/oauth-protected-resource`);
    const metadata = await worker.fetch(request, env);
    expect(metadata.status).toBe(200);
    await expect(metadata.json()).resolves.toEqual({
      resource: productionOrigin,
      authorization_servers: [STS_ISSUERS.production],
      bearer_methods_supported: ['header'],
      scopes_supported: [
        'security-sync:manual-sync.enqueue',
        'security-sync:dismiss-finding.enqueue',
      ],
    });
    expect(getBundle).not.toHaveBeenCalled();
    expect(storeGet).not.toHaveBeenCalled();

    const dev = unstable_readConfig({ config: wranglerConfig, env: 'dev' });
    expect(dev.vars).not.toHaveProperty('STS_ENVIRONMENT');
    expect(dev.vars).not.toHaveProperty('STS_RESOURCE_ORIGIN');
    expect((await worker.fetch(request, routeEnv(dev.vars).env)).status).toBe(404);
  });

  it.each([
    ['/internal/manual-sync', STS_SECURITY_SYNC_MANUAL_SYNC.scope],
    ['/internal/dismiss-finding', STS_SECURITY_SYNC_DISMISS_FINDING.scope],
  ])('only admits scoped Web tokens on %s', async (path, scope) => {
    const { vars } = unstable_readConfig({ config: wranglerConfig });
    const { env, getBundle, storeGet } = routeEnv(vars);
    const headers = controlHeaders(scope);
    const mixed = routeRequest(path, LEGACY_KEY);
    mixed.headers.set('authorization', headers.authorization);
    const refusal = await worker.fetch(mixed, env);
    expect(refusal.status).toBe(400);
    await expect(refusal.json()).resolves.toEqual({ error: 'invalid_request' });

    const signed = routeRequest(path);
    signed.headers.set('authorization', headers.authorization);
    const accepted = await worker.fetch(signed, env);
    expect(accepted.status).toBe(400);
    await expect(accepted.json()).resolves.toEqual({
      success: false,
      error: 'Invalid JSON body',
    });

    const legacy = await worker.fetch(routeRequest(path, LEGACY_KEY), env);
    expect(legacy.status).toBe(401);
    expect(getBundle).not.toHaveBeenCalled();
    expect(storeGet).not.toHaveBeenCalled();
    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});

describe('routes that do not need an internal credential read', () => {
  it('reads no secret for health, the queue consumer or the six-hour dispatch under sts', async () => {
    const { env, getBundle, storeGet } = routeEnv({ SECRETS_SOURCE: 'sts' });
    vi.mocked(getWorkerDb).mockReturnValue({
      select: () => ({ from: () => ({ where: async () => [] }) }),
    } as never);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ack = vi.fn();

    expect((await worker.fetch(new Request('https://security-sync.test/health'), env)).status).toBe(
      200
    );
    await worker.queue(
      {
        queue: 'security-sync-jobs',
        messages: [{ body: { invalid: true }, attempts: 1, ack, retry: vi.fn() }],
      } as unknown as MessageBatch<SecuritySyncQueueMessage>,
      env
    );
    await worker.scheduled(
      { cron: '0 */6 * * *', scheduledTime: 0, noRetry: vi.fn() } as ScheduledController,
      env
    );

    expect(ack).toHaveBeenCalledOnce();
    expect(getBundle).not.toHaveBeenCalled();
    expect(storeGet).not.toHaveBeenCalled();
  });
});

describe('W3C trace context propagation', () => {
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const TRACESTATE = 'kilo=security-sync';

  function captureEnv(queueBinding: 'SYNC_QUEUE' | 'DISMISS_QUEUE', batches: unknown[][]) {
    return {
      ...controlConfig,
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      GIT_TOKEN_SERVICE: {},
      [queueBinding]: {
        sendBatch: async (batch: MessageSendRequest<SecuritySyncQueueMessage>[]) => {
          batches.push(batch.map(request => request.body));
        },
      },
    } as unknown as CloudflareEnv;
  }

  function syncQueueBody(overrides: Record<string, unknown> = {}) {
    return {
      schemaVersion: 1,
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      messageId: 'manual-sync-message',
      trigger: 'manual',
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      ownerKey: 'org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      chunkIndex: 0,
      chunkCount: 1,
      dispatchedAt: '2026-05-18T08:30:00.000Z',
      actor: { id: 'user-123' },
      ...overrides,
    };
  }

  function dismissQueueBody(overrides: Record<string, unknown> = {}) {
    return {
      schemaVersion: 1,
      kind: 'dismiss',
      commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      messageId: 'dismiss-message-123',
      dispatchedAt: '2026-05-18T08:30:00.000Z',
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: { id: 'user-123' },
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      installationId: 'installation-123',
      reason: 'not_used',
      ...overrides,
    };
  }

  it('propagates inbound trace headers into the manual sync queue message', async () => {
    const batches: unknown[][] = [];
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123' },
        }),
      }),
      captureEnv('SYNC_QUEUE', batches)
    );

    expect(response.status).toBe(202);
    expect(batches[0]?.[0]).toMatchObject({
      trigger: 'manual',
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
  });

  it('omits trace_context for untraced manual sync requests', async () => {
    const batches: unknown[][] = [];
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123' },
        }),
      }),
      captureEnv('SYNC_QUEUE', batches)
    );

    expect(response.status).toBe(202);
    expect(batches[0]?.[0]).not.toHaveProperty('trace_context');
  });

  it('drops both trace headers when an inbound traceparent is malformed', async () => {
    const batches: unknown[][] = [];
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
          traceparent: '00-not-a-valid-traceparent',
          tracestate: TRACESTATE,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123' },
        }),
      }),
      captureEnv('SYNC_QUEUE', batches)
    );

    expect(response.status).toBe(202);
    expect(batches[0]?.[0]).not.toHaveProperty('trace_context');
  });

  it('drops an oversized tracestate without discarding a valid traceparent', async () => {
    const batches: unknown[][] = [];
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_MANUAL_SYNC.scope),
          traceparent: TRACEPARENT,
          tracestate: 'k'.repeat(513),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123' },
        }),
      }),
      captureEnv('SYNC_QUEUE', batches)
    );

    expect(response.status).toBe(202);
    expect(batches[0]?.[0]).toMatchObject({ trace_context: { traceparent: TRACEPARENT } });
    expect(
      (batches[0]?.[0] as { trace_context?: Record<string, unknown> } | undefined)?.trace_context
    ).not.toHaveProperty('tracestate');
  });

  it('propagates inbound trace headers into the dismissal queue message and omits them when untraced', async () => {
    const batches: unknown[][] = [];
    const traced = await worker.fetch(
      new Request('https://security-sync.test/internal/dismiss-finding', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_DISMISS_FINDING.scope),
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123' },
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          installationId: 'installation-123',
          reason: 'not_used',
        }),
      }),
      captureEnv('DISMISS_QUEUE', batches)
    );
    expect(traced.status).toBe(202);
    expect(batches[0]?.[0]).toMatchObject({
      kind: 'dismiss',
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });

    const untraced = await worker.fetch(
      new Request('https://security-sync.test/internal/dismiss-finding', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlHeaders(STS_SECURITY_SYNC_DISMISS_FINDING.scope),
        },
        body: JSON.stringify({
          schemaVersion: 1,
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          actor: { id: 'user-123' },
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          installationId: 'installation-123',
          reason: 'not_used',
        }),
      }),
      captureEnv('DISMISS_QUEUE', batches)
    );
    expect(untraced.status).toBe(202);
    expect(batches[1]?.[0]).not.toHaveProperty('trace_context');
  });

  it('forwards the validated trace carrier to syncOwner and budget continuation messages', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const batches: unknown[][] = [];
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 1,
      errors: 0,
      staleRepos: [],
      exhaustedBudget: true,
      remainingRepoCount: 1,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: syncQueueBody({
              trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
            }),
            ack,
            retry,
          },
        ],
      } as never,
      captureEnv('SYNC_QUEUE', batches)
    );

    expect(syncOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        trace: { traceparent: TRACEPARENT, tracestate: TRACESTATE, traceId: TRACE_ID },
      })
    );
    expect(batches[0]?.[0]).toMatchObject({
      chunkIndex: 1,
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    const received = info.mock.calls.find(
      ([message]) => message === 'Security sync queue message received'
    );
    expect(received?.[1]).toMatchObject({ traceId: TRACE_ID });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('parses messages with malformed trace_context and never echoes it on continuations', async () => {
    const batches: unknown[][] = [];
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({
      synced: 1,
      errors: 0,
      staleRepos: [],
      exhaustedBudget: true,
      remainingRepoCount: 1,
    } as never);
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: syncQueueBody({
              trace_context: { traceparent: '00-malformed', tracestate: TRACESTATE },
            }),
            ack,
            retry,
          },
        ],
      } as never,
      captureEnv('SYNC_QUEUE', batches)
    );

    expect(syncOwner).toHaveBeenCalledWith(expect.objectContaining({ trace: undefined }));
    expect(batches[0]?.[0]).not.toHaveProperty('trace_context');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('processes dismissal messages with malformed trace_context and forwards only validated traces to the worker', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(processSecurityFindingDismissal).mockResolvedValue({
      dismissed: true,
      findingSource: 'dependabot',
      commandStatus: 'succeeded',
      resultCode: 'FINDING_DISMISSED',
    });
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: dismissQueueBody({ trace_context: 'not-an-object' }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(processSecurityFindingDismissal).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.not.objectContaining({ trace_context: expect.anything() }),
      })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();

    const validAck = vi.fn();
    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: dismissQueueBody({
              trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
            }),
            ack: validAck,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    expect(processSecurityFindingDismissal).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        }),
      })
    );
    expect(validAck).toHaveBeenCalledTimes(1);
  });

  it('correlates queue failure logs with the validated traceId', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockRejectedValue(new Error('sync failed'));
    const ack = vi.fn();
    const retry = vi.fn();

    await worker.queue(
      {
        messages: [
          {
            attempts: 1,
            body: syncQueueBody({
              trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
            }),
            ack,
            retry,
          },
        ],
      } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
        GIT_TOKEN_SERVICE: {},
      } as CloudflareEnv
    );

    const failureLog = error.mock.calls.find(
      ([message]) => message === 'Security sync queue processing failed'
    );
    expect(failureLog?.[1]).toMatchObject({ traceId: TRACE_ID, error_type: 'Error' });
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
