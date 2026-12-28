jest.mock('./store', () => ({
  ...jest.requireActual('./store'),
  getGrantedClaudeBillingConnection: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getGrantedClaudeBillingConnection, type ClaudeBillingGrantedConnection } from './store';
import type { ConnectionConnector } from '../connector';
import { getClaudeBillingPayerState, type ClaudeBillingPayerState } from './payer-state';
import {
  CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS,
  claudeBillingPayerStateCacheGeneration,
  claudeBillingPayerStateOwnerKey,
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

const granted = jest.mocked(getGrantedClaudeBillingConnection);

beforeEach(() => {
  granted.mockReset();
  resetClaudeBillingPayerStateCacheForTest();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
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
    await Promise.resolve();
    expect(granted).toHaveBeenCalledTimes(1);
    pending.resolve(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'connected' });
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
