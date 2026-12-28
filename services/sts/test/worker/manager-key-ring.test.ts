import { describe, expect, it } from 'vitest';
import {
  MANAGER_KEY_CURRENT_MS,
  MANAGER_KEY_PUBLISH_AHEAD_MS,
  MANAGER_KEY_RETIRED_GRACE_MS,
} from '../../src/constants';
import {
  managerKeyRingDueAt,
  type ManagerKeyRing,
  type ManagerKeyState,
  type ManagerRingKey,
} from '../../src/tokens/manager-key-ring';

const BASE = 1_750_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function ringKey(
  state: ManagerKeyState,
  {
    kid = `${state}-key`,
    activatesAt = BASE,
    retiredAt = null,
  }: { kid?: string; activatesAt?: number; retiredAt?: number | null } = {}
): ManagerRingKey {
  return {
    kid,
    privateJwk: state === 'retired' ? null : `${kid}-private`,
    publicJwk: `${kid}-public`,
    state,
    createdAt: activatesAt,
    activatesAt,
    retiredAt,
  };
}

function ring(keys: ManagerRingKey[]): ManagerKeyRing {
  return { keys };
}

describe('managerKeyRingDueAt', () => {
  it('returns null for an empty key ring', () => {
    expect(managerKeyRingDueAt(ring([]))).toBeNull();
  });

  it('schedules the next activation when both current and next keys exist', () => {
    const current = ringKey('current');
    const next = ringKey('next', { activatesAt: BASE + MANAGER_KEY_CURRENT_MS });
    const publishAt = BASE + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;

    expect(publishAt).toBeLessThan(next.activatesAt);
    expect(managerKeyRingDueAt(ring([current, next]))).toBe(next.activatesAt);
  });

  it('schedules the sole transition for single-state rings', () => {
    expect(managerKeyRingDueAt(ring([ringKey('next', { activatesAt: BASE + 123 })]))).toBe(
      BASE + 123
    );
    expect(managerKeyRingDueAt(ring([ringKey('current')]))).toBe(
      BASE + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS
    );
    expect(
      managerKeyRingDueAt(ring([ringKey('retired', { activatesAt: BASE, retiredAt: BASE + 50 })]))
    ).toBe(BASE + 50 + MANAGER_KEY_RETIRED_GRACE_MS);
  });

  it('selects earliest retired removal in any order with a null retiredAt fallback', () => {
    const later = ringKey('retired', {
      kid: 'later',
      activatesAt: BASE,
      retiredAt: BASE + 9_000,
    });
    const fallbackEarliest = ringKey('retired', {
      kid: 'fallback-earliest',
      activatesAt: BASE + 100,
      retiredAt: null,
    });
    const middle = ringKey('retired', {
      kid: 'middle',
      activatesAt: BASE,
      retiredAt: BASE + 5_000,
    });

    expect(managerKeyRingDueAt(ring([later, fallbackEarliest, middle]))).toBe(
      BASE + 100 + MANAGER_KEY_RETIRED_GRACE_MS
    );
  });

  it('returns the earliest deadline when retired keys compete with next activation', () => {
    const next = ringKey('next', { kid: 'next', activatesAt: BASE + DAY_MS });
    const later = ringKey('retired', {
      kid: 'later',
      activatesAt: BASE,
      retiredAt: BASE + 2 * DAY_MS,
    });
    const earlier = ringKey('retired', {
      kid: 'earlier',
      activatesAt: BASE,
      retiredAt: BASE + 5_000,
    });

    expect(managerKeyRingDueAt(ring([later, next, earlier]))).toBe(
      BASE + 5_000 + MANAGER_KEY_RETIRED_GRACE_MS
    );
    expect(managerKeyRingDueAt(ring([later, next]))).toBe(next.activatesAt);
  });

  it('returns the earliest deadline when retired keys compete with current publish-ahead', () => {
    const current = ringKey('current');
    const publishAt = BASE + MANAGER_KEY_CURRENT_MS - MANAGER_KEY_PUBLISH_AHEAD_MS;
    const retiredSoon = ringKey('retired', {
      kid: 'retired-soon',
      activatesAt: BASE,
      retiredAt: BASE,
    });
    const retiredMuchLater = ringKey('retired', {
      kid: 'retired-much-later',
      activatesAt: BASE,
      retiredAt: BASE + 40 * DAY_MS,
    });

    expect(managerKeyRingDueAt(ring([current, retiredSoon]))).toBe(
      BASE + MANAGER_KEY_RETIRED_GRACE_MS
    );
    expect(managerKeyRingDueAt(ring([current, retiredMuchLater]))).toBe(publishAt);
  });
});
