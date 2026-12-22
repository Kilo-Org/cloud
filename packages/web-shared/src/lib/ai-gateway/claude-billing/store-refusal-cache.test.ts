jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const db = {
    update: jest.fn(),
    select: jest.fn(),
  };
  return { db, readDb: db };
});

import { beforeEach, describe, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { ClaudeBillingOwner } from './owner';
import { clearClaudeBillingRefusal, recordClaudeBillingRefusal } from './store';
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
};

type PayerIdentity = {
  id: string;
  kilo_user_id: string | null;
  organization_id: string | null;
};

const mockDb = db as unknown as MockDb;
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

describe('Claude billing refusal cache invalidation', () => {
  beforeEach(() => {
    mockDb.update.mockReset();
    mockDb.select.mockReset();
    resetClaudeBillingPayerStateCacheForTest();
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
  });

  it('keeps cached entries when a repeated refusal leaves has_refusal unchanged', async () => {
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
  });

  it('invalidates all cached state when resolving the payer grants fails', async () => {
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
});
