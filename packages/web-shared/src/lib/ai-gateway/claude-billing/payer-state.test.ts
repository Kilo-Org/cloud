jest.mock('./store', () => ({
  ...jest.requireActual('./store'),
  getGrantedClaudeBillingConnection: jest.fn(),
}));
jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const replicaReadClient = { mget: jest.fn() };
  const deferredRedisClient = { eval: jest.fn() };
  return {
    replicaReadClient,
    deferredRedisClient,
    getRedisClient: jest.fn(async () => {
      throw new Error('payer state invalidation uses the replica read and deferred clients');
    }),
    getReplicaReadRedisClient: jest.fn(async () => replicaReadClient),
    getDeferredRedisClient: jest.fn(async () => deferredRedisClient),
  };
});

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getGrantedClaudeBillingConnection, type ClaudeBillingGrantedConnection } from './store';
import type { ConnectionConnector } from '../connector';
import { sessionCacheDigest } from '../session-cache';
import { resetReportWindowsForTest } from '../report-window';
import {
  CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS,
  claudeBillingPayerStateInvalidationTag,
  isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
  publishAllClaudeBillingPayerStateInvalidation,
  publishClaudeBillingPayerStateInvalidation,
  readClaudeBillingPayerStateInvalidationMarkers,
} from './payer-state-invalidation';
import {
  CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
  claudeBillingPayerStateInvalidatedRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
import { getClaudeBillingPayerState, type ClaudeBillingPayerState } from './payer-state';
import {
  CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS,
  claudeBillingPayerStateCacheGeneration,
  claudeBillingPayerStateOwnerKey,
  getOrLoadClaudeBillingPayerState,
  invalidateAllClaudeBillingPayerState,
  invalidateClaudeBillingPayerState,
  readClaudeBillingPayerStateCache,
  resetClaudeBillingPayerStateCacheForTest,
  writeClaudeBillingPayerStateCache,
} from './payer-state-cache';

const owner = { kind: 'personal', kiloUserId: 'owner' } as const;
const ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174000';
const OTHER_ORGANIZATION_ID = '00000000-0000-0000-0000-000000000000';

const row: ClaudeBillingConnectionRow = {
  id: 'connection',
  kilo_user_id: 'owner',
  organization_id: null,
  user_profile_id: 'uprof_owner',
  connection_id: 'ocon_owner',
  status: 'connected',
  connected_at: '2026-01-01 00:00:00+00',
  last_refusal_code: null,
  last_refusal_at: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  created_by: 'linker',
};

function grantedTo(
  grant: ClaudeBillingGrantedConnection['grant'],
  connection: Partial<ClaudeBillingConnectionRow> = {},
  connector?: ConnectionConnector
): ClaudeBillingGrantedConnection {
  return {
    connection: { ...row, ...connection },
    grant,
    ...(connector ? { connector } : {}),
  };
}

function payerState(overrides: Partial<ClaudeBillingPayerState> = {}): ClaudeBillingPayerState {
  return {
    status: 'connected',
    user_profile_id: 'uprof_owner',
    connected_at: '2026-01-01T00:00:00.000Z',
    kilo_user_id: 'owner',
    organization_id: null,
    created_by: 'owner',
    has_refusal: false,
    ...overrides,
  };
}

const { replicaReadClient, deferredRedisClient } = jest.requireMock<{
  replicaReadClient: { mget: jest.Mock };
  deferredRedisClient: { eval: jest.Mock };
}>('@kilocode/web-shared/lib/redis');
const mockedMget = replicaReadClient.mget;
const mockedEval = deferredRedisClient.eval;
const mockedSet = jest.fn();
const granted = jest.mocked(getGrantedClaudeBillingConnection);
let markerSequence = 0;
const markerValues = new Map<string, string>();

beforeEach(() => {
  granted.mockReset();
  mockedMget.mockReset();
  mockedMget.mockResolvedValue([null, null]);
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
  resetReportWindowsForTest();
  resetClaudeBillingPayerStateCacheForTest();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Claude payer state', () => {
  it('reuses a cached payer state across calls for the owner', async () => {
    granted
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    const first = await getClaudeBillingPayerState(owner);
    const second = await getClaudeBillingPayerState(owner);
    expect(first).toMatchObject({ status: 'connected' });
    expect(second).toEqual(first);
    expect(granted).toHaveBeenCalledTimes(1);
    expect(granted.mock.calls[0]?.[0]).toEqual(owner);
    expect(granted.mock.calls[0]?.[1]).toBe(readDb);
  });

  it('reloads a cached connected state after another instance invalidates the owner', async () => {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    granted
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    mockedMget.mockResolvedValueOnce([null, null]).mockResolvedValueOnce(['1', null]);

    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'connected',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'removed',
    });

    expect(granted).toHaveBeenCalledTimes(2);
    expect(mockedMget).toHaveBeenCalledWith([
      claudeBillingPayerStateInvalidatedRedisKey(sessionCacheDigest([ownerKey])),
      CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
    ]);
  });

  it('reloads a cached connected state after a global remote invalidation', async () => {
    granted
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    mockedMget.mockResolvedValueOnce([null, null]).mockResolvedValueOnce([null, '1']);

    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'connected',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'removed',
    });

    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('does not cache a connected state loaded while a remote invalidation marker is active', async () => {
    mockedMget.mockResolvedValue(['marker-1', null]);
    granted.mockResolvedValue(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );

    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'connected',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'connected',
    });

    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('reloads and caches again once a newer remote invalidation marker clears', async () => {
    mockedMget
      .mockResolvedValueOnce(['marker-1', null])
      .mockResolvedValueOnce(['marker-2', null])
      .mockResolvedValueOnce([null, null]);
    granted
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { user_profile_id: 'uprof_first' }
        )
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { user_profile_id: 'uprof_second' }
        )
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { user_profile_id: 'uprof_second' }
        )
      );

    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      user_profile_id: 'uprof_first',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      user_profile_id: 'uprof_second',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      user_profile_id: 'uprof_second',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      user_profile_id: 'uprof_second',
    });

    expect(granted).toHaveBeenCalledTimes(3);
  });

  it('keeps the newer reload when an older marker read resolves last', async () => {
    const olderMarkers = deferred<Array<string | null>>();
    const newerMarkers = deferred<Array<string | null>>();
    const newerReload = deferred<ClaudeBillingGrantedConnection | null>();
    let markerRead = 0;
    mockedMget.mockImplementation(() => {
      markerRead += 1;
      if (markerRead === 1) return Promise.resolve([null, null]);
      return markerRead === 2 ? olderMarkers.promise : newerMarkers.promise;
    });
    granted
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      )
      .mockReturnValueOnce(newerReload.promise);

    await getClaudeBillingPayerState(owner);

    const older = getClaudeBillingPayerState(owner);
    const newer = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    newerMarkers.resolve(['marker-2', null]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(2);

    olderMarkers.resolve(['marker-1', null]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(2);

    newerReload.resolve(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { user_profile_id: 'uprof_second' }
      )
    );
    await expect(Promise.all([older, newer])).resolves.toEqual([
      expect.objectContaining({ user_profile_id: 'uprof_second' }),
      expect.objectContaining({ user_profile_id: 'uprof_second' }),
    ]);
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent stale cache reloads for one owner', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { user_profile_id: 'uprof_first' }
        )
      )
      .mockReturnValueOnce(pending.promise);
    mockedMget.mockResolvedValueOnce([null, null]).mockResolvedValue(['marker-1', null]);

    await getClaudeBillingPayerState(owner);

    const first = getClaudeBillingPayerState(owner);
    const second = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(2);

    pending.resolve(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { user_profile_id: 'uprof_second' }
      )
    );
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ user_profile_id: 'uprof_second' }),
      expect.objectContaining({ user_profile_id: 'uprof_second' }),
    ]);
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('does not stamp a marker published after the miss read starts onto older state', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    let dbReadStarted = false;
    granted
      .mockImplementationOnce(() => {
        dbReadStarted = true;
        return pending.promise;
      })
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed', user_profile_id: 'uprof_removed' }
        )
      );
    mockedMget.mockImplementation(async () => (dbReadStarted ? ['marker-1', null] : [null, null]));

    const first = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    pending.resolve(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { user_profile_id: 'uprof_old' }
      )
    );
    await expect(first).resolves.toMatchObject({ user_profile_id: 'uprof_old' });

    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      user_profile_id: 'uprof_removed',
      status: 'removed',
    });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('uses one shared sequence counter so later marker tokens order after earlier ones', async () => {
    await publishClaudeBillingPayerStateInvalidation(['user:owner']);
    await publishClaudeBillingPayerStateInvalidation(['user:owner']);

    const [first, second] = mockedSet.mock.calls.map(call => call[1] as string);
    expect(mockedEval).toHaveBeenCalledTimes(2);
    expect(first).toBe('2');
    expect(second).toBe('3');
    const firstTag = claudeBillingPayerStateInvalidationTag({ owner: first ?? null, all: null });
    const secondTag = claudeBillingPayerStateInvalidationTag({ owner: second ?? null, all: null });
    expect(isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(secondTag, firstTag)).toBe(true);
    expect(isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(firstTag, secondTag)).toBe(false);
  });

  it('seeds the sequence above legacy marker values so the first token does not collide', async () => {
    markerSequence = 0;
    markerValues.clear();
    await publishClaudeBillingPayerStateInvalidation(['user:owner']);

    const written = mockedSet.mock.calls[0]?.[1] as string;
    expect(written).not.toBe('1');
    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(
        claudeBillingPayerStateInvalidationTag({ owner: written, all: null }),
        claudeBillingPayerStateInvalidationTag({ owner: '1', all: null })
      )
    ).toBe(true);
  });

  it('orders tokens numerically and treats present markers as fresher than absent ones', () => {
    const tag = (ownerMarker: string | null, allMarker: string | null) =>
      claudeBillingPayerStateInvalidationTag({ owner: ownerMarker, all: allMarker });

    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag('10', null), tag('2', null))
    ).toBe(true);
    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag('2', '3'), tag('1', '3'))
    ).toBe(true);
    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag('2', '2'), tag('2', '3'))
    ).toBe(false);
    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag(null, null), tag('1', null))
    ).toBe(false);
    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag('1', null), tag(null, null))
    ).toBe(true);
    expect(
      isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag(null, '1'), tag('1', null))
    ).toBe(false);
    expect(isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh('not-json', tag('1', null))).toBe(
      false
    );
    expect(isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh(tag('1', null), '["bad"')).toBe(
      false
    );
  });

  it('reuses a cached entry whose tag is newer than the marker read that resolved later', async () => {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    const newerTag = JSON.stringify(['marker-2', null]);
    const cachedState: ClaudeBillingPayerState = {
      status: 'connected',
      user_profile_id: 'uprof_second',
      connected_at: '2026-01-01T00:00:00.000Z',
      kilo_user_id: 'owner',
      organization_id: null,
      created_by: 'owner',
      has_refusal: false,
    };
    writeClaudeBillingPayerStateCache(
      ownerKey,
      cachedState,
      claudeBillingPayerStateCacheGeneration(),
      Date.now(),
      newerTag
    );
    mockedMget.mockResolvedValue(['marker-1', null]);

    await expect(getClaudeBillingPayerState(owner)).resolves.toEqual(cachedState);
    expect(granted).not.toHaveBeenCalled();
  });

  it('lets a stale reload join an in-flight miss once the miss marker tag is known', async () => {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    const tag = JSON.stringify(['marker-2', null]);
    const markerRead = deferred<string>();
    const missState = deferred<ClaudeBillingPayerState>();
    const loadMiss = jest.fn(
      async (
        setStartTag: (value: string | null) => void
      ): Promise<{ state: ClaudeBillingPayerState; tag: string }> => {
        const markerTag = await markerRead.promise;
        setStartTag(markerTag);
        return { state: await missState.promise, tag: markerTag };
      }
    );
    const loadHit = jest.fn(async () => ({
      state: null,
      tag,
    }));

    const miss = getOrLoadClaudeBillingPayerState(ownerKey, loadMiss, {
      isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
    });
    const staleHit = getOrLoadClaudeBillingPayerState(ownerKey, loadHit, {
      expectedTag: tag,
      isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
    });
    await Promise.resolve();
    markerRead.resolve(tag);
    missState.resolve({
      status: 'connected',
      user_profile_id: 'uprof_second',
      connected_at: null,
      kilo_user_id: 'owner',
      organization_id: null,
      created_by: 'owner',
      has_refusal: false,
    });

    await expect(Promise.all([miss, staleHit])).resolves.toEqual([
      expect.objectContaining({ user_profile_id: 'uprof_second' }),
      expect.objectContaining({ user_profile_id: 'uprof_second' }),
    ]);
    expect(loadMiss).toHaveBeenCalledTimes(1);
    expect(loadHit).not.toHaveBeenCalled();
  });

  it('lets a stale reload recover when an in-flight miss rejects before reporting a tag', async () => {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    const tag = JSON.stringify(['marker-2', null]);
    const missState = deferred<ClaudeBillingPayerState>();
    const loadMiss = jest.fn(
      async (): Promise<{ state: ClaudeBillingPayerState; tag: string }> => ({
        state: await missState.promise,
        tag,
      })
    );
    const recovered = payerState({ user_profile_id: 'uprof_recovered' });
    const loadHit = jest.fn(async () => ({ state: recovered, tag }));

    const miss = getOrLoadClaudeBillingPayerState(ownerKey, loadMiss, {
      isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
    });
    const staleHit = getOrLoadClaudeBillingPayerState(ownerKey, loadHit, {
      expectedTag: tag,
      isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
    });
    await Promise.resolve();
    missState.reject(new Error('replica unavailable'));

    await expect(miss).rejects.toThrow('replica unavailable');
    await expect(staleHit).resolves.toEqual(recovered);
    expect(loadMiss).toHaveBeenCalledTimes(1);
    expect(loadHit).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh load instead of joining a miss that started before an active marker', async () => {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    writeClaudeBillingPayerStateCache(
      ownerKey,
      payerState(),
      claudeBillingPayerStateCacheGeneration()
    );
    const hitMarkers = deferred<Array<string | null>>();
    const missMarkers = deferred<Array<string | null>>();
    let markerRead = 0;
    mockedMget.mockImplementation(() => {
      markerRead += 1;
      return markerRead === 1 ? hitMarkers.promise : missMarkers.promise;
    });
    const staleRead = deferred<ClaudeBillingGrantedConnection | null>();
    const freshRead = deferred<ClaudeBillingGrantedConnection | null>();
    granted.mockReturnValueOnce(staleRead.promise).mockReturnValueOnce(freshRead.promise);

    const staleHit = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockedMget).toHaveBeenCalledTimes(1);
    invalidateClaudeBillingPayerState(ownerKey);

    const miss = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(1);

    missMarkers.resolve(['marker-1', null]);
    await new Promise(resolve => setTimeout(resolve, 0));
    hitMarkers.resolve(['marker-1', null]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(2);

    staleRead.resolve(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { user_profile_id: 'uprof_old' }
      )
    );
    freshRead.resolve(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { status: 'removed', user_profile_id: 'uprof_new' }
      )
    );
    await expect(Promise.all([staleHit, miss])).resolves.toEqual([
      expect.objectContaining({ status: 'removed', user_profile_id: 'uprof_new' }),
      expect.objectContaining({ status: 'connected', user_profile_id: 'uprof_old' }),
    ]);
  });

  it('lets a stale hit join a concurrent miss when the miss observes no active marker', async () => {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    writeClaudeBillingPayerStateCache(
      ownerKey,
      payerState(),
      claudeBillingPayerStateCacheGeneration()
    );
    const hitMarkers = deferred<Array<string | null>>();
    const missMarkers = deferred<Array<string | null>>();
    let markerRead = 0;
    mockedMget.mockImplementation(() => {
      markerRead += 1;
      return markerRead === 1 ? hitMarkers.promise : missMarkers.promise;
    });
    const pendingState = deferred<ClaudeBillingGrantedConnection | null>();
    granted.mockReturnValueOnce(pendingState.promise);

    const staleHit = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockedMget).toHaveBeenCalledTimes(1);
    invalidateClaudeBillingPayerState(ownerKey);

    const miss = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(1);

    missMarkers.resolve([null, null]);
    await new Promise(resolve => setTimeout(resolve, 0));
    hitMarkers.resolve([null, null]);
    await new Promise(resolve => setTimeout(resolve, 0));

    pendingState.resolve(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { user_profile_id: 'uprof_second' }
      )
    );
    const [staleResult, missResult] = await Promise.all([staleHit, miss]);
    expect(staleResult).toMatchObject({ user_profile_id: 'uprof_second' });
    expect(missResult).toEqual(staleResult);
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it('reads numeric marker values as strings', async () => {
    mockedMget.mockResolvedValue([2, 3]);
    await expect(readClaudeBillingPayerStateInvalidationMarkers('user:owner')).resolves.toEqual({
      owner: '2',
      all: '3',
    });
  });

  it('reloads a cached connected state when the marker read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      granted
        .mockResolvedValueOnce(
          grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
        )
        .mockResolvedValueOnce(
          grantedTo(
            { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
            { status: 'removed' }
          )
        )
        .mockResolvedValueOnce(
          grantedTo(
            { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
            { status: 'removed' }
          )
        );
      mockedMget
        .mockResolvedValueOnce([null, null])
        .mockRejectedValue(new Error('sensitive redis detail'));

      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'connected',
      });
      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'removed',
      });
      expect(granted).toHaveBeenCalledTimes(2);
      // The failed read result is not cached under a guessed empty tag.
      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'removed',
      });
      expect(granted).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not cache a connected state loaded on a miss when the marker read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ownerKey = claudeBillingPayerStateOwnerKey(owner);
      granted.mockResolvedValue(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      );
      mockedMget.mockRejectedValue(new Error('sensitive redis detail'));

      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'connected',
      });
      expect(readClaudeBillingPayerStateCache(ownerKey)).toEqual({ hit: false });

      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'connected',
      });
      expect(granted).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets a stale hit join an in-flight miss whose marker read failed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ownerKey = claudeBillingPayerStateOwnerKey(owner);
      writeClaudeBillingPayerStateCache(
        ownerKey,
        payerState({ user_profile_id: 'uprof_cached' }),
        claudeBillingPayerStateCacheGeneration()
      );
      const hitMarkers = deferred<Array<string | null>>();
      const missMarkers = deferred<Array<string | null>>();
      let markerRead = 0;
      mockedMget.mockImplementation(() => {
        markerRead += 1;
        return markerRead === 1 ? hitMarkers.promise : missMarkers.promise;
      });
      const pendingState = deferred<ClaudeBillingGrantedConnection | null>();
      granted.mockReturnValueOnce(pendingState.promise);

      const staleHit = getClaudeBillingPayerState(owner);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockedMget).toHaveBeenCalledTimes(1);
      invalidateClaudeBillingPayerState(ownerKey);

      const miss = getClaudeBillingPayerState(owner);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(granted).toHaveBeenCalledTimes(1);

      missMarkers.reject(new Error('sensitive redis detail'));
      await new Promise(resolve => setTimeout(resolve, 0));
      hitMarkers.reject(new Error('sensitive redis detail'));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(granted).toHaveBeenCalledTimes(1);

      pendingState.resolve(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { user_profile_id: 'uprof_second' }
        )
      );
      const [staleResult, missResult] = await Promise.all([staleHit, miss]);
      expect(staleResult).toMatchObject({ user_profile_id: 'uprof_second' });
      expect(missResult).toEqual(staleResult);
      expect(granted).toHaveBeenCalledTimes(1);
      expect(readClaudeBillingPayerStateCache(ownerKey)).toEqual({ hit: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('reloads a cached connected state after its remote marker expires', async () => {
    granted
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    mockedMget.mockResolvedValueOnce(['marker-1', null]).mockResolvedValueOnce([null, null]);

    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'connected',
    });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'removed',
    });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('publishes deduplicated hashed invalidation markers with a cache-outliving TTL', async () => {
    const firstOwnerKey = 'user:owner';
    const secondOwnerKey = `org:${ORGANIZATION_ID}`;
    await publishClaudeBillingPayerStateInvalidation([
      firstOwnerKey,
      firstOwnerKey,
      secondOwnerKey,
    ]);

    expect(mockedSet).toHaveBeenCalledTimes(2);
    expect(mockedSet).toHaveBeenNthCalledWith(
      1,
      claudeBillingPayerStateInvalidatedRedisKey(sessionCacheDigest([firstOwnerKey])),
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
    expect(mockedSet).toHaveBeenNthCalledWith(
      2,
      claudeBillingPayerStateInvalidatedRedisKey(sessionCacheDigest([secondOwnerKey])),
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
    expect(mockedSet.mock.calls[0]?.[1]).toEqual(mockedSet.mock.calls[1]?.[1]);
    for (const [key] of mockedSet.mock.calls) {
      expect(key).not.toContain(firstOwnerKey);
      expect(key).not.toContain(secondOwnerKey);
    }
    expect(CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS).toBeGreaterThanOrEqual(
      (CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS / 1000) * 2
    );
  });

  it('publishes a global invalidation marker', async () => {
    await publishAllClaudeBillingPayerStateInvalidation();

    expect(mockedSet).toHaveBeenCalledWith(
      CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
      expect.any(String),
      { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS }
    );
  });

  it('does not publish when no owner keys are given', async () => {
    await publishClaudeBillingPayerStateInvalidation([]);
    expect(mockedSet).not.toHaveBeenCalled();
  });

  it('swallows invalidation write failures and logs only the error name once per window', async () => {
    mockedEval.mockRejectedValue(new Error('sensitive redis detail'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        publishClaudeBillingPayerStateInvalidation(['user:owner'])
      ).resolves.toBeUndefined();
      await expect(
        publishClaudeBillingPayerStateInvalidation(['user:owner'])
      ).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[claude-billing-payer-state-invalidation] write failed',
        'Error'
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('distinguishes a failed invalidation read from no markers', async () => {
    mockedMget.mockRejectedValue(new Error('sensitive redis detail'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        readClaudeBillingPayerStateInvalidationMarkers('user:owner')
      ).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        '[claude-billing-payer-state-invalidation] read failed',
        'Error'
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each([null, 'removed', 'billing_unavailable'] as const)(
    'skips remote invalidation checks for a cached %s state',
    async status => {
      granted.mockResolvedValue(
        status === null
          ? null
          : grantedTo(
              { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
              { status }
            )
      );

      await getClaudeBillingPayerState(owner);
      mockedMget.mockClear();
      await getClaudeBillingPayerState(owner);

      expect(mockedMget).not.toHaveBeenCalled();
      expect(granted).toHaveBeenCalledTimes(1);
    }
  );

  it('caches a null result for an owner without a connection', async () => {
    granted.mockResolvedValue(null);
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it('shares one cache entry for an organization id differing only in case', async () => {
    expect(ORGANIZATION_ID.toUpperCase()).not.toBe(ORGANIZATION_ID);
    granted.mockResolvedValue(
      grantedTo(
        { kilo_user_id: null, organization_id: ORGANIZATION_ID, created_by: 'owner' },
        { user_profile_id: 'uprof_org' }
      )
    );
    await expect(
      getClaudeBillingPayerState({ kind: 'organization', organizationId: ORGANIZATION_ID })
    ).resolves.toMatchObject({ user_profile_id: 'uprof_org' });
    await expect(
      getClaudeBillingPayerState({
        kind: 'organization',
        organizationId: ORGANIZATION_ID.toUpperCase(),
      })
    ).resolves.toMatchObject({ user_profile_id: 'uprof_org' });
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent misses for the same owner into one replica read', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted.mockReturnValue(pending.promise);
    const first = getClaudeBillingPayerState(owner);
    const second = getClaudeBillingPayerState(owner);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(granted).toHaveBeenCalledTimes(1);
    pending.resolve(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'connected' });
  });

  it('checks remote invalidation once for coalesced misses', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted.mockReturnValue(pending.promise);
    const first = getClaudeBillingPayerState(owner);
    const second = getClaudeBillingPayerState(owner);
    await Promise.resolve();
    pending.resolve(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    await Promise.all([first, second]);
    expect(granted).toHaveBeenCalledTimes(1);
    expect(mockedMget).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent misses that resolve to no connection', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted.mockReturnValue(pending.promise);
    const first = getClaudeBillingPayerState(owner);
    const second = getClaudeBillingPayerState(owner);
    pending.resolve(null);
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    expect(granted).toHaveBeenCalledTimes(1);
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it('does not cache a rejected read and retries on the next call', async () => {
    granted
      .mockRejectedValueOnce(new Error('replica unavailable'))
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      );
    await expect(getClaudeBillingPayerState(owner)).rejects.toThrow('replica unavailable');
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'connected',
    });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('re-reads the replica after the cache TTL expires', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000);
      granted
        .mockResolvedValueOnce(
          grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
        )
        .mockResolvedValueOnce(
          grantedTo(
            { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
            { status: 'removed' }
          )
        );
      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'connected',
      });
      now.mockReturnValue(1_000 + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS - 1);
      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'connected',
      });
      expect(granted).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000 + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS);
      await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
        status: 'removed',
      });
      expect(granted).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the least recently used entry when the cache exceeds its bound', () => {
    const state: ClaudeBillingPayerState = {
      status: 'connected',
      user_profile_id: 'uprof_owner',
      connected_at: null,
      kilo_user_id: 'owner',
      organization_id: null,
      created_by: 'owner',
      has_refusal: false,
    };
    const generation = claudeBillingPayerStateCacheGeneration();
    for (let i = 0; i < CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES; i += 1) {
      writeClaudeBillingPayerStateCache(`user:${i}`, state, generation, 0);
    }
    // Refresh the oldest entry so the second-oldest is evicted instead.
    expect(readClaudeBillingPayerStateCache('user:0', 0)).toEqual({ hit: true, state });
    writeClaudeBillingPayerStateCache('user:overflow', state, generation, 0);
    expect(readClaudeBillingPayerStateCache('user:0', 0)).toEqual({ hit: true, state });
    expect(readClaudeBillingPayerStateCache('user:1', 0)).toEqual({ hit: false });
    expect(readClaudeBillingPayerStateCache('user:overflow', 0)).toEqual({ hit: true, state });
  });

  it('invalidates the owner entry and bumps the generation', async () => {
    granted.mockResolvedValue(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    const before = claudeBillingPayerStateCacheGeneration();
    await getClaudeBillingPayerState(owner);
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
    expect(claudeBillingPayerStateCacheGeneration()).toBe(before + 1);
    await getClaudeBillingPayerState(owner);
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('keeps an unrelated in-flight read cacheable when one owner is invalidated', async () => {
    const other = { kind: 'personal', kiloUserId: 'other' } as const;
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted.mockImplementation(async candidate => {
      if (candidate.kind === 'personal' && candidate.kiloUserId === 'other') {
        return pending.promise;
      }
      return grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' });
    });
    const otherRead = getClaudeBillingPayerState(other);
    await Promise.resolve();
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
    pending.resolve(
      grantedTo({ kilo_user_id: 'other', organization_id: null, created_by: 'other' })
    );
    await expect(otherRead).resolves.toMatchObject({ kilo_user_id: 'other' });
    await expect(getClaudeBillingPayerState(other)).resolves.toMatchObject({
      kilo_user_id: 'other',
    });
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it.each(['owner', 'all'] as const)(
    'releases a stale hit waiting on a miss after %s invalidation',
    async scope => {
      const ownerKey = claudeBillingPayerStateOwnerKey(owner);
      const tag = JSON.stringify(['marker-2', null]);
      const missTagGate = deferred<void>();
      const staleTag = deferred<string>();
      const missLoad = jest.fn(
        async (
          setStartTag: (value: string | null) => void
        ): Promise<{ state: ClaudeBillingPayerState; tag: string }> => {
          const missTag = await staleTag.promise;
          setStartTag(missTag);
          await missTagGate.promise;
          return { state: payerState({ user_profile_id: 'uprof_stale' }), tag: missTag };
        }
      );
      const fresh = payerState({ user_profile_id: 'uprof_fresh' });
      const loadHit = jest.fn(async () => ({ state: fresh, tag }));

      const miss = getOrLoadClaudeBillingPayerState(ownerKey, missLoad, {
        isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
      });
      const staleHit = getOrLoadClaudeBillingPayerState(ownerKey, loadHit, {
        expectedTag: tag,
        isTagAtLeastAsFresh: isClaudeBillingPayerStateInvalidationTagAtLeastAsFresh,
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(loadHit).not.toHaveBeenCalled();

      if (scope === 'owner') {
        invalidateClaudeBillingPayerState(ownerKey);
      } else {
        invalidateAllClaudeBillingPayerState();
      }
      await expect(staleHit).resolves.toEqual(fresh);
      expect(loadHit).toHaveBeenCalledTimes(1);

      staleTag.resolve(JSON.stringify(['marker-1', null]));
      missTagGate.resolve();
      await expect(miss).resolves.toMatchObject({ user_profile_id: 'uprof_stale' });
    }
  );

  it('drops a stale write from a read started before owner invalidation', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    const staleRead = getClaudeBillingPayerState(owner);
    await Promise.resolve();
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
    pending.resolve(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    await expect(staleRead).resolves.toMatchObject({ status: 'connected' });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'removed',
    });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('drops a stale write from a read started before invalidation', async () => {
    const pending = deferred<ClaudeBillingGrantedConnection | null>();
    granted
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    const staleRead = getClaudeBillingPayerState(owner);
    await Promise.resolve();
    invalidateAllClaudeBillingPayerState();
    pending.resolve(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    await expect(staleRead).resolves.toMatchObject({ status: 'connected' });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({
      status: 'removed',
    });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('answers the grant owner and grant writer, with connected_at as an ISO timestamp', async () => {
    granted.mockResolvedValue(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'sharer' })
    );
    await expect(getClaudeBillingPayerState(owner)).resolves.toEqual({
      status: 'connected',
      user_profile_id: 'uprof_owner',
      connected_at: '2026-01-01T00:00:00.000Z',
      kilo_user_id: 'owner',
      organization_id: null,
      created_by: 'sharer',
      has_refusal: false,
    });
  });

  it('reports whether the connection carries a recorded refusal', async () => {
    granted
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { last_refusal_code: 'permission_error' }
        )
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { last_refusal_at: '2026-01-02T00:00:00Z' }
        )
      );
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({ has_refusal: true });
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({ has_refusal: true });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('propagates the projected connector for an organization owner', async () => {
    granted.mockResolvedValue(
      grantedTo(
        { kilo_user_id: null, organization_id: ORGANIZATION_ID, created_by: 'owner' },
        { user_profile_id: 'uprof_org' },
        { kind: 'gone' }
      )
    );
    await expect(
      getClaudeBillingPayerState({ kind: 'organization', organizationId: ORGANIZATION_ID })
    ).resolves.toMatchObject({ user_profile_id: 'uprof_org', connector: { kind: 'gone' } });
  });

  it('answers null when the owner holds no connection', async () => {
    granted.mockResolvedValue(null);
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
  });

  it('rejects a failed read instead of answering no connection', async () => {
    granted.mockRejectedValue(new Error('replica unavailable'));
    await expect(getClaudeBillingPayerState(owner)).rejects.toThrow('replica unavailable');
  });

  it.each([
    ['another person', { kilo_user_id: 'other-person', organization_id: null }],
    ['an organization', { kilo_user_id: null, organization_id: ORGANIZATION_ID }],
    ['a person in an organization', { kilo_user_id: 'owner', organization_id: ORGANIZATION_ID }],
  ])('does not answer a personal owner with a grant to %s', async (_label, columns) => {
    granted.mockResolvedValue(grantedTo({ ...columns, created_by: 'owner' }));
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
  });

  it('answers an organization owner whose id differs only in case', async () => {
    granted.mockResolvedValue(
      grantedTo(
        { kilo_user_id: null, organization_id: ORGANIZATION_ID, created_by: 'owner' },
        { user_profile_id: 'uprof_org' }
      )
    );
    await expect(
      getClaudeBillingPayerState({
        kind: 'organization',
        organizationId: ORGANIZATION_ID.toUpperCase(),
      })
    ).resolves.toMatchObject({ user_profile_id: 'uprof_org', organization_id: ORGANIZATION_ID });
  });

  it.each([
    ['another organization', { kilo_user_id: null, organization_id: OTHER_ORGANIZATION_ID }],
    ['a person', { kilo_user_id: 'owner', organization_id: null }],
    ['a person in the organization', { kilo_user_id: 'owner', organization_id: ORGANIZATION_ID }],
  ])('does not answer an organization owner with a grant to %s', async (_label, columns) => {
    granted.mockResolvedValue(grantedTo({ ...columns, created_by: 'owner' }));
    await expect(
      getClaudeBillingPayerState({ kind: 'organization', organizationId: ORGANIZATION_ID })
    ).resolves.toBeNull();
  });
});
