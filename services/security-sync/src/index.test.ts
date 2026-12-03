import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { unstable_readConfig } from 'wrangler';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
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
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: 0 } as never);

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
            'x-internal-api-key': 'worker-secret',
          },
          body: JSON.stringify({
            schemaVersion: 1,
            owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
            actor: { id: 'user-123' },
          }),
        }),
        {
          INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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
          'x-internal-api-key': 'worker-secret',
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
        INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: 0 } as never);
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
        notificationMaterializationEnabled: false,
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

  it('enables sync-time notification staging only for exact true rollout flag', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(workerDbStub());
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: 0 } as never);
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
        SECURITY_NOTIFICATION_MATERIALIZATION_ENABLED: 'true',
      } as CloudflareEnv
    );

    expect(syncOwner).toHaveBeenCalledWith(
      expect.objectContaining({ notificationMaterializationEnabled: true })
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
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
          'x-internal-api-key': 'worker-secret',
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
        INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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
    vi.mocked(syncOwner).mockResolvedValue({ synced: 1, errors: 0, staleRepos: 0 } as never);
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

  it('rejects migrated sync traffic when Worker command routing is paused', async () => {
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/manual-sync', { method: 'POST' }),
      { MANUAL_SYNC_COMMAND_ROUTING_ENABLED: 'false' } as CloudflareEnv
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: 'Manual sync Worker routing is disabled',
    });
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
          'x-internal-api-key': 'worker-secret',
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
        INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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
          'x-internal-api-key': 'worker-secret',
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
        INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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

  it('rejects migrated dismissal traffic when Worker command routing is paused', async () => {
    const response = await worker.fetch(
      new Request('https://security-sync.test/internal/dismiss-finding', { method: 'POST' }),
      { DISMISS_FINDING_COMMAND_ROUTING_ENABLED: 'false' } as CloudflareEnv
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: 'Finding dismissal Worker routing is disabled',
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
      INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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
      INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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
        'x-internal-api-key': 'worker-secret',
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
        'x-internal-api-key': 'worker-secret',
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
        INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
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

// Synthetic fixture values only. Each source holds a different value, so a route that compared
// against the wrong source, or fell back to it, answers differently.
const STORE_KEY = 'store-internal-fixture-0123456789abcdef';
const BUNDLE_KEY = 'bundle-internal-fixture-0123456789abcdef';

type BundleResult = Awaited<ReturnType<BundleBinding['getBundle']>>;

function bundleWith(secrets: Record<string, string>): BundleResult {
  return {
    status: 'ok',
    workload: 'cloudflare-security-sync',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing: [],
  };
}

/** The vars a route test sets; every other binding comes from `routeEnv`. */
type RouteVars = {
  SECRETS_SOURCE?: string;
  MANUAL_SYNC_COMMAND_ROUTING_ENABLED?: string;
  DISMISS_FINDING_COMMAND_ROUTING_ENABLED?: string;
};

/** A fresh STS binding per call: the reader keeps one bundle per binding for the isolate. */
function routeEnv(
  vars: RouteVars | Record<string, unknown>,
  bundle: BundleResult = bundleWith({ INTERNAL_API_SECRET: BUNDLE_KEY })
) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  const storeGet = vi.fn(async () => STORE_KEY);
  const env = {
    ...vars,
    INTERNAL_API_SECRET: { get: storeGet },
    STS: { getBundle } satisfies BundleBinding,
    // Synthetic: every database call in these tests goes to the mocked `getWorkerDb`.
    HYPERDRIVE: { connectionString: 'postgres://synthetic-test' },
  } as unknown as CloudflareEnv;
  return { env, getBundle, storeGet };
}

/**
 * An invalid JSON body: an accepted key answers 400 before any database or queue call, and a
 * refused key answers 401 before the body is read.
 */
function routeRequest(path: string, key?: string): Request {
  return new Request(`https://security-sync.test${path}`, {
    method: 'POST',
    headers: key === undefined ? {} : { 'x-internal-api-key': key },
    body: 'not-json',
  });
}

const wranglerConfig = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);
const productionOrigin = 'https://security-sync.kilosessions.ai';

describe('production command receiver configuration', () => {
  it('advertises only the Web command scopes and keeps dev legacy-only', async () => {
    const { vars } = unstable_readConfig({ config: wranglerConfig });
    expect(vars).toMatchObject({
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: productionOrigin,
      SECRETS_SOURCE: 'sts',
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
    expect(dev.vars).not.toHaveProperty('INTERNAL_CREDENTIAL_ACCEPT');
    expect(dev.vars).not.toHaveProperty('STS_ENVIRONMENT');
    expect(dev.vars).not.toHaveProperty('STS_RESOURCE_ORIGIN');
    expect((await worker.fetch(request, routeEnv(dev.vars).env)).status).toBe(404);
  });

  it('admits both credential families separately on both production command routes', async () => {
    const { vars } = unstable_readConfig({ config: wranglerConfig });
    const issuer = STS_ISSUERS.production;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const kid = 'security-sync-test';
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' };
    const fetchJwks = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      expect(input).toBe(`${issuer}/.well-known/jwks.json`);
      return Response.json({ keys: [jwk] });
    });
    try {
      for (const [path, scope] of [
        ['/internal/manual-sync', 'security-sync:manual-sync.enqueue'],
        ['/internal/dismiss-finding', 'security-sync:dismiss-finding.enqueue'],
      ] as const) {
        const { env, getBundle, storeGet } = routeEnv(vars);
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
        const mixed = routeRequest(path, BUNDLE_KEY);
        mixed.headers.set('authorization', `Bearer ${token}`);
        const refusal = await worker.fetch(mixed, env);
        expect(refusal.status).toBe(400);
        await expect(refusal.json()).resolves.toEqual({ error: 'invalid_request' });

        const signed = routeRequest(path);
        signed.headers.set('authorization', `Bearer ${token}`);
        const admitted = await worker.fetch(signed, env);
        expect(admitted.status).toBe(400);
        await expect(admitted.json()).resolves.toEqual({
          success: false,
          error: 'Invalid JSON body',
        });
        expect(getBundle).not.toHaveBeenCalled();

        const legacy = await worker.fetch(routeRequest(path, BUNDLE_KEY), env);
        expect(legacy.status).toBe(400);
        await expect(legacy.json()).resolves.toEqual({
          success: false,
          error: 'Invalid JSON body',
        });
        expect(getBundle).toHaveBeenCalledOnce();
        expect(storeGet).not.toHaveBeenCalled();
        expect(getWorkerDb).not.toHaveBeenCalled();
      }
    } finally {
      fetchJwks.mockRestore();
    }
  });
});

describe.each(['/internal/manual-sync', '/internal/dismiss-finding'])(
  'internal route secrets source (%s)',
  path => {
    it.each<RouteVars>([{}, { SECRETS_SOURCE: 'secrets-store' }])(
      'accepts only the Secrets Store key and reads no bundle (%j)',
      async vars => {
        const { env, getBundle, storeGet } = routeEnv(vars);

        expect((await worker.fetch(routeRequest(path, STORE_KEY), env)).status).toBe(400);
        expect((await worker.fetch(routeRequest(path, BUNDLE_KEY), env)).status).toBe(401);
        expect((await worker.fetch(routeRequest(path), env)).status).toBe(401);
        // The Secrets Store source reads the binding for every request, a keyless one included.
        expect(storeGet).toHaveBeenCalledTimes(3);
        expect(getBundle).not.toHaveBeenCalled();
        expect(getWorkerDb).not.toHaveBeenCalled();
      }
    );

    it('accepts only the bundle key under sts and never reads the Secrets Store', async () => {
      const { env, getBundle, storeGet } = routeEnv({ SECRETS_SOURCE: 'sts' });

      expect((await worker.fetch(routeRequest(path), env)).status).toBe(401);
      // A keyless request loads no bundle.
      expect(getBundle).not.toHaveBeenCalled();

      const accepted = await worker.fetch(routeRequest(path, BUNDLE_KEY), env);
      expect(accepted.status).toBe(400);
      await expect(accepted.json()).resolves.toEqual({
        success: false,
        error: 'Invalid JSON body',
      });
      const refused = await worker.fetch(routeRequest(path, STORE_KEY), env);
      expect(refused.status).toBe(401);
      await expect(refused.json()).resolves.toEqual({ success: false, error: 'Unauthorized' });
      expect(getBundle).toHaveBeenCalledOnce();
      expect(storeGet).not.toHaveBeenCalled();
      expect(getWorkerDb).not.toHaveBeenCalled();
    });

    it.each<[string, RouteVars, BundleResult, string]>([
      ['no grant', { SECRETS_SOURCE: 'sts' }, bundleWith({}), 'not_granted'],
      [
        'an STS denial',
        { SECRETS_SOURCE: 'sts' },
        { status: 'denied', reason: 'unknown_workload' },
        'denied',
      ],
      ['a malformed SECRETS_SOURCE', { SECRETS_SOURCE: 'STS' }, bundleWith({}), 'invalid_source'],
    ])(
      'answers a generic 503 on %s, logs fixed fields only, and never falls back',
      async (_case, vars, bundle, reason) => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { env, storeGet } = routeEnv(vars, bundle);

        const response = await worker.fetch(routeRequest(path, STORE_KEY), env);

        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('30');
        await expect(response.json()).resolves.toEqual({
          success: false,
          error: 'Internal key unavailable',
        });
        expect(error).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledWith('Security Sync internal key unavailable', {
          route: path,
          reason,
        });
        expect(storeGet).not.toHaveBeenCalled();
        expect(getWorkerDb).not.toHaveBeenCalled();
        error.mockRestore();
      }
    );

    it('refuses within its 5 s ingress budget when the bundle read never settles', async () => {
      vi.useFakeTimers();
      try {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { env, getBundle, storeGet } = routeEnv({ SECRETS_SOURCE: 'sts' });
        getBundle.mockReturnValue(new Promise<BundleResult>(() => undefined));

        let settled = false;
        const pending = worker
          .fetch(routeRequest(path, BUNDLE_KEY), env)
          .finally(() => (settled = true));

        // Still waiting inside the caller's budget: the route has not answered early.
        await vi.advanceTimersByTimeAsync(3_000);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(2_000);
        const response = await pending;

        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('30');
        await expect(response.json()).resolves.toEqual({
          success: false,
          error: 'Internal key unavailable',
        });
        // One fixed reason, nothing from the stalled read; the body was never parsed.
        expect(error).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledWith('Security Sync internal key unavailable', {
          route: path,
          reason: 'unavailable',
        });
        expect(getBundle).toHaveBeenCalledOnce();
        expect(storeGet).not.toHaveBeenCalled();
        expect(getWorkerDb).not.toHaveBeenCalled();
        error.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not admit the refused request when the bundle settles late, and warms the cache', async () => {
      vi.useFakeTimers();
      try {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { env, getBundle, storeGet } = routeEnv({ SECRETS_SOURCE: 'sts' });
        const late = Promise.withResolvers<BundleResult>();
        getBundle.mockReturnValue(late.promise);
        const waitUntil = vi.fn();
        const ctx = { waitUntil } as unknown as ExecutionContext;

        const refusedPromise = worker.fetch(routeRequest(path, BUNDLE_KEY), env, ctx);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await refusedPromise).status).toBe(503);
        expect(getWorkerDb).not.toHaveBeenCalled();
        // The late read is kept alive after the refusal only to fill the shared cache.
        expect(waitUntil).toHaveBeenCalledOnce();

        // The bundle lands after the refusal. It fills the client's cache, so the next request
        // answers from it without a second bundle read, and it never reaches the refused request.
        late.resolve(bundleWith({ INTERNAL_API_SECRET: BUNDLE_KEY }));
        await vi.advanceTimersByTimeAsync(25);

        const accepted = await worker.fetch(routeRequest(path, BUNDLE_KEY), env);
        expect(accepted.status).toBe(400);
        await expect(accepted.json()).resolves.toEqual({
          success: false,
          error: 'Invalid JSON body',
        });
        expect(getBundle).toHaveBeenCalledOnce();
        expect(storeGet).not.toHaveBeenCalled();
        expect(getWorkerDb).not.toHaveBeenCalled();
        error.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it('answers the same refusal when the bundle read fails late, with no unhandled rejection', async () => {
      vi.useFakeTimers();
      try {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { env, getBundle } = routeEnv({ SECRETS_SOURCE: 'sts' });
        const late = Promise.withResolvers<BundleResult>();
        getBundle.mockReturnValue(late.promise);

        const refusedPromise = worker.fetch(routeRequest(path, BUNDLE_KEY), env);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await refusedPromise).status).toBe(503);

        // A late failure is absorbed by the read that owned it: it cannot answer, or admit, the
        // request this route already refused. Vitest fails the test on an unhandled rejection.
        late.reject(new Error('synthetic transport failure'));
        await vi.advanceTimersByTimeAsync(25);
        expect(getWorkerDb).not.toHaveBeenCalled();

        const againPromise = worker.fetch(routeRequest(path, BUNDLE_KEY), env);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await againPromise).status).toBe(503);
        expect(getWorkerDb).not.toHaveBeenCalled();
        error.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the Secrets Store failure as before: a failed get() rejects the request', async () => {
      const { env, getBundle, storeGet } = routeEnv({});
      const failure = new Error('store read failed');
      storeGet.mockRejectedValueOnce(failure);

      await expect(worker.fetch(routeRequest(path, STORE_KEY), env)).rejects.toBe(failure);
      expect(getBundle).not.toHaveBeenCalled();
      expect(getWorkerDb).not.toHaveBeenCalled();
    });
  }
);

describe('internal route secrets source ordering', () => {
  it.each<[string, RouteVars]>([
    ['/internal/manual-sync', { MANUAL_SYNC_COMMAND_ROUTING_ENABLED: 'false' }],
    ['/internal/dismiss-finding', { DISMISS_FINDING_COMMAND_ROUTING_ENABLED: 'false' }],
  ])('answers 503 for %s with routing disabled before any read', async (path, disabled) => {
    const { env, getBundle, storeGet } = routeEnv({ SECRETS_SOURCE: 'sts', ...disabled });

    expect((await worker.fetch(routeRequest(path, BUNDLE_KEY), env)).status).toBe(503);
    expect(getBundle).not.toHaveBeenCalled();
    expect(storeGet).not.toHaveBeenCalled();
  });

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
