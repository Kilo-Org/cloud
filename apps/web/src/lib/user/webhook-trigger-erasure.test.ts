import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type {
  ExternalSideEffectOutboxRow,
  WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import type * as OutboxModule from '@kilocode/db/external-side-effect-outbox';
import type * as WebhookAgentClientModule from '@/lib/webhook-agent/webhook-agent-client';
import type * as DispatcherModule from './webhook-trigger-erasure';

const mockUpdateState: {
  setCalls: Array<Record<string, unknown>>;
  whereCalls: unknown[];
  failure: Error | null;
} = { setCalls: [], whereCalls: [], failure: null };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(),
    update: jest.fn(() => ({
      set: (values: Record<string, unknown>) => {
        mockUpdateState.setCalls.push(values);
        return {
          where: (condition: unknown) => {
            mockUpdateState.whereCalls.push(condition);
            if (mockUpdateState.failure) return Promise.reject(mockUpdateState.failure);
            return Promise.resolve();
          },
        };
      },
    })),
  },
}));
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  ...jest.requireActual<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox'),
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
  getOrgWorkerTriggerExecutionUserIds: jest.fn(),
  getWorkerTrigger: jest.fn(),
  updateWorkerTrigger: jest.fn(),
}));

const mockDb = jest.requireMock<{ db: { select: jest.Mock; update: jest.Mock } }>(
  '@kilocode/web-shared/lib/drizzle'
);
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
const {
  deleteWorkerTrigger,
  getOrgWorkerTriggerExecutionUserIds,
  getWorkerTrigger,
  updateWorkerTrigger,
} = jest.requireMock<typeof WebhookAgentClientModule>('@/lib/webhook-agent/webhook-agent-client');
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
const getExecutionUserIds = jest.mocked(getOrgWorkerTriggerExecutionUserIds);
const getWorker = jest.mocked(getWorkerTrigger);
const updateWorker = jest.mocked(updateWorkerTrigger);

const markerData: WebhookTriggerErasureOutboxPayload = {
  userId: 'synthetic-user-1',
  personalTriggerIds: ['personal-trigger-1'],
  organizationTriggers: [
    { triggerId: 'organization-trigger-1', organizationId: 'synthetic-organization-1' },
  ],
};

function makeRow(index: number, rowData: unknown = markerData): ExternalSideEffectOutboxRow {
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    operation: 'purge_webhook_triggers',
    invitation_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    payload: rowData,
    status: 'sending',
    attempts: 1,
    next_attempt_at: null,
    claimed_at: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    last_error: null,
  } as ExternalSideEffectOutboxRow;
}

const capturedWheres: unknown[] = [];

function buildQuery(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const builder = {
    from: () => builder,
    where: (condition: unknown) => {
      capturedWheres.push(condition);
      return builder;
    },
    orderBy: () => builder,
    limit: () => builder,
    for: () => builder,
    then: result.then.bind(result),
  };
  return builder;
}

function mockSelectSequence(...results: unknown[][]) {
  const queue = [...results];
  capturedWheres.length = 0;
  mockDb.db.select.mockImplementation(() => buildQuery(queue.shift() ?? []));
}

describe('dispatchQueuedWebhookTriggerErasures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdateState.setCalls.length = 0;
    mockUpdateState.whereCalls.length = 0;
    mockUpdateState.failure = null;
    mockSelectSequence();
    reclaim.mockResolvedValue([]);
    rearm.mockResolvedValue([]);
    claim.mockResolvedValue([]);
    deleteMarker.mockResolvedValue(true);
    markFailed.mockResolvedValue(null);
    markRetry.mockResolvedValue({ outcome: 'retried', row: makeRow(1) });
    releaseClaim.mockResolvedValue(null);
    deleteWorker.mockResolvedValue({ success: true });
    getExecutionUserIds.mockResolvedValue({ supported: true, executionUserIds: new Map() });
    getWorker.mockResolvedValue({ found: false });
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
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', {
      id: row.id,
      claimedAt: row.claimed_at,
      expectedMarkerData: row.payload as WebhookTriggerErasureOutboxPayload,
    });
  });

  test('keeps a recreated personal trigger when its cleanup marker retries', async () => {
    claim.mockResolvedValueOnce([makeRow(1)]);
    mockSelectSequence([{ triggerId: 'personal-trigger-1' }], []);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    expect(deleteWorker).not.toHaveBeenCalled();
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', {
      id: makeRow(1).id,
      claimedAt: makeRow(1).claimed_at,
      expectedMarkerData: markerData,
    });
  });

  test('leaves a rewritten registration untouched when its row id no longer matches', async () => {
    const rowData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [
        {
          triggerId: 'organization-trigger-1',
          organizationId: 'synthetic-organization-1',
          rowId: 'old-registration',
        },
      ],
    };
    claim.mockResolvedValueOnce([makeRow(1, rowData)]);
    mockSelectSequence([
      {
        id: 'new-registration',
        triggerId: 'organization-trigger-1',
        organizationId: 'synthetic-organization-1',
      },
    ]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(updateWorker).not.toHaveBeenCalled();
  });

  test('only clears the recorded profile while the live registration still has no profile', async () => {
    const rowData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [
        {
          triggerId: 'organization-trigger-1',
          organizationId: 'synthetic-organization-1',
          rowId: 'registration-1',
          clearedProfileId: 'cleared-profile-1',
        },
      ],
    };
    claim.mockResolvedValueOnce([makeRow(1, rowData)]);
    mockSelectSequence([
      {
        id: 'registration-1',
        triggerId: 'organization-trigger-1',
        organizationId: 'synthetic-organization-1',
        profileId: null,
      },
    ]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'organization-trigger-1',
      { clearProfileId: 'cleared-profile-1' },
      { budgetMs: expect.any(Number) }
    );
  });

  test('keeps a profile attached after the erasure flush failed', async () => {
    const rowData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [
        {
          triggerId: 'organization-trigger-1',
          organizationId: 'synthetic-organization-1',
          rowId: 'registration-1',
          clearedProfileId: 'cleared-profile-1',
        },
      ],
    };
    claim.mockResolvedValueOnce([makeRow(1, rowData)]);
    mockSelectSequence([
      {
        id: 'registration-1',
        triggerId: 'organization-trigger-1',
        organizationId: 'synthetic-organization-1',
        profileId: 'new-profile-2',
      },
    ]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(updateWorker).not.toHaveBeenCalled();
  });

  test('keeps a legacy organization trigger profile when the live registration has one', async () => {
    const rowData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [
        {
          triggerId: 'organization-trigger-1',
          organizationId: 'synthetic-organization-1',
        },
      ],
    };
    claim.mockResolvedValueOnce([makeRow(1, rowData)]);
    mockSelectSequence([
      {
        id: 'registration-1',
        triggerId: 'organization-trigger-1',
        organizationId: 'synthetic-organization-1',
        profileId: 'new-profile-2',
      },
    ]);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(updateWorker).not.toHaveBeenCalled();
  });

  test('fences worker deletion on the recorded registry row even when the id was reused', async () => {
    const rowData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: ['personal-trigger-1'],
      personalTriggerRowIds: { 'personal-trigger-1': 'personal-row-1' },
      organizationTriggers: [
        {
          triggerId: 'organization-trigger-1',
          organizationId: 'synthetic-organization-1',
          rowId: 'organization-row-1',
          deleteTrigger: true,
        },
      ],
    };
    claim.mockResolvedValueOnce([makeRow(1, rowData)]);
    mockSelectSequence(
      [{ triggerId: 'personal-trigger-1' }],
      [
        {
          id: 'organization-row-2',
          triggerId: 'organization-trigger-1',
          organizationId: 'synthetic-organization-1',
          profileId: null,
        },
      ]
    );

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(deleteWorker).toHaveBeenNthCalledWith(
      1,
      'synthetic-user-1',
      undefined,
      'personal-trigger-1',
      { budgetMs: expect.any(Number), registryRowId: 'personal-row-1' }
    );
    expect(deleteWorker).toHaveBeenNthCalledWith(
      2,
      undefined,
      'synthetic-organization-1',
      'organization-trigger-1',
      { budgetMs: expect.any(Number), registryRowId: 'organization-row-1' }
    );
  });

  test('fails creator cleanup when the batch cannot read a trigger execution identity', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence([{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }]);
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map(),
      unreadableTriggerIds: new Set(['organization-trigger-1']),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
        delivered: 0,
        retried: 1,
      });
    } finally {
      warn.mockRestore();
    }

    expect(updateWorker).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: makeRow(1).id,
      claimedAt: makeRow(1).claimed_at!,
      error: 'webhook_trigger_erasure_failed',
    });
  });

  test('fails creator cleanup when the batch response omits a requested trigger', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence([{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }]);
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map(),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
        delivered: 0,
        retried: 1,
      });
    } finally {
      warn.mockRestore();
    }

    expect(updateWorker).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('clears creator execution only for organization triggers created before the cutoff', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence(
      [{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }],
      [{ id: 'org-trigger-row' }]
    );
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map<string, string | null>([
        ['organization-trigger-1', 'synthetic-user-1'],
        ['other-trigger', 'another-user'],
      ]),
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    const dialect = new PgDialect();
    const creatorDetachQuery = capturedWheres
      .map(condition => dialect.sqlToQuery(condition as SQL))
      .find(query => query.sql.includes('created_at'));
    expect(creatorDetachQuery).toBeDefined();
    expect(creatorDetachQuery!.sql).toContain('"created_at" <= $');
    expect(creatorDetachQuery!.sql).toContain('::timestamptz');
    expect(creatorDetachQuery!.sql).toContain('"organization_id" =');
    expect(creatorDetachQuery!.sql).toContain('"target_type" in');
    expect(creatorDetachQuery!.params).toEqual(
      expect.arrayContaining([
        'synthetic-organization-1',
        'cloud_agent',
        'cloud_agent_chat',
        '2026-01-01T00:00:00.000Z',
      ])
    );
    expect(getExecutionUserIds).toHaveBeenCalledWith(
      'synthetic-organization-1',
      ['organization-trigger-1'],
      { budgetMs: expect.any(Number) }
    );
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'organization-trigger-1',
      { clearExecutionUserId: 'synthetic-user-1' },
      { budgetMs: expect.any(Number) }
    );
    expect(mockDb.db.update).toHaveBeenCalledTimes(1);
    expect(mockUpdateState.setCalls[0]).toEqual({ execution_user_id: null });
    const updateDialect = new PgDialect();
    const updateQuery = updateDialect.sqlToQuery(mockUpdateState.whereCalls[0] as SQL);
    expect(updateQuery.sql).toContain('"id" =');
    expect(updateQuery.sql).toContain('"execution_user_id" =');
    expect(updateQuery.params).toEqual(
      expect.arrayContaining(['org-trigger-row', 'synthetic-user-1'])
    );
  });

  test('reconciles Postgres creator execution when the worker already cleared it', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence([{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }]);
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map<string, string | null>([['organization-trigger-1', null]]),
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(updateWorker).not.toHaveBeenCalled();
    expect(mockDb.db.update).toHaveBeenCalledTimes(1);
    expect(mockUpdateState.setCalls[0]).toEqual({ execution_user_id: null });
    const updateQuery = new PgDialect().sqlToQuery(mockUpdateState.whereCalls[0] as SQL);
    expect(updateQuery.sql).toContain('"id" =');
    expect(updateQuery.sql).toContain('"execution_user_id" =');
    expect(updateQuery.params).toEqual(
      expect.arrayContaining(['org-trigger-row', 'synthetic-user-1'])
    );
  });

  test('does not clear Postgres creator execution when the worker detach fails', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence(
      [{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }],
      [{ id: 'org-trigger-row' }]
    );
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map<string, string | null>([
        ['organization-trigger-1', 'synthetic-user-1'],
      ]),
    });
    updateWorker.mockResolvedValueOnce({
      success: false,
      error: 'worker unavailable',
      status: 503,
      isNotFound: false,
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
        delivered: 0,
        retried: 1,
      });
    } finally {
      warn.mockRestore();
    }

    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(mockDb.db.update).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('retries a failed Postgres creator reconciliation and clears it once the worker is detached', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    const row = makeRow(1, detachData);
    claim.mockResolvedValueOnce([row]);
    mockSelectSequence(
      [{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }],
      [{ id: 'org-trigger-row' }]
    );
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map<string, string | null>([
        ['organization-trigger-1', 'synthetic-user-1'],
      ]),
    });
    mockUpdateState.failure = new Error('registry unavailable');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
        delivered: 0,
        retried: 1,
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

    mockUpdateState.failure = null;
    claim.mockResolvedValueOnce([row]);
    mockSelectSequence([{ id: 'org-trigger-row', triggerId: 'organization-trigger-1' }]);
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map<string, string | null>([['organization-trigger-1', null]]),
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(mockUpdateState.setCalls.at(-1)).toEqual({ execution_user_id: null });
    expect(deleteMarker).toHaveBeenCalled();
  });

  test('detaches the erased creator from organization triggers when batch identity lookup is unsupported', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence(
      [
        { id: 'row-creator', triggerId: 'creator-trigger' },
        { id: 'row-other-user', triggerId: 'other-user-trigger' },
        { id: 'row-missing-trigger', triggerId: 'missing-trigger' },
        { id: 'row-recreated', triggerId: 'recreated-trigger' },
      ],
      [{ id: 'row-creator' }],
      []
    );
    getExecutionUserIds.mockResolvedValueOnce({ supported: false });
    getWorker.mockImplementation(async (_userId, _organizationId, triggerId) => {
      if (triggerId === 'creator-trigger' || triggerId === 'recreated-trigger') {
        return {
          found: true,
          config: {
            executionUserId: 'synthetic-user-1',
          } as WebhookAgentClientModule.TriggerConfigResponse,
        };
      }
      if (triggerId === 'other-user-trigger') {
        return {
          found: true,
          config: {
            executionUserId: 'another-user',
          } as WebhookAgentClientModule.TriggerConfigResponse,
        };
      }
      return { found: false };
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(getExecutionUserIds).toHaveBeenCalledWith(
      'synthetic-organization-1',
      ['creator-trigger', 'other-user-trigger', 'missing-trigger', 'recreated-trigger'],
      { budgetMs: expect.any(Number) }
    );
    for (const triggerId of [
      'creator-trigger',
      'other-user-trigger',
      'missing-trigger',
      'recreated-trigger',
    ]) {
      expect(getWorker).toHaveBeenCalledWith(undefined, 'synthetic-organization-1', triggerId, {
        budgetMs: expect.any(Number),
      });
    }
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'creator-trigger',
      { clearExecutionUserId: 'synthetic-user-1' },
      { budgetMs: expect.any(Number) }
    );
  });

  test('skips organization triggers that execute as another user or have no execution identity', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence(
      [
        { id: 'matching-row', triggerId: 'matching-trigger' },
        { id: 'other-row', triggerId: 'other-trigger' },
        { id: 'null-row', triggerId: 'null-trigger' },
      ],
      [{ id: 'matching-row' }, { id: 'other-row' }, { id: 'null-row' }]
    );
    getExecutionUserIds.mockResolvedValueOnce({
      supported: true,
      executionUserIds: new Map<string, string | null>([
        ['matching-trigger', 'synthetic-user-1'],
        ['other-trigger', 'another-user'],
        ['null-trigger', null],
      ]),
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(getExecutionUserIds).toHaveBeenCalledWith(
      'synthetic-organization-1',
      ['matching-trigger', 'other-trigger', 'null-trigger'],
      { budgetMs: expect.any(Number) }
    );
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'matching-trigger',
      { clearExecutionUserId: 'synthetic-user-1' },
      { budgetMs: expect.any(Number) }
    );
  });

  test('falls back to per-trigger reads when batch execution identities are unsupported', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence(
      [
        { id: 'matching-row', triggerId: 'matching-trigger' },
        { id: 'other-row', triggerId: 'other-trigger' },
        { id: 'missing-row', triggerId: 'missing-trigger' },
      ],
      [{ id: 'matching-row' }, { id: 'other-row' }, { id: 'missing-row' }]
    );
    getExecutionUserIds.mockResolvedValueOnce({ supported: false });
    getWorker.mockImplementation(async (_userId, _organizationId, triggerId) => {
      if (triggerId === 'matching-trigger') {
        return { found: true, config: { executionUserId: 'synthetic-user-1' } } as never;
      }
      if (triggerId === 'other-trigger') {
        return { found: true, config: { executionUserId: 'another-user' } } as never;
      }
      return { found: false } as never;
    });

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
      delivered: 1,
    });

    expect(getWorker).toHaveBeenCalledTimes(3);
    expect(getWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'matching-trigger',
      { budgetMs: expect.any(Number) }
    );
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(updateWorker).toHaveBeenCalledWith(
      undefined,
      'synthetic-organization-1',
      'matching-trigger',
      { clearExecutionUserId: 'synthetic-user-1' },
      { budgetMs: expect.any(Number) }
    );
  });

  test('retries creator cleanup without clearing triggers when a per-trigger read returns an error', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence([
      { id: 'row-creator', triggerId: 'creator-trigger' },
      { id: 'row-unreadable', triggerId: 'unreadable-trigger' },
    ]);
    getExecutionUserIds.mockResolvedValueOnce({ supported: false });
    getWorker.mockImplementation(async (_userId, _organizationId, triggerId) => {
      if (triggerId === 'creator-trigger') {
        return {
          found: true,
          config: {
            executionUserId: 'synthetic-user-1',
          } as WebhookAgentClientModule.TriggerConfigResponse,
        };
      }
      return { found: 'error', error: 'worker unavailable', status: 503 };
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
        delivered: 0,
        retried: 1,
      });
    } finally {
      warn.mockRestore();
    }

    expect(updateWorker).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: makeRow(1).id,
      claimedAt: makeRow(1).claimed_at!,
      error: 'webhook_trigger_erasure_failed',
    });
  });

  test('retries creator cleanup when a per-trigger fallback read fails', async () => {
    const detachData: WebhookTriggerErasureOutboxPayload = {
      userId: 'synthetic-user-1',
      personalTriggerIds: [],
      organizationTriggers: [],
      organizationCreatorDetach: {
        organizationIds: ['synthetic-organization-1'],
        createdBefore: '2026-01-01T00:00:00.000Z',
      },
    };
    claim.mockResolvedValueOnce([makeRow(1, detachData)]);
    mockSelectSequence([{ id: 'matching-row', triggerId: 'matching-trigger' }]);
    getExecutionUserIds.mockResolvedValueOnce({ supported: false });
    getWorker.mockResolvedValueOnce({ found: 'error', error: 'worker unavailable' } as never);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toMatchObject({
        delivered: 0,
        retried: 1,
      });
    } finally {
      warn.mockRestore();
    }

    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: makeRow(1).id,
      claimedAt: makeRow(1).claimed_at!,
      error: 'webhook_trigger_erasure_failed',
    });
    expect(updateWorker).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('releases the claim when a merge changes the stored marker data while it runs', async () => {
    const row = makeRow(1);
    claim.mockResolvedValueOnce([row]);
    deleteMarker.mockResolvedValueOnce(false);
    releaseClaim.mockResolvedValueOnce(row);

    await expect(dispatchQueuedWebhookTriggerErasures({ limit: 1 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 1,
      delivered: 0,
      retried: 1,
      failed: 0,
    });

    expect(releaseClaim).toHaveBeenCalledWith(expect.anything(), {
      id: row.id,
      claimedAt: row.claimed_at!,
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

  test.each([
    [
      'non-string personal trigger row id',
      {
        userId: 'synthetic-user-1',
        personalTriggerIds: ['personal-trigger-1'],
        personalTriggerRowIds: { 'personal-trigger-1': 42 },
        organizationTriggers: [],
      },
    ],
    [
      'non-string organization trigger row id',
      {
        userId: 'synthetic-user-1',
        personalTriggerIds: [],
        organizationTriggers: [
          {
            triggerId: 'organization-trigger-1',
            organizationId: 'synthetic-organization-1',
            rowId: 42,
          },
        ],
      },
    ],
    [
      'non-string cleared profile id',
      {
        userId: 'synthetic-user-1',
        personalTriggerIds: [],
        organizationTriggers: [
          {
            triggerId: 'organization-trigger-1',
            organizationId: 'synthetic-organization-1',
            clearedProfileId: 42,
          },
        ],
      },
    ],
    [
      'non-boolean delete trigger flag',
      {
        userId: 'synthetic-user-1',
        personalTriggerIds: [],
        organizationTriggers: [
          {
            triggerId: 'organization-trigger-1',
            organizationId: 'synthetic-organization-1',
            deleteTrigger: 'yes',
          },
        ],
      },
    ],
    [
      'malformed organization creator detach',
      {
        userId: 'synthetic-user-1',
        personalTriggerIds: [],
        organizationTriggers: [],
        organizationCreatorDetach: {
          organizationIds: ['synthetic-organization-1'],
          createdBefore: 42,
        },
      },
    ],
  ])('marks a marker with a %s failed without calling the worker', async (_label, payload) => {
    const row = makeRow(1, payload);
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
    expect(getExecutionUserIds).not.toHaveBeenCalled();
    expect(getWorker).not.toHaveBeenCalled();
    expect(updateWorker).not.toHaveBeenCalled();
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
    mockSelectSequence();
    deleteMarker.mockResolvedValue(true);
    deleteWorker.mockResolvedValue({ success: true });
    updateWorker.mockResolvedValue({ success: true });
  });

  test('runs the captured worker cleanup and removes the marker on success', async () => {
    const row = makeRow(1);
    getMarker.mockResolvedValueOnce(row);

    await flushWebhookTriggerErasureForUser('synthetic-user-1', { deadlineMs: Date.now() + 5_000 });

    expect(deleteWorker).toHaveBeenCalledWith('synthetic-user-1', undefined, 'personal-trigger-1', {
      budgetMs: expect.any(Number),
    });
    expect(updateWorker).toHaveBeenCalledTimes(1);
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1', {
      id: row.id,
      expectedMarkerData: row.payload as WebhookTriggerErasureOutboxPayload,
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
