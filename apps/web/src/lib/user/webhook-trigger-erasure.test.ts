import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type {
  ExternalSideEffectOutboxRow,
  WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import type * as OutboxModule from '@kilocode/db/external-side-effect-outbox';
import type * as WebhookAgentClientModule from '@/lib/webhook-agent/webhook-agent-client';
import type * as DispatcherModule from './webhook-trigger-erasure';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  claimDueWebhookTriggerErasures: jest.fn(),
  deleteWebhookTriggerErasure: jest.fn(),
  getWebhookTriggerErasure: jest.fn(),
  isWebhookTriggerRegistered: jest.fn(),
  markInviteEmailFailed: jest.fn(),
  markInviteEmailRetry: jest.fn(),
  reclaimStaleWebhookTriggerErasures: jest.fn(),
  rearmFailedWebhookTriggerErasures: jest.fn(),
  releaseWebhookTriggerErasureClaim: jest.fn(),
}));
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: jest.fn(),
  getOrgWorkerTriggerExecutionUserIds: jest.fn(),
  getWorkerTrigger: jest.fn(),
  updateWorkerTrigger: jest.fn(),
}));

const {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  getWebhookTriggerErasure,
  isWebhookTriggerRegistered,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} = jest.requireMock<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox');
const {
  deleteWorkerTrigger,
  getOrgWorkerTriggerExecutionUserIds,
  getWorkerTrigger,
  updateWorkerTrigger,
} = jest.requireMock<typeof WebhookAgentClientModule>('@/lib/webhook-agent/webhook-agent-client');
const {
  dispatchQueuedWebhookTriggerErasures,
  findOrganizationTriggersExecutingAsUser,
  flushWebhookTriggerErasureForUser,
} = jest.requireActual<typeof DispatcherModule>('./webhook-trigger-erasure');

const claim = jest.mocked(claimDueWebhookTriggerErasures);
const deleteMarker = jest.mocked(deleteWebhookTriggerErasure);
const getMarker = jest.mocked(getWebhookTriggerErasure);
const registered = jest.mocked(isWebhookTriggerRegistered);
const markFailed = jest.mocked(markInviteEmailFailed);
const markRetry = jest.mocked(markInviteEmailRetry);
const reclaim = jest.mocked(reclaimStaleWebhookTriggerErasures);
const rearm = jest.mocked(rearmFailedWebhookTriggerErasures);
const releaseClaim = jest.mocked(releaseWebhookTriggerErasureClaim);
const deleteWorker = jest.mocked(deleteWorkerTrigger);
const updateWorker = jest.mocked(updateWorkerTrigger);
const getOrgExecutionUserIds = jest.mocked(getOrgWorkerTriggerExecutionUserIds);
const getWorker = jest.mocked(getWorkerTrigger);

const payload: WebhookTriggerErasureOutboxPayload = {
  userId: 'synthetic-user-1',
  personalTriggerIds: ['personal-trigger-1'],
  organizationTriggers: [
    { triggerId: 'organization-trigger-1', organizationId: 'synthetic-organization-1' },
  ],
};

function makeRow(index: number, rowPayload: unknown = payload): ExternalSideEffectOutboxRow {
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    operation: 'purge_webhook_triggers',
    invitation_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    payload: rowPayload,
    status: 'sending',
    attempts: 1,
    next_attempt_at: null,
    claimed_at: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    last_error: null,
  } as ExternalSideEffectOutboxRow;
}

describe('dispatchQueuedWebhookTriggerErasures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    reclaim.mockResolvedValue([]);
    rearm.mockResolvedValue([]);
    claim.mockResolvedValue([]);
    deleteMarker.mockResolvedValue(undefined);
    registered.mockResolvedValue(false);
    markFailed.mockResolvedValue(null);
    markRetry.mockResolvedValue({ outcome: 'retried', row: makeRow(1) });
    releaseClaim.mockResolvedValue(null);
    deleteWorker.mockResolvedValue({ success: true });
    updateWorker.mockResolvedValue({ success: true });
  });

  test('purges personal triggers and detaches organization triggers from the worker', async () => {
    claim.mockResolvedValueOnce([makeRow(1)]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 10 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    expect(deleteWorker).toHaveBeenCalledWith('synthetic-user-1', undefined, 'personal-trigger-1', {
      budgetMs: expect.any(Number),
    });
    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'organization-trigger-1',
      { profileId: null },
      { budgetMs: expect.any(Number) }
    );
    expect(deleteMarker).toHaveBeenCalledWith(
      expect.anything(),
      'synthetic-user-1',
      '00000000-0000-4000-8000-000000000001'
    );
  });

  test('drains each marker for the same user by its own outbox id', async () => {
    const first = makeRow(1);
    const second = makeRow(2);
    claim.mockResolvedValueOnce([first, second]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 10 })).resolves.toMatchObject({
      claimed: 2,
      delivered: 2,
    });

    expect(deleteMarker).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      'synthetic-user-1',
      first.invitation_id
    );
    expect(deleteMarker).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      'synthetic-user-1',
      second.invitation_id
    );
  });

  test('marks the claim for retry when worker cleanup fails before the deadline', async () => {
    const row = makeRow(1);
    claim.mockResolvedValueOnce([row]);
    deleteWorker.mockResolvedValueOnce({ success: false, error: 'worker unavailable' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
        reclaimed: 0,
        claimed: 1,
        delivered: 0,
        retried: 1,
        failed: 0,
      });
    } finally {
      warn.mockRestore();
    }

    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: row.id,
      claimedAt: row.claimed_at!,
      error: 'webhook_trigger_erasure_failed',
    });
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('marks a malformed marker failed without calling the worker', async () => {
    const row = makeRow(1, { userId: 123 });
    claim.mockResolvedValueOnce([row]);
    markFailed.mockResolvedValueOnce(row);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 0,
      retried: 0,
      failed: 1,
    });

    expect(markFailed).toHaveBeenCalledWith(expect.anything(), {
      id: row.id,
      claimedAt: row.claimed_at!,
      error: 'webhook_trigger_erasure_malformed',
    });
    expect(deleteWorker).not.toHaveBeenCalled();
  });

  test('re-arms terminal failed markers before claiming work', async () => {
    rearm.mockResolvedValueOnce([makeRow(1)]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 1,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
    });
    expect(rearm).toHaveBeenCalledTimes(1);
  });
});

describe('flushWebhookTriggerErasureForUser', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    deleteMarker.mockResolvedValue(undefined);
    registered.mockResolvedValue(false);
    deleteWorker.mockResolvedValue({ success: true });
    updateWorker.mockResolvedValue({ success: true });
  });

  test('runs the captured worker cleanup and removes the marker on success', async () => {
    getMarker.mockResolvedValueOnce(makeRow(1));

    await flushWebhookTriggerErasureForUser('synthetic-user-1', { deadlineMs: Date.now() + 5_000 });

    expect(deleteWorker).toHaveBeenCalledWith('synthetic-user-1', undefined, 'personal-trigger-1', {
      budgetMs: expect.any(Number),
    });
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1');
  });

  test('flushes a specific recovery marker by its outbox id', async () => {
    const outboxId = '00000000-0000-4000-8000-000000000042';
    getMarker.mockResolvedValueOnce(makeRow(1));

    await flushWebhookTriggerErasureForUser('synthetic-user-1', { outboxId });

    expect(getMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', outboxId);
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', outboxId);
  });

  test('leaves the marker pending when the worker cleanup fails', async () => {
    getMarker.mockResolvedValueOnce(makeRow(1));
    deleteWorker.mockResolvedValueOnce({ success: false, error: 'worker unavailable' });

    await expect(
      flushWebhookTriggerErasureForUser('synthetic-user-1', { deadlineMs: Date.now() + 5_000 })
    ).rejects.toThrow('Failed to purge webhook trigger personal-trigger-1');

    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('skips worker state that belongs to a trigger recreated after the erasure', async () => {
    const recreatedPayload: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: ['recreated-trigger'],
      organizationTriggers: [],
    };
    getMarker.mockResolvedValueOnce(makeRow(1, recreatedPayload));
    registered.mockResolvedValueOnce(true);

    await flushWebhookTriggerErasureForUser('synthetic-user-1');

    expect(registered).toHaveBeenCalledWith(
      expect.anything(),
      { userId: 'synthetic-user-1' },
      'recreated-trigger'
    );
    expect(deleteWorker).not.toHaveBeenCalled();
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1');
  });

  test('continues past a failing trigger and still purges the remaining triggers', async () => {
    const multiPayload: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: ['personal-trigger-1', 'personal-trigger-2'],
      organizationTriggers: [],
    };
    getMarker.mockResolvedValueOnce(makeRow(1, multiPayload));
    deleteWorker
      .mockResolvedValueOnce({ success: false, error: 'worker unavailable' })
      .mockResolvedValueOnce({ success: true });

    await expect(flushWebhookTriggerErasureForUser('synthetic-user-1')).rejects.toThrow(
      'Failed to purge webhook trigger personal-trigger-1'
    );

    expect(deleteWorker).toHaveBeenCalledTimes(2);
    expect(deleteWorker).toHaveBeenLastCalledWith(
      'synthetic-user-1',
      undefined,
      'personal-trigger-2',
      expect.any(Object)
    );
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('purges organization triggers removed with their creator and skips recreated ones', async () => {
    const organizationPayload: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      deleteOrganizationTriggers: [
        { triggerId: 'organization-trigger-1', organizationId: 'synthetic-organization-1' },
        { triggerId: 'recreated-organization-trigger', organizationId: 'synthetic-organization-1' },
      ],
    };
    getMarker.mockResolvedValueOnce(makeRow(1, organizationPayload));
    registered.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await flushWebhookTriggerErasureForUser('synthetic-user-1');

    expect(deleteWorker).toHaveBeenCalledTimes(1);
    expect(deleteWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'organization-trigger-1',
      expect.any(Object)
    );
    expect(updateWorker).not.toHaveBeenCalled();
    expect(deleteMarker).toHaveBeenCalled();
  });
});

describe('findOrganizationTriggersExecutingAsUser', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getOrgExecutionUserIds.mockResolvedValue({ supported: true, executionUserIds: new Map() });
    getWorker.mockResolvedValue({ found: false });
  });

  test('returns only triggers the worker reports as executing as the user', async () => {
    getOrgExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map([
        ['trigger-a', 'user-1'],
        ['trigger-b', 'user-2'],
        ['trigger-c', null],
      ]),
    });

    await expect(
      findOrganizationTriggersExecutingAsUser(
        'org-1',
        ['trigger-a', 'trigger-a', 'trigger-b', 'trigger-c'],
        'user-1'
      )
    ).resolves.toEqual([{ triggerId: 'trigger-a', organizationId: 'org-1' }]);
    expect(getOrgExecutionUserIds).toHaveBeenCalledWith(
      'org-1',
      ['trigger-a', 'trigger-b', 'trigger-c'],
      expect.any(Object)
    );
  });

  test('fails instead of treating an unreadable identity as no match', async () => {
    getOrgExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map([['trigger-a', null]]),
      failedTriggerIds: ['trigger-a'],
    });

    await expect(
      findOrganizationTriggersExecutingAsUser('org-1', ['trigger-a'], 'user-1')
    ).rejects.toThrow('Failed to read trigger execution identity for trigger-a');
  });

  test('falls back to per-trigger reads when the worker lacks the batch endpoint', async () => {
    getOrgExecutionUserIds.mockResolvedValueOnce({ supported: false });
    getWorker
      .mockResolvedValueOnce({
        found: true,
        config: { triggerId: 'trigger-a', executionUserId: 'user-1' } as never,
      })
      .mockResolvedValueOnce({
        found: true,
        config: { triggerId: 'trigger-b', executionUserId: null } as never,
      });

    await expect(
      findOrganizationTriggersExecutingAsUser('org-1', ['trigger-a', 'trigger-b'], 'user-1')
    ).resolves.toEqual([{ triggerId: 'trigger-a', organizationId: 'org-1' }]);
    expect(getWorker).toHaveBeenCalledWith(undefined, 'org-1', 'trigger-a', expect.any(Object));
  });

  test('fails when a fallback read cannot confirm the execution identity', async () => {
    getOrgExecutionUserIds.mockResolvedValueOnce({ supported: false });
    getWorker.mockResolvedValueOnce({ found: 'error', error: 'Unavailable', status: 503 });

    await expect(
      findOrganizationTriggersExecutingAsUser('org-1', ['trigger-a'], 'user-1')
    ).rejects.toThrow('Failed to read trigger execution identity for trigger-a');
  });
});
