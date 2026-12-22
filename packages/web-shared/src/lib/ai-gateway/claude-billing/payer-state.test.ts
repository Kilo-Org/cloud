jest.mock('./store', () => ({
  ...jest.requireActual('./store'),
  getGrantedClaudeBillingConnection: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getGrantedClaudeBillingConnection, type ClaudeBillingGrantedConnection } from './store';
import type { ConnectionConnector } from '../connector';
import { getClaudeBillingPayerState } from './payer-state';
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
const otherOwner = { kind: 'personal', kiloUserId: 'other' } as const;
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000003';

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
  resetClaudeBillingPayerStateCacheForTest();
  granted.mockReset();
});

describe('Claude payer state', () => {
  it('reuses a cached payer state for repeated requests, including a cached miss', async () => {
    granted.mockResolvedValueOnce(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'connected' });
    expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'connected' });
    expect(granted).toHaveBeenCalledTimes(1);
    expect(granted.mock.calls[0]?.[1]).toBe(readDb);

    granted.mockResolvedValueOnce(null);
    expect(await getClaudeBillingPayerState(otherOwner)).toBeNull();
    expect(await getClaudeBillingPayerState(otherOwner)).toBeNull();
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('shares one cache entry for organization ids differing only in case', async () => {
    granted.mockResolvedValueOnce(
      grantedTo(
        { kilo_user_id: null, organization_id: ORGANIZATION_ID, created_by: 'owner' },
        { user_profile_id: 'uprof_org' }
      )
    );
    const lower = { kind: 'organization', organizationId: ORGANIZATION_ID } as const;
    const upper = { kind: 'organization', organizationId: ORGANIZATION_ID.toUpperCase() } as const;
    await expect(getClaudeBillingPayerState(lower)).resolves.toMatchObject({
      user_profile_id: 'uprof_org',
    });
    await expect(getClaudeBillingPayerState(upper)).resolves.toMatchObject({
      user_profile_id: 'uprof_org',
    });
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent cache misses for the same owner into one replica read', async () => {
    let resolveLoad!: (value: ClaudeBillingGrantedConnection | null) => void;
    granted.mockReturnValueOnce(
      new Promise(resolve => {
        resolveLoad = resolve;
      })
    );
    const first = getClaudeBillingPayerState(owner);
    const second = getClaudeBillingPayerState(owner);
    resolveLoad(grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' }));
    const results = await Promise.all([first, second]);
    expect(results).toEqual([
      expect.objectContaining({ status: 'connected' }),
      expect.objectContaining({ status: 'connected' }),
    ]);
    expect(granted).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed read and retries on the next call', async () => {
    granted.mockRejectedValueOnce(new Error('replica unavailable'));
    await expect(getClaudeBillingPayerState(owner)).rejects.toThrow('replica unavailable');
    granted.mockResolvedValueOnce(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
    );
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({ status: 'connected' });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('expires a cached payer state after the short TTL', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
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
        );
      expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'connected' });
      now.mockReturnValue(1_000 + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS - 1);
      expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'connected' });
      expect(granted).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000 + CLAUDE_BILLING_PAYER_STATE_CACHE_TTL_MS);
      expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'removed' });
      expect(granted).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('bounds the cache and evicts the least-recently-used owner', () => {
    const generation = claudeBillingPayerStateCacheGeneration();
    for (let index = 0; index < CLAUDE_BILLING_PAYER_STATE_CACHE_MAX_ENTRIES; index += 1) {
      writeClaudeBillingPayerStateCache(`owner-${index}`, null, generation, 1_000);
    }
    expect(readClaudeBillingPayerStateCache('owner-0', 1_001)).toBeNull();
    writeClaudeBillingPayerStateCache('overflow', null, generation, 1_002);
    expect(readClaudeBillingPayerStateCache('owner-0', 1_003)).toBeNull();
    expect(readClaudeBillingPayerStateCache('owner-1', 1_003)).toBeUndefined();
    expect(readClaudeBillingPayerStateCache('overflow', 1_003)).toBeNull();
  });

  it('invalidates a cached owner', async () => {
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
    expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'connected' });
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
    expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'removed' });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('invalidates every cached owner and bumps the generation', () => {
    const generation = claudeBillingPayerStateCacheGeneration();
    writeClaudeBillingPayerStateCache('a', null, generation);
    writeClaudeBillingPayerStateCache('b', null, generation);
    invalidateAllClaudeBillingPayerState();
    expect(readClaudeBillingPayerStateCache('a')).toBeUndefined();
    expect(readClaudeBillingPayerStateCache('b')).toBeUndefined();
    expect(claudeBillingPayerStateCacheGeneration()).toBe(generation + 1);
  });

  it('discards a stale in-flight write started before an invalidation', async () => {
    let resolveFirst!: (value: ClaudeBillingGrantedConnection | null) => void;
    granted.mockReturnValueOnce(
      new Promise(resolve => {
        resolveFirst = resolve;
      })
    );
    const first = getClaudeBillingPayerState(owner);
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
    granted.mockResolvedValueOnce(
      grantedTo(
        { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
        { status: 'removed' }
      )
    );
    resolveFirst(grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' }));
    await expect(first).resolves.toMatchObject({ status: 'connected' });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({ status: 'removed' });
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
