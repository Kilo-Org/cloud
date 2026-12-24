import { describe, expect, it } from 'vitest';

import { isBlockedAccount } from './account-blocked';

describe('isBlockedAccount', () => {
  it('treats an account as blocked when either snake_case column is set', () => {
    expect(isBlockedAccount({ blocked_at: null, blocked_reason: null })).toBe(false);
    expect(isBlockedAccount({ blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null })).toBe(
      true
    );
    expect(
      isBlockedAccount({ blocked_at: new Date('2026-01-01T00:00:00.000Z'), blocked_reason: null })
    ).toBe(true);
    expect(isBlockedAccount({ blocked_at: null, blocked_reason: 'abuse' })).toBe(true);
    expect(
      isBlockedAccount({
        blocked_at: '2026-01-01T00:00:00.000Z',
        blocked_reason: 'abuse',
      })
    ).toBe(true);
  });

  it('reads camelCase account projections with the same blocked rule', () => {
    expect(isBlockedAccount({ blockedAt: null, blockedReason: null })).toBe(false);
    expect(isBlockedAccount({ blockedAt: '2026-01-01T00:00:00.000Z', blockedReason: null })).toBe(
      true
    );
    expect(isBlockedAccount({ blockedAt: null, blockedReason: 'abuse' })).toBe(true);
    expect(
      isBlockedAccount({
        blockedAt: '2026-01-01T00:00:00.000Z',
        blockedReason: 'abuse',
      })
    ).toBe(true);
  });

  it('requires a complete blocked-field pair on a projection', () => {
    // @ts-expect-error a snake_case projection must include blocked_reason too
    const snakeOnly: () => boolean = () => isBlockedAccount({ blocked_at: null });
    // @ts-expect-error a camelCase projection must include blockedReason too
    const camelOnly: () => boolean = () => isBlockedAccount({ blockedAt: null });
    expect(snakeOnly).toBeTypeOf('function');
    expect(camelOnly).toBeTypeOf('function');
  });
});
