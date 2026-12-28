jest.mock('./store', () => ({ getGrantedClaudeBillingConnection: jest.fn() }));
jest.mock('./operator', () => ({ isClaudeOperatorConfigured: jest.fn() }));
jest.mock('./routing', () => ({
  resolveClaudeBillingModel: jest.fn(async (id: string) => {
    const trimmed = id.trim();
    const isClaudeCandidate =
      (trimmed.startsWith('~') || /^anthropic\//i.test(trimmed)) && trimmed.includes('claude');
    return isClaudeCandidate && !trimmed.startsWith('~openai/') ? trimmed : null;
  }),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { getGrantedClaudeBillingConnection, type ClaudeBillingGrantedConnection } from './store';
import { isClaudeOperatorConfigured } from './operator';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { resolveClaudeBillingModel } from './routing';
import { prepareClaudeBillingByokEligibility, tagClaudeBillingByokModels } from './byok-models';
import {
  CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
  claudeBillingByokEligibilityCacheGeneration,
  claudeBillingByokEligibilityOwnerKey,
  invalidateClaudeBillingByokEligibility,
  readClaudeBillingByokEligibilityCache,
  resetClaudeBillingByokEligibilityCacheForTest,
  writeClaudeBillingByokEligibilityCache,
} from './byok-eligibility-cache';

const owner = { kind: 'personal', kiloUserId: 'user-1' } as const;
const models = [
  { id: 'anthropic/claude-sonnet-4.6', isFree: true },
  { id: 'openai/gpt-5', isFree: true },
  { id: 'anthropic/claude-opus-4.6', hasUserByokAvailable: true },
];

function connection(status: ClaudeBillingConnectionStatus) {
  return { status } as ClaudeBillingConnectionRow;
}

/** A stored row whose grant gives it to the same scope, so both views agree. */
function granted(row: ClaudeBillingConnectionRow | null): ClaudeBillingGrantedConnection | null {
  return row
    ? {
        connection: row,
        grant: {
          kilo_user_id: row.kilo_user_id,
          organization_id: row.organization_id,
          created_by: row.created_by,
        },
      }
    : null;
}

describe('prepareClaudeBillingByokEligibility', () => {
  beforeEach(() => {
    resetClaudeBillingByokEligibilityCacheForTest();
    jest.mocked(isClaudeOperatorConfigured).mockReset().mockReturnValue(true);
    jest.mocked(resolveClaudeBillingModel).mockClear();
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockReset()
      .mockResolvedValue(granted(connection(ClaudeBillingConnectionStatus.Connected)));
  });

  it('is inactive without the operator or a connected link', async () => {
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(false);
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toEqual({
      kind: 'inactive',
    });
    expect(getGrantedClaudeBillingConnection).not.toHaveBeenCalled();

    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(true);
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toEqual({
      kind: 'inactive',
    });
  });

  it('tags served models from one prepared connection read', async () => {
    const eligibility = await prepareClaudeBillingByokEligibility(owner);
    expect(eligibility.kind).toBe('active');
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);

    if (eligibility.kind !== 'active') throw new Error('expected active eligibility');
    await expect(
      eligibility.tagModels([{ id: 'anthropic/claude-sonnet-4.6', isFree: true }])
    ).resolves.toEqual([
      { id: 'anthropic/claude-sonnet-4.6', hasUserByokAvailable: true, isFree: false },
    ]);
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
  });

  it('reuses cached eligibility for repeated catalog requests by the same owner', async () => {
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toMatchObject({
      kind: 'active',
    });
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toMatchObject({
      kind: 'active',
    });
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent misses for the same owner into one connection read', async () => {
    let resolveRead!: (value: ClaudeBillingGrantedConnection | null) => void;
    const pending = new Promise<ClaudeBillingGrantedConnection | null>(resolve => {
      resolveRead = resolve;
    });
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockReturnValueOnce(pending as ReturnType<typeof getGrantedClaudeBillingConnection>);

    const first = prepareClaudeBillingByokEligibility(owner);
    const second = prepareClaudeBillingByokEligibility(owner);
    resolveRead(granted(connection(ClaudeBillingConnectionStatus.Connected)));

    await expect(first).resolves.toMatchObject({ kind: 'active' });
    await expect(second).resolves.toMatchObject({ kind: 'active' });
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
  });

  it('does not cache a rejected read and allows the next call to retry', async () => {
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockRejectedValueOnce(new Error('replica read failed'))
      .mockResolvedValueOnce(granted(connection(ClaudeBillingConnectionStatus.Connected)));

    await expect(prepareClaudeBillingByokEligibility(owner)).rejects.toThrow('replica read failed');
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toMatchObject({
      kind: 'active',
    });
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(2);
  });

  it('reads the connection again after the owner is invalidated', async () => {
    await prepareClaudeBillingByokEligibility(owner);
    invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
    await prepareClaudeBillingByokEligibility(owner);
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(2);
  });

  it('does not write a stale result when a mutation invalidates an in-flight read', async () => {
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => {
      markReadStarted = resolve;
    });
    let resolveRead!: (value: ClaudeBillingGrantedConnection | null) => void;
    const pendingRead = new Promise<ClaudeBillingGrantedConnection | null>(resolve => {
      resolveRead = resolve;
    });
    jest.mocked(getGrantedClaudeBillingConnection).mockImplementationOnce(async () => {
      markReadStarted();
      return await pendingRead;
    });

    const inFlight = prepareClaudeBillingByokEligibility(owner);
    await readStarted;
    invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
    resolveRead(granted(connection(ClaudeBillingConnectionStatus.Connected)));
    await expect(inFlight).resolves.toMatchObject({ kind: 'active' });
    expect(
      readClaudeBillingByokEligibilityCache(claudeBillingByokEligibilityOwnerKey(owner))
    ).toBeNull();

    await prepareClaudeBillingByokEligibility(owner);
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(2);
  });

  it('shares cached eligibility across organization id casing', async () => {
    const upper = { kind: 'organization', organizationId: 'ORG-ABC' } as const;
    const lower = { kind: 'organization', organizationId: 'org-abc' } as const;
    expect(claudeBillingByokEligibilityOwnerKey(upper)).toBe('org:org-abc');
    expect(claudeBillingByokEligibilityOwnerKey(lower)).toBe('org:org-abc');

    await prepareClaudeBillingByokEligibility(upper);
    await prepareClaudeBillingByokEligibility(lower);
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
  });
});

describe('tagClaudeBillingByokModels', () => {
  beforeEach(() => {
    resetClaudeBillingByokEligibilityCacheForTest();
    jest.mocked(isClaudeOperatorConfigured).mockReset().mockReturnValue(true);
    jest.mocked(resolveClaudeBillingModel).mockClear();
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockReset()
      .mockResolvedValue(granted(connection(ClaudeBillingConnectionStatus.Connected)));
  });

  it('tags only the Claude models a connected link serves, and never as free', async () => {
    await expect(tagClaudeBillingByokModels(owner, models)).resolves.toEqual([
      { id: 'anthropic/claude-sonnet-4.6', hasUserByokAvailable: true, isFree: false },
      { id: 'openai/gpt-5', isFree: true },
      { id: 'anthropic/claude-opus-4.6', hasUserByokAvailable: true, isFree: false },
    ]);
    const [calledOwner, fromDb] = jest.mocked(getGrantedClaudeBillingConnection).mock.calls[0];
    expect(calledOwner).toEqual(owner);
    expect(fromDb).toBe(readDb);
  });

  it.each([
    ClaudeBillingConnectionStatus.BillingUnavailable,
    ClaudeBillingConnectionStatus.Removed,
  ])('leaves the list unchanged for a %s link', async status => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(granted(connection(status)));
    await expect(tagClaudeBillingByokModels(owner, models)).resolves.toBe(models);
  });

  it('leaves the list unchanged without a link', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    await expect(tagClaudeBillingByokModels(owner, models)).resolves.toBe(models);
  });

  it('skips the lookup when Kilo cannot bill through Claude', async () => {
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(false);
    await expect(tagClaudeBillingByokModels(owner, models)).resolves.toBe(models);
    expect(getGrantedClaudeBillingConnection).not.toHaveBeenCalled();
  });

  it('resolves only unmarked Claude candidates and aliases, preserving unaffected references', async () => {
    const catalog = [
      { id: 'openai/gpt-5', isFree: true },
      { id: 'anthropic/claude-sonnet-4.6', isFree: true },
      { id: '  Anthropic/claude-opus-4.6  ' },
      { id: '~anthropic/claude-haiku-4.5' },
      { id: '~openai/gpt-5' },
      { id: 'anthropic/claude-already', hasUserByokAvailable: true, isFree: false },
      { id: 'anthropic/claude-partial', hasUserByokAvailable: true, isFree: true },
    ];

    const result = await tagClaudeBillingByokModels(owner, catalog);

    expect(jest.mocked(resolveClaudeBillingModel).mock.calls.map(([id]) => id)).toEqual([
      'anthropic/claude-sonnet-4.6',
      '  Anthropic/claude-opus-4.6  ',
      '~anthropic/claude-haiku-4.5',
      '~openai/gpt-5',
    ]);
    expect(result).not.toBe(catalog);
    expect(result[0]).toBe(catalog[0]);
    expect(result[1]).toEqual({
      id: 'anthropic/claude-sonnet-4.6',
      hasUserByokAvailable: true,
      isFree: false,
    });
    expect(result[2]).toEqual({
      id: '  Anthropic/claude-opus-4.6  ',
      hasUserByokAvailable: true,
      isFree: false,
    });
    expect(result[3]).toEqual({
      id: '~anthropic/claude-haiku-4.5',
      hasUserByokAvailable: true,
      isFree: false,
    });
    expect(result[4]).toBe(catalog[4]);
    expect(result[5]).toBe(catalog[5]);
    expect(result[6]).toEqual({
      id: 'anthropic/claude-partial',
      hasUserByokAvailable: true,
      isFree: false,
    });
    expect(catalog[1]).toEqual({ id: 'anthropic/claude-sonnet-4.6', isFree: true });
  });

  it('skips the eligibility lookup when no model needs tagging or normalization', async () => {
    const catalog = [
      { id: 'openai/gpt-5', isFree: true },
      { id: 'anthropic/claude-already', hasUserByokAvailable: true, isFree: false },
    ];

    await expect(tagClaudeBillingByokModels(owner, catalog)).resolves.toBe(catalog);
    expect(getGrantedClaudeBillingConnection).not.toHaveBeenCalled();
    expect(resolveClaudeBillingModel).not.toHaveBeenCalled();
  });

  it('returns the original array when no model needs tagging or normalization', async () => {
    const catalog = [
      { id: 'openai/gpt-5', isFree: true },
      { id: '~openai/gpt-5' },
      { id: 'anthropic/claude-already', hasUserByokAvailable: true, isFree: false },
    ];

    await expect(tagClaudeBillingByokModels(owner, catalog)).resolves.toBe(catalog);
    expect(jest.mocked(resolveClaudeBillingModel).mock.calls.map(([id]) => id)).toEqual([
      '~openai/gpt-5',
    ]);
  });
});

describe('claudeBillingByokEligibilityCache', () => {
  beforeEach(() => {
    resetClaudeBillingByokEligibilityCacheForTest();
  });

  it('expires an entry after the TTL', () => {
    const key = 'user:user-1';
    writeClaudeBillingByokEligibilityCache(
      key,
      true,
      claudeBillingByokEligibilityCacheGeneration(),
      1_000
    );

    const expiresAt = 1_000 + CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS;
    expect(readClaudeBillingByokEligibilityCache(key, expiresAt - 1)).toBe(true);
    expect(readClaudeBillingByokEligibilityCache(key, expiresAt)).toBeNull();
  });

  it('bounds the cache and evicts the least recently used entry', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    const keys = Array.from(
      { length: CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES },
      (_value, index) => `owner-${index}`
    );
    for (const key of keys) {
      writeClaudeBillingByokEligibilityCache(key, true, generation, 1_000);
    }

    expect(readClaudeBillingByokEligibilityCache(keys[0], 1_000)).toBe(true);
    writeClaudeBillingByokEligibilityCache('owner-extra', true, generation, 1_000);

    expect(readClaudeBillingByokEligibilityCache(keys[0], 1_000)).toBe(true);
    expect(readClaudeBillingByokEligibilityCache(keys[1], 1_000)).toBeNull();
    expect(readClaudeBillingByokEligibilityCache('owner-extra', 1_000)).toBe(true);
  });
});
