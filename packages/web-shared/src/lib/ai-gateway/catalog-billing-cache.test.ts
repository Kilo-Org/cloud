import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ClaudeBillingOwner } from './claude-billing/owner';
import type { OpenAiChatGptOwner } from './openai-chatgpt/store';
import {
  CATALOG_BILLING_CACHE_MAX_ENTRIES,
  CATALOG_BILLING_CACHE_TTL_MS,
  clearClaudeBillingByokAvailabilityCache,
  clearOpenAiChatGptByokAvailabilityCache,
  getCachedClaudeBillingByokAvailability,
  getCachedOpenAiChatGptByokAvailability,
  invalidateClaudeBillingByokAvailability,
  invalidateOpenAiChatGptByokAvailability,
} from './catalog-billing-cache';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_OWNER: OpenAiChatGptOwner = { kiloUserId: 'user-1', organizationId: null };
const ORG_OWNER: OpenAiChatGptOwner = {
  kiloUserId: 'user-1',
  organizationId: ORG_ID,
};
const CLAUDE_PERSONAL_OWNER: ClaudeBillingOwner = { kind: 'personal', kiloUserId: 'user-1' };
const CLAUDE_ORG_OWNER: ClaudeBillingOwner = {
  kind: 'organization',
  organizationId: ORG_ID,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  clearOpenAiChatGptByokAvailabilityCache();
  clearClaudeBillingByokAvailabilityCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getCachedOpenAiChatGptByokAvailability', () => {
  it('caches a per-owner boolean and deduplicates concurrent loads', async () => {
    const load = deferred<boolean | null>();
    const loader = jest.fn(() => load.promise);

    const first = getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader);
    const second = getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader);

    expect(loader).toHaveBeenCalledTimes(1);
    load.resolve(true);

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    await expect(getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader)).resolves.toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('expires entries after the bounded TTL', async () => {
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const loader = jest.fn(async () => true);

    await expect(getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader)).resolves.toBe(true);
    now += CATALOG_BILLING_CACHE_TTL_MS - 1;
    await expect(getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader)).resolves.toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader)).resolves.toBe(true);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used owner at the entry limit', async () => {
    const loadCounts = new Map<number, number>();
    const owners: OpenAiChatGptOwner[] = Array.from(
      { length: CATALOG_BILLING_CACHE_MAX_ENTRIES + 1 },
      (_, index) => ({ kiloUserId: `user-${index}`, organizationId: null })
    );
    const loaderFor = (index: number) => async () => {
      loadCounts.set(index, (loadCounts.get(index) ?? 0) + 1);
      return true;
    };

    for (let i = 0; i < CATALOG_BILLING_CACHE_MAX_ENTRIES; i++) {
      await getCachedOpenAiChatGptByokAvailability(owners[i], loaderFor(i));
    }
    // Touch the oldest entry so the next-oldest is evicted instead.
    await getCachedOpenAiChatGptByokAvailability(owners[0], loaderFor(0));
    await getCachedOpenAiChatGptByokAvailability(
      owners[CATALOG_BILLING_CACHE_MAX_ENTRIES],
      loaderFor(CATALOG_BILLING_CACHE_MAX_ENTRIES)
    );

    await getCachedOpenAiChatGptByokAvailability(owners[0], loaderFor(0));
    expect(loadCounts.get(0)).toBe(1);
    await getCachedOpenAiChatGptByokAvailability(owners[1], loaderFor(1));
    expect(loadCounts.get(1)).toBe(2);
  });

  it('never caches transient null or rejected loads', async () => {
    const nullLoader = jest.fn(async () => null);
    await expect(
      getCachedOpenAiChatGptByokAvailability(USER_OWNER, nullLoader)
    ).resolves.toBeNull();
    await expect(
      getCachedOpenAiChatGptByokAvailability(USER_OWNER, nullLoader)
    ).resolves.toBeNull();
    expect(nullLoader).toHaveBeenCalledTimes(2);

    let attempts = 0;
    const dbFailure = new Error('connection timeout');
    const flakyLoader = jest.fn(async () => {
      attempts++;
      if (attempts === 1) throw dbFailure;
      return true;
    });
    await expect(getCachedOpenAiChatGptByokAvailability(ORG_OWNER, flakyLoader)).rejects.toBe(
      dbFailure
    );
    await expect(getCachedOpenAiChatGptByokAvailability(ORG_OWNER, flakyLoader)).resolves.toBe(
      true
    );
    expect(flakyLoader).toHaveBeenCalledTimes(2);
  });

  it('cannot repopulate an entry invalidated while its load is in flight', async () => {
    const load = deferred<boolean | null>();
    let calls = 0;
    const loader = jest.fn(() => {
      calls++;
      return load.promise;
    });

    const first = getCachedOpenAiChatGptByokAvailability(USER_OWNER, loader);
    invalidateOpenAiChatGptByokAvailability(USER_OWNER);
    load.resolve(true);
    await expect(first).resolves.toBe(true);

    const next = jest.fn(async () => false);
    await expect(getCachedOpenAiChatGptByokAvailability(USER_OWNER, next)).resolves.toBe(false);
    expect(calls).toBe(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('normalizes organization keys case-insensitively', async () => {
    const upper: OpenAiChatGptOwner = {
      kiloUserId: 'user-1',
      organizationId: ORG_ID.toUpperCase(),
    };
    const lowerLoader = jest.fn(async () => true);
    const upperLoader = jest.fn(async () => false);

    await expect(getCachedOpenAiChatGptByokAvailability(upper, upperLoader)).resolves.toBe(false);
    await expect(getCachedOpenAiChatGptByokAvailability(ORG_OWNER, lowerLoader)).resolves.toBe(
      false
    );
    expect(lowerLoader).not.toHaveBeenCalled();

    invalidateOpenAiChatGptByokAvailability(ORG_OWNER);
    await expect(getCachedOpenAiChatGptByokAvailability(upper, upperLoader)).resolves.toBe(false);
    expect(upperLoader).toHaveBeenCalledTimes(2);
  });
});

describe('getCachedClaudeBillingByokAvailability', () => {
  it('caches per owner and clears only the invalidated owner', async () => {
    const personalLoader = jest.fn(async () => true);
    const orgLoader = jest.fn(async () => true);

    await expect(
      getCachedClaudeBillingByokAvailability(CLAUDE_PERSONAL_OWNER, personalLoader)
    ).resolves.toBe(true);
    await expect(getCachedClaudeBillingByokAvailability(CLAUDE_ORG_OWNER, orgLoader)).resolves.toBe(
      true
    );
    expect(personalLoader).toHaveBeenCalledTimes(1);
    expect(orgLoader).toHaveBeenCalledTimes(1);

    invalidateClaudeBillingByokAvailability(CLAUDE_PERSONAL_OWNER);
    await expect(
      getCachedClaudeBillingByokAvailability(CLAUDE_PERSONAL_OWNER, personalLoader)
    ).resolves.toBe(true);
    await expect(getCachedClaudeBillingByokAvailability(CLAUDE_ORG_OWNER, orgLoader)).resolves.toBe(
      true
    );
    expect(personalLoader).toHaveBeenCalledTimes(2);
    expect(orgLoader).toHaveBeenCalledTimes(1);
  });

  it('normalizes organization keys and clears every owner', async () => {
    const upper: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: ORG_ID.toUpperCase(),
    };
    const loader = jest.fn(async () => true);
    await getCachedClaudeBillingByokAvailability(upper, loader);
    await getCachedClaudeBillingByokAvailability(CLAUDE_ORG_OWNER, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    clearClaudeBillingByokAvailabilityCache();
    await getCachedClaudeBillingByokAvailability(CLAUDE_ORG_OWNER, loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
