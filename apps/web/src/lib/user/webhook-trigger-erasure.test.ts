import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type {
  ExternalSideEffectOutboxRow,
  WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import type * as OutboxModule from '@kilocode/db/external-side-effect-outbox';
import type * as WebhookAgentClientModule from '@/lib/webhook-agent/webhook-agent-client';
import type * as DispatcherModule from './webhook-trigger-erasure';
import type * as RegistryModule from './webhook-trigger-registry';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  claimDueWebhookTriggerErasures: jest.fn(),
  deleteWebhookTriggerErasure: jest.fn(),
  deleteWebhookTriggerErasureById: jest.fn(),
  getWebhookTriggerErasure: jest.fn(),
  getWebhookTriggerErasureById: jest.fn(),
  markInviteEmailFailed: jest.fn(),
  markInviteEmailRetry: jest.fn(),
  reclaimStaleWebhookTriggerErasures: jest.fn(),
  rearmFailedWebhookTriggerErasures: jest.fn(),
  releaseWebhookTriggerErasureClaim: jest.fn(),
}));
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: jest.fn(),
  updateWorkerTrigger: jest.fn(),
  getOrgWorkerTriggerExecutionUserIds: jest.fn(),
  getWorkerTrigger: jest.fn(),
}));
jest.mock('@/lib/user/webhook-trigger-registry', () => ({
  deactivateOrganizationWebhookTriggers: jest.fn(),
  listRegisteredOrganizationTriggerIds: jest.fn(),
  listRegisteredPersonalTriggerIds: jest.fn(),
  organizationTriggerKey: (organizationId: string, triggerId: string) =>
    JSON.stringify([organizationId, triggerId]),
}));

const {
  claimDueWebhookTriggerErasures,
  deleteWebhookTriggerErasure,
  deleteWebhookTriggerErasureById,
  getWebhookTriggerErasure,
  getWebhookTriggerErasureById,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleWebhookTriggerErasures,
  rearmFailedWebhookTriggerErasures,
  releaseWebhookTriggerErasureClaim,
} = jest.requireMock<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox');
const {
  deleteWorkerTrigger,
  updateWorkerTrigger,
  getOrgWorkerTriggerExecutionUserIds,
  getWorkerTrigger,
} = jest.requireMock<typeof WebhookAgentClientModule>('@/lib/webhook-agent/webhook-agent-client');
const {
  deactivateOrganizationWebhookTriggers,
  listRegisteredOrganizationTriggerIds,
  listRegisteredPersonalTriggerIds,
} = jest.requireMock<typeof RegistryModule>('@/lib/user/webhook-trigger-registry');
const {
  dispatchQueuedWebhookTriggerErasures,
  flushWebhookTriggerErasureById,
  flushWebhookTriggerErasureForUser,
} = jest.requireActual<typeof DispatcherModule>('./webhook-trigger-erasure');

const claim = jest.mocked(claimDueWebhookTriggerErasures);
const deleteMarker = jest.mocked(deleteWebhookTriggerErasure);
const deleteMarkerById = jest.mocked(deleteWebhookTriggerErasureById);
const getMarker = jest.mocked(getWebhookTriggerErasure);
const getMarkerById = jest.mocked(getWebhookTriggerErasureById);
const markFailed = jest.mocked(markInviteEmailFailed);
const markRetry = jest.mocked(markInviteEmailRetry);
const reclaim = jest.mocked(reclaimStaleWebhookTriggerErasures);
const rearm = jest.mocked(rearmFailedWebhookTriggerErasures);
const releaseClaim = jest.mocked(releaseWebhookTriggerErasureClaim);
const deleteWorker = jest.mocked(deleteWorkerTrigger);
const updateWorker = jest.mocked(updateWorkerTrigger);
const getExecutionUserIds = jest.mocked(getOrgWorkerTriggerExecutionUserIds);
const getTrigger = jest.mocked(getWorkerTrigger);
const deactivateTriggers = jest.mocked(deactivateOrganizationWebhookTriggers);
const listRegisteredOrgTriggers = jest.mocked(listRegisteredOrganizationTriggerIds);
const listRegisteredPersonalTriggers = jest.mocked(listRegisteredPersonalTriggerIds);

const payload: WebhookTriggerErasureOutboxPayload = {
  userId: 'synthetic-user-1',
  personalTriggerIds: ['personal-trigger-1'],
  organizationTriggers: [
    { triggerId: 'organization-trigger-1', organizationId: 'synthetic-organization-1' },
  ],
};

const identityCleanup: WebhookTriggerErasureOutboxPayload = {
  userId: 'synthetic-user-1',
  personalTriggerIds: [],
  organizationTriggers: [
    {
      triggerId: 'organization-trigger-1',
      organizationId: 'synthetic-organization-1',
      registryId: '00000000-0000-4000-8000-000000000001',
      action: 'disableExecutionUser',
    },
  ],
};

function makeRow(index: number, rowPayload: unknown = payload): ExternalSideEffectOutboxRow {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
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
    listRegisteredPersonalTriggers.mockResolvedValue(new Set());
    listRegisteredOrgTriggers.mockResolvedValue(new Map());
    deactivateTriggers.mockResolvedValue(undefined);
    getExecutionUserIds.mockResolvedValue({ supported: true, executionUserIds: new Map() });
    getTrigger.mockResolvedValue({ found: false });
    reclaim.mockResolvedValue([]);
    rearm.mockResolvedValue([]);
    claim.mockResolvedValue([]);
    deleteMarker.mockResolvedValue(undefined);
    deleteMarkerById.mockResolvedValue(undefined);
    getMarkerById.mockResolvedValue(null);
    markFailed.mockResolvedValue(null);
    markRetry.mockResolvedValue({ outcome: 'retried', row: makeRow(1) });
    releaseClaim.mockResolvedValue(null);
    deleteWorker.mockResolvedValue({ success: true });
    updateWorker.mockResolvedValue({ success: true });
  });

  test('purges personal triggers and detaches organization triggers from the worker', async () => {
    const row = makeRow(1);
    claim.mockResolvedValueOnce([row]);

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
    expect(deleteMarkerById).toHaveBeenCalledWith(expect.anything(), row.id);
    expect(deleteMarker).not.toHaveBeenCalled();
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
    expect(deleteMarkerById).not.toHaveBeenCalled();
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

  test('skips worker removal when the user already recreated the same personal trigger', async () => {
    const row = makeRow(1, {
      userId: 'synthetic-user-1',
      personalTriggerIds: ['personal-trigger-1'],
      organizationTriggers: [],
    });
    claim.mockResolvedValueOnce([row]);
    listRegisteredPersonalTriggers.mockResolvedValueOnce(new Set(['personal-trigger-1']));

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    expect(deleteWorker).not.toHaveBeenCalled();
    expect(deleteMarkerById).toHaveBeenCalledWith(expect.anything(), row.id);
  });

  test('deactivates organization triggers that execute as the recovered user', async () => {
    const row = makeRow(1, identityCleanup);
    claim.mockResolvedValueOnce([row]);
    listRegisteredOrgTriggers.mockResolvedValueOnce(
      new Map([
        [
          JSON.stringify(['synthetic-organization-1', 'organization-trigger-1']),
          '00000000-0000-4000-8000-000000000001',
        ],
      ])
    );
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map([['organization-trigger-1', 'synthetic-user-1']]),
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    expect(getExecutionUserIds).toHaveBeenCalledWith(
      'synthetic-organization-1',
      ['organization-trigger-1'],
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'organization-trigger-1',
      { isActive: false },
      expect.objectContaining({ budgetMs: expect.any(Number) })
    );
    expect(deactivateTriggers).toHaveBeenCalledWith(['00000000-0000-4000-8000-000000000001']);
  });

  test('leaves a replaced organization trigger untouched during deferred cleanup', async () => {
    const row = makeRow(1, identityCleanup);
    claim.mockResolvedValueOnce([row]);
    listRegisteredOrgTriggers.mockResolvedValueOnce(
      new Map([
        [
          JSON.stringify(['synthetic-organization-1', 'organization-trigger-1']),
          '00000000-0000-4000-8000-000000000002',
        ],
      ])
    );

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    expect(getExecutionUserIds).not.toHaveBeenCalled();
    expect(updateWorker).not.toHaveBeenCalled();
    expect(deactivateTriggers).not.toHaveBeenCalled();
  });

  test('defers cleanup when the batch identity read fails', async () => {
    const row = makeRow(1, identityCleanup);
    claim.mockResolvedValueOnce([row]);
    listRegisteredOrgTriggers.mockResolvedValueOnce(
      new Map([
        [
          JSON.stringify(['synthetic-organization-1', 'organization-trigger-1']),
          '00000000-0000-4000-8000-000000000001',
        ],
      ])
    );
    getExecutionUserIds.mockRejectedValueOnce(
      new Error('Failed to read trigger execution identities')
    );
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

    expect(updateWorker).not.toHaveBeenCalled();
    expect(deactivateTriggers).not.toHaveBeenCalled();
    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: row.id,
      claimedAt: row.claimed_at!,
      error: 'webhook_trigger_erasure_failed',
    });
    expect(deleteMarkerById).not.toHaveBeenCalled();
  });

  test('defers cleanup when a supported batch response omits a requested trigger', async () => {
    const row = makeRow(1, identityCleanup);
    claim.mockResolvedValueOnce([row]);
    listRegisteredOrgTriggers.mockResolvedValueOnce(
      new Map([
        [
          JSON.stringify(['synthetic-organization-1', 'organization-trigger-1']),
          '00000000-0000-4000-8000-000000000001',
        ],
      ])
    );
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map(),
    });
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

    expect(updateWorker).not.toHaveBeenCalled();
    expect(deactivateTriggers).not.toHaveBeenCalled();
    expect(deleteMarkerById).not.toHaveBeenCalled();
  });
});

describe('flushWebhookTriggerErasureForUser', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listRegisteredPersonalTriggers.mockResolvedValue(new Set());
    listRegisteredOrgTriggers.mockResolvedValue(new Map());
    deactivateTriggers.mockResolvedValue(undefined);
    getExecutionUserIds.mockResolvedValue({ supported: true, executionUserIds: new Map() });
    getTrigger.mockResolvedValue({ found: false });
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
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1');
  });

  test('leaves the marker pending when the worker cleanup fails', async () => {
    getMarker.mockResolvedValueOnce(makeRow(1));
    deleteWorker.mockResolvedValueOnce({ success: false, error: 'worker unavailable' });

    await expect(
      flushWebhookTriggerErasureForUser('synthetic-user-1', { deadlineMs: Date.now() + 5_000 })
    ).rejects.toThrow('Failed to purge webhook trigger personal-trigger-1');

    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('leaves the marker pending when the batch identity read fails', async () => {
    getMarker.mockResolvedValueOnce(makeRow(1, identityCleanup));
    listRegisteredOrgTriggers.mockResolvedValueOnce(
      new Map([
        [
          JSON.stringify(['synthetic-organization-1', 'organization-trigger-1']),
          '00000000-0000-4000-8000-000000000001',
        ],
      ])
    );
    getExecutionUserIds.mockRejectedValueOnce(
      new Error('Failed to read trigger execution identities')
    );

    await expect(
      flushWebhookTriggerErasureForUser('synthetic-user-1', { deadlineMs: Date.now() + 5_000 })
    ).rejects.toThrow('Failed to read trigger execution identities');

    expect(updateWorker).not.toHaveBeenCalled();
    expect(deactivateTriggers).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
  });
});

describe('flushWebhookTriggerErasureById', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listRegisteredPersonalTriggers.mockResolvedValue(new Set());
    listRegisteredOrgTriggers.mockResolvedValue(new Map());
    deactivateTriggers.mockResolvedValue(undefined);
    getExecutionUserIds.mockResolvedValue({ supported: true, executionUserIds: new Map() });
    getTrigger.mockResolvedValue({ found: false });
    deleteMarkerById.mockResolvedValue(undefined);
    deleteWorker.mockResolvedValue({ success: true });
    updateWorker.mockResolvedValue({ success: true });
  });

  test('purges the row by outbox id and deletes that exact marker', async () => {
    const row = makeRow(7);
    getMarkerById.mockResolvedValueOnce(row);

    await flushWebhookTriggerErasureById(row.id, { deadlineMs: Date.now() + 5_000 });

    expect(getMarkerById).toHaveBeenCalledWith(expect.anything(), row.id);
    expect(deleteWorker).toHaveBeenCalledWith('synthetic-user-1', undefined, 'personal-trigger-1', {
      budgetMs: expect.any(Number),
    });
    expect(deleteMarkerById).toHaveBeenCalledWith(expect.anything(), row.id);
    expect(deleteMarker).not.toHaveBeenCalled();
  });
});
