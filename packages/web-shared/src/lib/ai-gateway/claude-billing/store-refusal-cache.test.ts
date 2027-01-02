jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const db = {
    update: jest.fn(),
    select: jest.fn(),
    transaction: jest.fn(),
  };
  return { db, readDb: db };
});

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const replicaReadClient = { mget: jest.fn() };
  const deferredRedisClient = { eval: jest.fn() };
  return {
    replicaReadClient,
    deferredRedisClient,
    getDeferredRedisClient: jest.fn(async () => deferredRedisClient),
    getReplicaReadRedisClient: jest.fn(async () => replicaReadClient),
  };
});
jest.mock('next/server', () => ({ after: jest.fn() }));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
  claudeBillingPayerStateInvalidatedRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
import { sessionCacheDigest } from '../session-cache';
import type { ClaudeBillingOwner } from './owner';
import { CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS } from './payer-state-invalidation';
import {
  claudeBillingOwnerKey,
  clearClaudeBillingRefusal,
  markClaudeBillingUnavailable,
  recordClaudeBillingRefusal,
  retireClaudeBillingPayerForAdmin,
} from './store';
import {
  claudeBillingPayerStateCacheGeneration,
  claudeBillingPayerStateOwnerKey,
  readClaudeBillingPayerStateCache,
  resetClaudeBillingPayerStateCacheForTest,
  writeClaudeBillingPayerStateCache,
  type ClaudeBillingPayerState,
} from './payer-state-cache';

type MockDb = {
  update: jest.Mock;
  select: jest.Mock;
  transaction: jest.Mock;
};

type PayerIdentity = {
  id: string;
  kilo_user_id: string | null;
  organization_id: string | null;
};

const mockDb = db as unknown as MockDb;
const { deferredRedisClient } = jest.requireMock<{
  deferredRedisClient: { eval: jest.Mock };
}>('@kilocode/web-shared/lib/redis');
const mockedEval = deferredRedisClient.eval;
const mockedSet = jest.fn();
const mockedAfter = jest.mocked(after);
let markerSequence = 0;
const markerValues = new Map<string, string>();
const owner: ClaudeBillingOwner = { kind: 'personal', kiloUserId: 'owner' };
const ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174000';
const UNRELATED_ORGANIZATION_ID = '00000000-0000-0000-0000-000000000000';
const organization: ClaudeBillingOwner = { kind: 'organization', organizationId: ORGANIZATION_ID };
const unrelatedOrganization: ClaudeBillingOwner = {
  kind: 'organization',
  organizationId: UNRELATED_ORGANIZATION_ID,
};
const connectedAt = '2026-01-01T00:00:00Z';

function cacheState(hasRefusal: boolean): ClaudeBillingPayerState {
  return {
    status: 'connected',
    user_profile_id: 'uprof_owner',
    connected_at: '2026-01-01T00:00:00.000Z',
    kilo_user_id: 'owner',
    organization_id: null,
    created_by: 'owner',
    has_refusal: hasRefusal,
  };
}

function seed(owner: ClaudeBillingOwner, hasRefusal: boolean): void {
  writeClaudeBillingPayerStateCache(
    claudeBillingPayerStateOwnerKey(owner),
    cacheState(hasRefusal),
    claudeBillingPayerStateCacheGeneration()
  );
}

function cached(owner: ClaudeBillingOwner) {
  return readClaudeBillingPayerStateCache(claudeBillingPayerStateOwnerKey(owner));
}

async function runAfterTasks() {
  for (const [task] of mockedAfter.mock.calls) {
    if (typeof task === 'function') await task();
  }
}

function ownerInvalidationKey(owner: ClaudeBillingOwner) {
  return claudeBillingPayerStateInvalidatedRedisKey(
    sessionCacheDigest([claudeBillingPayerStateOwnerKey(owner)])
  );
}

function mockUpdateResult(row: PayerIdentity | null): void {
  mockDb.update.mockReturnValue({
    set: jest.fn(() => ({
      where: jest.fn(() => ({
        returning: jest.fn(async () => (row ? [row] : [])),
      })),
    })),
  });
}

function mockActiveGrants(
  grants: Array<{ kilo_user_id: string | null; organization_id: string | null }> | Error
): void {
  mockDb.select.mockReturnValueOnce({
    from: jest.fn(() => ({
      where: jest.fn(async () => {
        if (grants instanceof Error) throw grants;
        return grants;
      }),
    })),
  });
}

function mockConnectionLookup(payer: PayerIdentity | null | Error): void {
  mockDb.select.mockReturnValueOnce({
    from: jest.fn(() => ({
      where: jest.fn(() => ({
        limit: jest.fn(async () => {
          if (payer instanceof Error) throw payer;
          return payer ? [payer] : [];
        }),
      })),
    })),
  });
}

function mockRetireTransaction(
  retiredGrants: Array<{ kilo_user_id: string | null; organization_id: string | null }>
): void {
  const payer = {
    id: 'payer',
    userProfileId: 'uprof_owner',
    connectionId: 'ocon_owner',
    updatedAt: '2026-01-01T00:00:00Z',
    kilo_user_id: 'owner',
    organization_id: null,
  };
  const tx = {
    select: jest
      .fn()
      .mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: async () => [{ id: payer.id }] }) }),
      })
      .mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: async () => [payer] }) }),
      }),
    execute: jest.fn(async () => undefined),
    update: jest
      .fn()
      .mockReturnValueOnce({
        set: () => ({ where: () => ({ returning: async () => retiredGrants }) }),
      })
      .mockReturnValueOnce({
        set: () => ({ where: async () => undefined }),
      }),
  };
  mockDb.transaction.mockImplementationOnce(async (callback: (transaction: typeof tx) => unknown) =>
    callback(tx)
  );
}

describe('Claude billing refusal cache invalidation', () => {
  beforeEach(() => {
    mockDb.update.mockReset();
    mockDb.select.mockReset();
    mockDb.transaction.mockReset();
    mockedSet.mockReset();
    mockedEval.mockReset();
    markerSequence = 0;
    markerValues.clear();
    mockedEval.mockImplementation(async (_script, rawKeys, args) => {
      const keys = rawKeys as string[];
      const [sequenceKey, ...markerKeys] = keys;
      const ttl = Number(args?.[0]);
      const previous = markerKeys.map(key => markerValues.get(key) ?? '');
      const latestMarker = previous.reduce(
        (max, value) => {
          const numeric = Number(value);
          return Number.isFinite(numeric) && numeric > max ? numeric : max;
        },
        Math.max(markerSequence, 1)
      );
      markerSequence = latestMarker + 1;
      const token = String(markerSequence);
      if (sequenceKey) markerValues.set(sequenceKey, token);
      for (const key of markerKeys) {
        markerValues.set(key, token);
        mockedSet(key, token, { ex: ttl });
      }
      return [token, ...previous];
    });
    mockedAfter.mockReset();
    resetClaudeBillingPayerStateCacheForTest();
  });

  it('keys organization owners without regard to identifier casing', () => {
    const upper = { kind: 'organization', organizationId: 'ORG-ABC' } as const;
    const lower = { kind: 'organization', organizationId: 'org-abc' } as const;

    expect(claudeBillingOwnerKey(upper)).toBe('org:org-abc');
    expect(claudeBillingOwnerKey(lower)).toBe('org:org-abc');
    expect(claudeBillingOwnerKey(upper)).toBe(claudeBillingPayerStateOwnerKey(upper));
  });

  it('recordClaudeBillingRefusal invalidates only the payer scopes', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants([{ kilo_user_id: null, organization_id: ORGANIZATION_ID }]);
    seed(owner, false);
    seed(organization, false);
    seed(unrelatedOrganization, false);

    await recordClaudeBillingRefusal(
      'uprof_owner',
      'linked_organization_spend_limit_reached',
      connectedAt
    );

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(organization)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: true, state: cacheState(false) });
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).toHaveBeenCalledTimes(2);
    expect(mockedSet).toHaveBeenCalledWith(ownerInvalidationKey(owner), expect.any(String), {
      ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
    });
    expect(mockedSet).toHaveBeenCalledWith(ownerInvalidationKey(organization), expect.any(String), {
      ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
    });
  });

  it('keeps local cached entries but still publishes markers for a repeated refusal', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants([{ kilo_user_id: null, organization_id: ORGANIZATION_ID }]);
    seed(owner, true);
    seed(organization, true);
    seed(unrelatedOrganization, true);
    const generation = claudeBillingPayerStateCacheGeneration();

    await recordClaudeBillingRefusal(
      'uprof_owner',
      'linked_organization_spend_limit_reached',
      connectedAt
    );

    expect(cached(owner)).toEqual({ hit: true, state: cacheState(true) });
    expect(cached(organization)).toEqual({ hit: true, state: cacheState(true) });
    expect(cached(unrelatedOrganization)).toEqual({ hit: true, state: cacheState(true) });
    expect(claudeBillingPayerStateCacheGeneration()).toBe(generation);
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).toHaveBeenCalledTimes(2);
    expect(mockedSet).toHaveBeenCalledWith(ownerInvalidationKey(owner), expect.any(String), {
      ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
    });
    expect(mockedSet).toHaveBeenCalledWith(ownerInvalidationKey(organization), expect.any(String), {
      ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
    });
    const written = mockedSet.mock.calls[0]?.[1] as string;
    expect(cached(owner)).toEqual({
      hit: true,
      state: cacheState(true),
      tag: JSON.stringify([written, null]),
    });
    expect(cached(organization)).toEqual({
      hit: true,
      state: cacheState(true),
      tag: JSON.stringify([written, null]),
    });
  });

  it('does not re-tag a preserved entry when another marker was published in between', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants([]);
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    const previousTag = JSON.stringify([null, null]);
    writeClaudeBillingPayerStateCache(
      ownerKey,
      cacheState(true),
      claudeBillingPayerStateCacheGeneration(),
      Date.now(),
      previousTag
    );
    markerSequence = 5;
    markerValues.set(ownerInvalidationKey(owner), '5');

    await recordClaudeBillingRefusal(
      'uprof_owner',
      'linked_organization_spend_limit_reached',
      connectedAt
    );
    await runAfterTasks();

    const written = mockedSet.mock.calls[0]?.[1] as string;
    expect(written).toBe('6');
    expect(cached(owner)).toEqual({
      hit: true,
      state: cacheState(true),
      tag: previousTag,
    });
  });

  it('treats numeric previous marker values as present when deciding to re-tag', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants([]);
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    const previousTag = JSON.stringify([null, null]);
    writeClaudeBillingPayerStateCache(
      ownerKey,
      cacheState(true),
      claudeBillingPayerStateCacheGeneration(),
      Date.now(),
      previousTag
    );
    mockedEval.mockResolvedValueOnce([7, 5]);

    await recordClaudeBillingRefusal(
      'uprof_owner',
      'linked_organization_spend_limit_reached',
      connectedAt
    );
    await runAfterTasks();

    expect(cached(owner)).toEqual({
      hit: true,
      state: cacheState(true),
      tag: previousTag,
    });
  });

  it('skips invalidation when record updates no connected row', async () => {
    mockUpdateResult(null);
    seed(owner, false);
    const generation = claudeBillingPayerStateCacheGeneration();

    await recordClaudeBillingRefusal(
      'uprof_owner',
      'linked_organization_spend_limit_reached',
      connectedAt
    );

    expect(cached(owner)).toEqual({ hit: true, state: cacheState(false) });
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(claudeBillingPayerStateCacheGeneration()).toBe(generation);
    expect(mockedAfter).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).not.toHaveBeenCalled();
  });

  it('clearClaudeBillingRefusal invalidates only the payer scopes', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants([{ kilo_user_id: null, organization_id: ORGANIZATION_ID }]);
    seed(owner, true);
    seed(organization, true);
    seed(unrelatedOrganization, true);

    await clearClaudeBillingRefusal('uprof_owner', connectedAt);

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(organization)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: true, state: cacheState(true) });
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).toHaveBeenCalledWith(ownerInvalidationKey(owner), expect.any(String), {
      ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
    });
    expect(mockedSet).toHaveBeenCalledWith(ownerInvalidationKey(organization), expect.any(String), {
      ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
    });
  });

  it('invalidates payer scopes when clear matches no row with a refusal', async () => {
    mockUpdateResult(null);
    mockConnectionLookup({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants([{ kilo_user_id: null, organization_id: ORGANIZATION_ID }]);
    seed(owner, true);
    seed(organization, true);
    seed(unrelatedOrganization, true);

    await clearClaudeBillingRefusal('uprof_owner', connectedAt);

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(organization)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: true, state: cacheState(true) });
    expect(mockDb.select).toHaveBeenCalledTimes(2);
    await runAfterTasks();
    expect(mockedSet).toHaveBeenCalledTimes(2);
  });

  it('invalidates all cached state when clear finds no connection for the profile', async () => {
    mockUpdateResult(null);
    mockConnectionLookup(null);
    seed(owner, true);
    seed(unrelatedOrganization, true);

    await clearClaudeBillingRefusal('uprof_owner', connectedAt);

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: false });
    expect(mockDb.select).toHaveBeenCalledTimes(1);
    expect(mockedAfter).not.toHaveBeenCalled();
  });

  it('invalidates all cached state and schedules a global marker when resolving the payer grants fails', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    mockActiveGrants(new Error('grants unavailable'));
    seed(owner, false);
    seed(unrelatedOrganization, false);
    const generation = claudeBillingPayerStateCacheGeneration();

    await expect(
      recordClaudeBillingRefusal(
        'uprof_owner',
        'linked_organization_spend_limit_reached',
        connectedAt
      )
    ).rejects.toThrow('grants unavailable');

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: false });
    expect(claudeBillingPayerStateCacheGeneration()).toBe(generation + 1);
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).toHaveBeenCalledWith(
      CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
  });

  it('invalidates all cached state when the clear connection lookup fails', async () => {
    mockUpdateResult(null);
    mockConnectionLookup(new Error('lookup failed'));
    seed(owner, true);
    seed(unrelatedOrganization, true);
    const generation = claudeBillingPayerStateCacheGeneration();

    await expect(clearClaudeBillingRefusal('uprof_owner', connectedAt)).rejects.toThrow(
      'lookup failed'
    );

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: false });
    expect(claudeBillingPayerStateCacheGeneration()).toBe(generation + 1);
  });

  it('markClaudeBillingUnavailable skips cache changes and markers when no connected row updates', async () => {
    mockUpdateResult(null);
    seed(owner, false);
    const generation = claudeBillingPayerStateCacheGeneration();

    await markClaudeBillingUnavailable('uprof_owner', 'user_profile_not_billable', connectedAt);

    expect(cached(owner)).toEqual({ hit: true, state: cacheState(false) });
    expect(claudeBillingPayerStateCacheGeneration()).toBe(generation);
    expect(mockedAfter).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).not.toHaveBeenCalled();
  });

  it('markClaudeBillingUnavailable invalidates local state and schedules a global marker after the response', async () => {
    mockUpdateResult({ id: 'payer', kilo_user_id: 'owner', organization_id: null });
    seed(owner, false);
    seed(unrelatedOrganization, false);

    await markClaudeBillingUnavailable('uprof_owner', 'user_profile_not_billable', connectedAt);

    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: false });
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();
    expect(mockedSet).toHaveBeenCalledWith(
      CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
  });

  it('retireClaudeBillingPayerForAdmin invalidates local and remote payer state for every affected owner', async () => {
    mockRetireTransaction([
      { kilo_user_id: null, organization_id: ORGANIZATION_ID },
      { kilo_user_id: 'owner', organization_id: null },
    ]);
    seed(owner, false);
    seed(organization, false);
    seed(unrelatedOrganization, false);

    const result = await retireClaudeBillingPayerForAdmin('uprof_owner', {
      id: 'payer',
      connectionId: 'ocon_owner',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    expect(result.kind).toBe('retired');
    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(organization)).toEqual({ hit: false });
    expect(cached(unrelatedOrganization)).toEqual({ hit: true, state: cacheState(false) });
    expect(mockedSet).toHaveBeenCalledTimes(2);
    expect(mockedSet).toHaveBeenCalledWith(
      claudeBillingPayerStateInvalidatedRedisKey(
        sessionCacheDigest([claudeBillingPayerStateOwnerKey(owner)])
      ),
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
    expect(mockedSet).toHaveBeenCalledWith(
      claudeBillingPayerStateInvalidatedRedisKey(
        sessionCacheDigest([claudeBillingPayerStateOwnerKey(organization)])
      ),
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
  });

  it('retireClaudeBillingPayerForAdmin skips remote publish on a caller transaction connection', async () => {
    mockRetireTransaction([{ kilo_user_id: null, organization_id: ORGANIZATION_ID }]);
    seed(owner, false);
    seed(organization, false);

    const result = await retireClaudeBillingPayerForAdmin(
      'uprof_owner',
      {
        id: 'payer',
        connectionId: 'ocon_owner',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      { transaction: mockDb.transaction } as unknown as DrizzleConnection
    );

    expect(result.kind).toBe('retired');
    expect(cached(owner)).toEqual({ hit: false });
    expect(cached(organization)).toEqual({ hit: false });
    expect(mockedSet).not.toHaveBeenCalled();
  });
});
