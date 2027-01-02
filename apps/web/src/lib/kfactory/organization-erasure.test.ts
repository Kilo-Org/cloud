import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import type { ExternalSideEffectOutboxRow } from '@kilocode/db/schema';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  ...jest.requireActual('@kilocode/db/external-side-effect-outbox'),
  claimDueKFactoryOrganizationErasures: jest.fn(),
  deleteKFactoryOrganizationErasure: jest.fn(),
  markInviteEmailFailed: jest.fn(),
  markInviteEmailRetry: jest.fn(),
  rearmFailedKFactoryOrganizationErasures: jest.fn(),
  reclaimStaleKFactoryOrganizationErasures: jest.fn(),
  releaseKFactoryOrganizationErasureClaim: jest.fn(),
  saveKFactoryOrganizationErasureCursor: jest.fn(),
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  withKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/workspace', () => ({
  canonicalKFactoryOrganizationId: (value: unknown) =>
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
      ? value
      : null,
  kfactoryOrganizationOwnerId: (organizationId: string) => `org:${organizationId}`,
}));
jest.mock('@/lib/kfactory/erasure', () => {
  const actual = jest.requireActual('@/lib/kfactory/erasure');
  return {
    ...actual,
    listKFactoryOwnerBlobBatch: jest.fn(),
    countKFactoryOwnerBlobRows: jest.fn(),
    eraseKFactoryOwnerData: jest.fn(),
  };
});

import {
  claimDueKFactoryOrganizationErasures,
  deleteKFactoryOrganizationErasure,
  markInviteEmailFailed,
  markInviteEmailRetry,
  kfactoryOrganizationErasureOutboxId,
  rearmFailedKFactoryOrganizationErasures,
  reclaimStaleKFactoryOrganizationErasures,
  releaseKFactoryOrganizationErasureClaim,
  saveKFactoryOrganizationErasureCursor,
} from '@kilocode/db/external-side-effect-outbox';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import {
  countKFactoryOwnerBlobRows,
  eraseKFactoryOwnerData,
  listKFactoryOwnerBlobBatch,
} from '@/lib/kfactory/erasure';
import { withKFactoryDatabase } from '@/lib/kfactory/runtime';
import {
  dispatchQueuedKFactoryOrganizationErasures,
  eraseKFactoryOrganizationWorkspace,
  isKFactoryOrganizationErasurePayload,
} from './organization-erasure';

const mockClaim = jest.mocked(claimDueKFactoryOrganizationErasures);
const mockDelete = jest.mocked(deleteKFactoryOrganizationErasure);
const mockMarkFailed = jest.mocked(markInviteEmailFailed);
const mockMarkRetry = jest.mocked(markInviteEmailRetry);
const mockRearm = jest.mocked(rearmFailedKFactoryOrganizationErasures);
const mockReclaim = jest.mocked(reclaimStaleKFactoryOrganizationErasures);
const mockRelease = jest.mocked(releaseKFactoryOrganizationErasureClaim);
const mockSaveCursor = jest.mocked(saveKFactoryOrganizationErasureCursor);
const mockWithKFactoryDatabase = jest.mocked(withKFactoryDatabase);
const mockKfactoryBlobStore = jest.mocked(kfactoryBlobStore);
const mockListBlobs = jest.mocked(listKFactoryOwnerBlobBatch);
const mockCountBlobs = jest.mocked(countKFactoryOwnerBlobRows);
const mockEraseOwner = jest.mocked(eraseKFactoryOwnerData);

const organizationId = '11111111-1111-4111-8111-111111111111';

function outboxRow(payload: unknown, overrides: Partial<ExternalSideEffectOutboxRow> = {}) {
  return {
    id: 'outbox-1',
    operation: 'purge_kfactory_organization',
    invitation_id:
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as { organizationId?: unknown }).organizationId === 'string'
        ? kfactoryOrganizationErasureOutboxId(
            (payload as { organizationId: string }).organizationId
          )
        : 'kfactory-org',
    payload,
    status: 'sending',
    attempts: 0,
    claimed_at: '2026-12-27T17:00:00.000Z',
    next_attempt_at: null,
    last_error: null,
    created_at: '2026-12-27T17:00:00.000Z',
    ...overrides,
  } as ExternalSideEffectOutboxRow;
}

describe('KFactory organization erasure outbox drainer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReclaim.mockResolvedValue([]);
    mockRearm.mockResolvedValue([]);
    mockClaim.mockResolvedValue([]);
    mockWithKFactoryDatabase.mockImplementation(
      async (operation: (db: never) => Promise<unknown>) => operation({} as never)
    );
    mockKfactoryBlobStore.mockResolvedValue({
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async () => undefined),
    });
    mockListBlobs.mockResolvedValue({ rows: [] });
    mockCountBlobs.mockResolvedValue(0);
    mockEraseOwner.mockResolvedValue(0);
    mockSaveCursor.mockResolvedValue(outboxRow({ organizationId }));
    mockRelease.mockResolvedValue(outboxRow({ organizationId }));
  });

  it('validates organization erasure payloads strictly', () => {
    expect(isKFactoryOrganizationErasurePayload({ organizationId })).toBe(true);
    expect(
      isKFactoryOrganizationErasurePayload({
        organizationId,
        cursor: 'content|2026-01-01T00:00:00.000001Z|row-1',
      })
    ).toBe(true);
    expect(isKFactoryOrganizationErasurePayload({ organizationId, cursor: 42 })).toBe(false);
    expect(isKFactoryOrganizationErasurePayload({ organizationId: 'not-a-uuid' })).toBe(false);
    expect(
      isKFactoryOrganizationErasurePayload({
        organizationId: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      })
    ).toBe(false);
    expect(isKFactoryOrganizationErasurePayload({})).toBe(false);
    expect(isKFactoryOrganizationErasurePayload(null)).toBe(false);
  });

  it('deletes only the organization workspace rows and blobs and removes the outbox row', async () => {
    const blobs = [
      {
        kind: 'content' as const,
        id: 'row-1',
        objectKey: 'content/a',
        createdAt: '2026-01-01',
      },
    ];
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async () => undefined),
    };
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs
      .mockResolvedValueOnce({
        rows: blobs,
        lastCursor: { kind: 'content' as const, id: 'row-1', createdAt: '2026-01-01' },
      })
      .mockResolvedValue({ rows: [] });
    mockKfactoryBlobStore.mockResolvedValue(store);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(mockListBlobs).toHaveBeenCalledWith(
      expect.anything(),
      `org:${organizationId}`,
      undefined,
      100
    );
    expect(store.delete).toHaveBeenCalledWith('content/a');
    expect(mockEraseOwner).toHaveBeenCalledWith(expect.anything(), `org:${organizationId}`);
    expect(mockDelete).toHaveBeenCalledWith(expect.anything(), organizationId);
  });

  it('ignores missing blobs and completes erasure idempotently', async () => {
    const blobs = [
      {
        kind: 'content' as const,
        id: 'row-1',
        objectKey: 'content/missing',
        createdAt: '2026-01-01',
      },
      {
        kind: 'content' as const,
        id: 'row-2',
        objectKey: 'content/present',
        createdAt: '2026-01-02',
      },
    ];
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async (key: string) => {
        if (key === 'content/missing') {
          const error = Object.assign(new Error('not found'), { name: 'NoSuchKey' });
          throw error;
        }
      }),
    };
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs
      .mockResolvedValueOnce({
        rows: blobs,
        lastCursor: { kind: 'content' as const, id: 'row-2', createdAt: '2026-01-02' },
      })
      .mockResolvedValue({ rows: [] });
    mockKfactoryBlobStore.mockResolvedValue(store);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(store.delete).toHaveBeenCalledWith('content/missing');
    expect(store.delete).toHaveBeenCalledWith('content/present');
    expect(mockEraseOwner).toHaveBeenCalledWith(expect.anything(), `org:${organizationId}`);
    expect(mockDelete).toHaveBeenCalledWith(expect.anything(), organizationId);
  });

  it('retries and skips owner erasure when a blob delete fails with a non-missing error', async () => {
    const blobs = [
      {
        kind: 'content' as const,
        id: 'row-1',
        objectKey: 'content/present',
        createdAt: '2026-01-01',
      },
    ];
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async () => {
        throw new Error('storage unavailable');
      }),
    };
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs.mockResolvedValue({
      rows: blobs,
      lastCursor: { kind: 'content' as const, id: 'row-1', createdAt: '2026-01-01' },
    });
    mockKfactoryBlobStore.mockResolvedValue(store);
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 1 });
    expect(mockEraseOwner).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockMarkRetry).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      error: 'kfactory_organization_erasure_failed',
    });
    warn.mockRestore();
  });

  it('fails closed when a payload does not match its deterministic outbox row id', async () => {
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    mockClaim
      .mockResolvedValueOnce([
        outboxRow(
          { organizationId: otherOrganizationId },
          { invitation_id: kfactoryOrganizationErasureOutboxId(organizationId) }
        ),
      ])
      .mockResolvedValue([]);
    mockMarkFailed.mockResolvedValue(
      outboxRow({ organizationId: otherOrganizationId }, { id: 'outbox-1' })
    );

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, failed: 1 });
    expect(mockMarkFailed).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      error: 'kfactory_organization_erasure_malformed',
    });
    expect(mockWithKFactoryDatabase).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('fails closed for malformed payloads without touching KFactory storage', async () => {
    mockClaim
      .mockResolvedValueOnce([outboxRow({ organizationId: 'not-a-uuid' })])
      .mockResolvedValue([]);
    mockMarkFailed.mockResolvedValue(outboxRow({ organizationId }));

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, failed: 1 });
    expect(mockMarkFailed).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      error: 'kfactory_organization_erasure_malformed',
    });
    expect(mockWithKFactoryDatabase).not.toHaveBeenCalled();
  });

  it('keeps the outbox row retrying when workspace cleanup fails transiently', async () => {
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs.mockRejectedValueOnce(new Error('factory unavailable'));
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 1 });
    expect(mockMarkRetry).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      error: 'kfactory_organization_erasure_failed',
    });
    expect(mockDelete).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('KFactory organization erasure deferred', {
      errorName: 'Error',
    });
    warn.mockRestore();
  });

  it('logs sanitized SQLSTATE diagnostics without leaking raw error messages on database failures', async () => {
    const canary = 'SYNTHETIC_CANARY_ORG_ERASURE_SECRET';
    const cause = Object.assign(new pg.DatabaseError(`permission denied ${canary}`, 0, 'error'), {
      code: '42501',
    });
    const wrapped = new DrizzleQueryError(`SELECT '${canary}'`, [canary], cause);
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs.mockRejectedValueOnce(wrapped);
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await dispatchQueuedKFactoryOrganizationErasures();

    expect(warn).toHaveBeenCalledWith('KFactory organization erasure deferred', {
      errorName: 'DrizzleQueryError',
      code: '42501',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(canary);
    warn.mockRestore();
  });

  it('releases each remaining claimed row when the deadline expires mid-batch', async () => {
    const nowValues = [0, 0, 0, 0, 1000];
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowValues.shift() ?? 1000);
    const second = outboxRow(
      { organizationId: '22222222-2222-4222-8222-222222222222' },
      { id: 'outbox-2' }
    );
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId }), second]).mockResolvedValue([]);
    mockRelease.mockResolvedValue(second);

    const summary = await dispatchQueuedKFactoryOrganizationErasures({ deadlineMs: 100 });

    expect(summary).toMatchObject({ claimed: 2, delivered: 1, retried: 1, failed: 0 });
    expect(mockDelete).toHaveBeenCalledWith(expect.anything(), organizationId);
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-2',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: undefined,
    });
    nowSpy.mockRestore();
  });

  it('releases a claim when the erasure deadline is reached instead of consuming an attempt', async () => {
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs.mockResolvedValue({
      rows: [{ kind: 'content', id: 'row-1', objectKey: 'content/a', createdAt: '2026-01-01' }],
      lastCursor: { kind: 'content' as const, id: 'row-1', createdAt: '2026-01-01' },
    });
    mockRelease.mockResolvedValue(null);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(eraseKFactoryOrganizationWorkspace(organizationId, 0)).rejects.toThrow();
    expect(mockEraseOwner).not.toHaveBeenCalled();

    const summary = await dispatchQueuedKFactoryOrganizationErasures({ deadlineMs: 1 });

    expect(summary.claimed).toBe(0);
    warn.mockRestore();
  });

  it('rejects when owner rows remain after erasing the organization workspace', async () => {
    mockCountBlobs.mockResolvedValueOnce(1);

    await expect(eraseKFactoryOrganizationWorkspace(organizationId)).rejects.toThrow(
      'KFactory organization workspace rows remain after erasure'
    );

    expect(mockEraseOwner).toHaveBeenCalledWith(expect.anything(), `org:${organizationId}`);
    expect(mockCountBlobs).toHaveBeenCalledWith(expect.anything(), `org:${organizationId}`);
    expect(mockEraseOwner.mock.invocationCallOrder[0]).toBeLessThan(
      mockCountBlobs.mock.invocationCallOrder[0]!
    );
  });

  it('keeps the outbox row retrying when owner rows remain after draining', async () => {
    mockClaim.mockReset();
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockCountBlobs.mockResolvedValue(2);
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const summary = await dispatchQueuedKFactoryOrganizationErasures();

      expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 1, failed: 0 });
      expect(mockEraseOwner).toHaveBeenCalledWith(expect.anything(), `org:${organizationId}`);
      expect(mockCountBlobs).toHaveBeenCalledWith(expect.anything(), `org:${organizationId}`);
      expect(mockDelete).not.toHaveBeenCalled();
      expect(mockMarkRetry).toHaveBeenCalledWith(expect.anything(), {
        id: 'outbox-1',
        claimedAt: '2026-12-27T17:00:00.000Z',
        error: 'kfactory_organization_erasure_failed',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('persists cursor checkpoint after a completed batch', async () => {
    const cursor = 'content|2026-01-01T00:00:00.000001Z|row-1';
    const row = {
      kind: 'content' as const,
      id: 'row-1',
      objectKey: 'content/a',
      createdAt: '2026-01-01T00:00:00.000001Z',
    };
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async () => undefined),
    };
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs
      .mockResolvedValueOnce({
        rows: [row],
        lastCursor: { kind: 'content', createdAt: row.createdAt, id: row.id },
      })
      .mockResolvedValue({ rows: [] });
    mockKfactoryBlobStore.mockResolvedValue(store);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(mockSaveCursor).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor,
    });
    expect(mockDelete).toHaveBeenCalledWith(expect.anything(), organizationId);
  });

  it('stops draining without deleting the outbox row when a checkpoint loses the claim', async () => {
    const row = {
      kind: 'content' as const,
      id: 'row-1',
      objectKey: 'content/a',
      createdAt: '2026-01-01T00:00:00.000001Z',
    };
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async () => undefined),
    };
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs.mockResolvedValue({
      rows: [row],
      lastCursor: { kind: 'content', createdAt: row.createdAt, id: row.id },
    });
    mockSaveCursor.mockResolvedValue(null);
    mockKfactoryBlobStore.mockResolvedValue(store);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 0, failed: 0 });
    expect(mockListBlobs).toHaveBeenCalledTimes(1);
    expect(store.delete).toHaveBeenCalledTimes(1);
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockMarkRetry).not.toHaveBeenCalled();
    expect(mockRelease).not.toHaveBeenCalled();
    expect(mockEraseOwner).not.toHaveBeenCalled();
  });

  it('persists mid-batch cursor progress on a deadline stop and resumes from it next pass', async () => {
    const firstCreatedAt = '2026-01-01T00:00:00.000001Z';
    const secondCreatedAt = '2026-01-02T00:00:00.000001Z';
    const first = {
      kind: 'content' as const,
      id: 'row-1',
      objectKey: 'content/a',
      createdAt: firstCreatedAt,
    };
    const second = {
      kind: 'content' as const,
      id: 'row-2',
      objectKey: 'content/b',
      createdAt: secondCreatedAt,
    };
    const firstCursor = `content|${firstCreatedAt}|row-1`;
    const secondCursor = `content|${secondCreatedAt}|row-2`;
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async () => undefined),
    };
    mockKfactoryBlobStore.mockResolvedValue(store);
    mockSaveCursor.mockResolvedValue(outboxRow({ organizationId }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nowValues = [0, 0, 0, 0, 100, 100];
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowValues.shift() ?? 1000);

    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs
      .mockResolvedValueOnce({
        rows: [first, second],
        lastCursor: { kind: 'content', createdAt: secondCreatedAt, id: second.id },
      })
      .mockResolvedValue({ rows: [] });

    await dispatchQueuedKFactoryOrganizationErasures({ deadlineMs: 100 });

    expect(store.delete).toHaveBeenCalledTimes(1);
    expect(store.delete).toHaveBeenCalledWith('content/a');
    expect(mockRelease).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: firstCursor,
    });

    mockClaim.mockReset();
    mockClaim
      .mockResolvedValueOnce([outboxRow({ organizationId, cursor: firstCursor })])
      .mockResolvedValue([]);
    mockListBlobs.mockReset();
    mockListBlobs.mockImplementation(async (_db, _owner, cursor) => {
      if (cursor?.id === 'row-1') {
        return {
          rows: [second],
          lastCursor: { kind: 'content', createdAt: secondCreatedAt, id: second.id },
        };
      }
      return { rows: [] };
    });
    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(mockListBlobs).toHaveBeenCalledWith(
      expect.anything(),
      `org:${organizationId}`,
      { kind: 'content', createdAt: firstCreatedAt, id: 'row-1' },
      100
    );
    expect(store.delete).toHaveBeenLastCalledWith('content/b');
    expect(store.delete).toHaveBeenCalledTimes(2);
    expect(mockSaveCursor).toHaveBeenLastCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: secondCursor,
    });
    expect(mockDelete).toHaveBeenCalledWith(expect.anything(), organizationId);
    warn.mockRestore();
    nowSpy.mockRestore();
  });

  it('persists uncheckpointed cursor progress before retrying a non-missing blob failure', async () => {
    const firstCreatedAt = '2026-01-01T00:00:00.000001Z';
    const first = {
      kind: 'content' as const,
      id: 'row-1',
      objectKey: 'content/a',
      createdAt: firstCreatedAt,
    };
    const second = {
      kind: 'content' as const,
      id: 'row-2',
      objectKey: 'content/b',
      createdAt: '2026-01-02T00:00:00.000001Z',
    };
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async (key: string) => {
        if (key === 'content/b') throw new Error('storage unavailable');
      }),
    };
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId })]).mockResolvedValue([]);
    mockListBlobs.mockResolvedValue({
      rows: [first, second],
      lastCursor: { kind: 'content', createdAt: second.createdAt, id: second.id },
    });
    mockKfactoryBlobStore.mockResolvedValue(store);
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 1 });
    expect(mockSaveCursor).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: `content|${firstCreatedAt}|row-1`,
    });
    expect(mockSaveCursor.mock.invocationCallOrder[0]).toBeLessThan(
      mockMarkRetry.mock.invocationCallOrder[0]!
    );
    expect(mockEraseOwner).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('restarts from the beginning and clears an undecodable cursor', async () => {
    mockClaim
      .mockResolvedValueOnce([outboxRow({ organizationId, cursor: 'not-a-valid-cursor' })])
      .mockResolvedValue([]);
    mockListBlobs.mockRejectedValueOnce(new Error('factory unavailable'));
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 1 });
    expect(mockListBlobs).toHaveBeenCalledWith(
      expect.anything(),
      `org:${organizationId}`,
      undefined,
      100
    );
    expect(mockSaveCursor).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: null,
    });
    warn.mockRestore();
  });

  it('clears a persisted cursor when owner rows remain after erasing data', async () => {
    const cursor = 'content|2026-01-01T00:00:00.000001Z|row-1';
    mockClaim.mockResolvedValueOnce([outboxRow({ organizationId, cursor })]).mockResolvedValue([]);
    mockCountBlobs.mockResolvedValue(1);
    mockMarkRetry.mockResolvedValue({
      outcome: 'retried',
      row: outboxRow({ organizationId }, { attempts: 1, status: 'pending' }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const summary = await dispatchQueuedKFactoryOrganizationErasures();

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 1 });
    expect(mockSaveCursor).toHaveBeenCalledWith(expect.anything(), {
      id: 'outbox-1',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: null,
    });
    expect(mockMarkRetry).toHaveBeenCalled();
    warn.mockRestore();
  });
});
