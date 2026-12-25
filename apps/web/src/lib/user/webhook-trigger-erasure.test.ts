import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type {
  ExternalSideEffectOutboxRow,
  WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import type * as OutboxModule from '@kilocode/db/external-side-effect-outbox';
import type * as WebhookAgentClientModule from '@/lib/webhook-agent/webhook-agent-client';
import type * as DispatcherModule from './webhook-trigger-erasure';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: () => ({
        where: async () => [],
      }),
    })),
  },
}));
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  claimDueWebhookTriggerErasures: jest.fn(),
  deleteWebhookTriggerErasure: jest.fn(),
  getWebhookTriggerErasure: jest.fn(),
  markInviteEmailFailed: jest.fn(),
  markInviteEmailRetry: jest.fn(),
  reclaimStaleWebhookTriggerErasures: jest.fn(),
  rearmFailedWebhookTriggerErasures: jest.fn(),
  releaseWebhookTriggerErasureClaim: jest.fn(),
}));
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: jest.fn(),
  updateWorkerTrigger: jest.fn(),
}));

const {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  getWebhookTriggerErasure,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} = jest.requireMock<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox');
const { deleteWorkerTrigger, updateWorkerTrigger } = jest.requireMock<
  typeof WebhookAgentClientModule
>('@/lib/webhook-agent/webhook-agent-client');
const { dispatchQueuedWebhookTriggerErasures, flushWebhookTriggerErasureForUser } =
  jest.requireActual<typeof DispatcherModule>('./webhook-trigger-erasure');

const claim = jest.mocked(claimDueWebhookTriggerErasures);
const deleteMarker = jest.mocked(deleteWebhookTriggerErasure);
const getMarker = jest.mocked(getWebhookTriggerErasure);
const markFailed = jest.mocked(markInviteEmailFailed);
const markRetry = jest.mocked(markInviteEmailRetry);
const reclaim = jest.mocked(reclaimStaleWebhookTriggerErasures);
const rearm = jest.mocked(rearmFailedWebhookTriggerErasures);
const releaseClaim = jest.mocked(releaseWebhookTriggerErasureClaim);
const deleteWorker = jest.mocked(deleteWorkerTrigger);
const updateWorker = jest.mocked(updateWorkerTrigger);
const { db: mockDb } = jest.requireMock<{ db: { select: jest.Mock } }>(
  '@kilocode/web-shared/lib/drizzle'
);

function mockLivePersonalTriggers(triggerIds: string[]) {
  mockDb.select.mockImplementation(() => ({
    from: () => ({
      where: async () => triggerIds.map(triggerId => ({ triggerId })),
    }),
  }));
}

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
    mockLivePersonalTriggers([]);
    reclaim.mockResolvedValue([]);
    rearm.mockResolvedValue([]);
    claim.mockResolvedValue([]);
    deleteMarker.mockResolvedValue(undefined);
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
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', {
      claimedAt: '2026-01-01T00:00:01.000Z',
      payload,
    });
  });

  test('skips the worker delete for a personal trigger recreated after recovery', async () => {
    const recreatedPayload: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: ['personal-trigger-1', 'recreated-trigger'],
      organizationTriggers: [],
    };
    claim.mockResolvedValueOnce([makeRow(1, recreatedPayload)]);
    mockLivePersonalTriggers(['recreated-trigger']);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    expect(deleteWorker).toHaveBeenCalledTimes(1);
    expect(deleteWorker).toHaveBeenCalledWith('synthetic-user-1', undefined, 'personal-trigger-1', {
      budgetMs: expect.any(Number),
    });
    expect(deleteWorker).not.toHaveBeenCalledWith(
      'synthetic-user-1',
      undefined,
      'recreated-trigger',
      expect.anything()
    );
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', {
      claimedAt: '2026-01-01T00:00:01.000Z',
      payload: recreatedPayload,
    });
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
    mockLivePersonalTriggers([]);
    deleteMarker.mockResolvedValue(undefined);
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
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', {
      claimedAt: '2026-01-01T00:00:01.000Z',
      payload,
    });
  });

  test('leaves the marker pending when the worker cleanup fails', async () => {
    getMarker.mockResolvedValueOnce(makeRow(1));
    deleteWorker.mockResolvedValueOnce({ success: false, error: 'worker unavailable' });

    await expect(
      flushWebhookTriggerErasureForUser('synthetic-user-1', { deadlineMs: Date.now() + 5_000 })
    ).rejects.toThrow('Failed to purge webhook trigger personal-trigger-1');

    expect(deleteMarker).not.toHaveBeenCalled();
  });
});
