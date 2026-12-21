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
  claudeBillingByokEligibilityOwnerKey,
  invalidateClaudeBillingByokEligibility,
  resetClaudeBillingByokEligibilityCacheForTest,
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

  it('caches active and inactive eligibility across repeated reads until invalidated', async () => {
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toMatchObject({
      kind: 'active',
    });
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toMatchObject({
      kind: 'active',
    });
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);

    invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toEqual({
      kind: 'inactive',
    });
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toEqual({
      kind: 'inactive',
    });
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(2);
  });

  it('shares one cache entry for organization owners that differ only in case', async () => {
    const upper = { kind: 'organization', organizationId: 'ORG-1' } as const;
    const lower = { kind: 'organization', organizationId: 'org-1' } as const;

    await prepareClaudeBillingByokEligibility(upper);
    await prepareClaudeBillingByokEligibility(lower);

    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
  });

  it('does not cache a database error', async () => {
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValue(granted(connection(ClaudeBillingConnectionStatus.Connected)));

    await expect(prepareClaudeBillingByokEligibility(owner)).rejects.toThrow(
      'database unavailable'
    );
    await expect(prepareClaudeBillingByokEligibility(owner)).resolves.toMatchObject({
      kind: 'active',
    });
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(2);
  });

  it('discards an in-flight read that a mutation invalidated', async () => {
    const pendingRead = Promise.withResolvers<ClaudeBillingGrantedConnection | null>();
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockReturnValueOnce(pendingRead.promise)
      .mockResolvedValue(granted(connection(ClaudeBillingConnectionStatus.Connected)));

    const pending = prepareClaudeBillingByokEligibility(owner);
    invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
    pendingRead.resolve(granted(connection(ClaudeBillingConnectionStatus.Connected)));
    await pending;

    await prepareClaudeBillingByokEligibility(owner);
    expect(getGrantedClaudeBillingConnection).toHaveBeenCalledTimes(2);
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
