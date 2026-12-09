import { describe, expect, it } from 'vitest';
import {
  GIT_SIGN_ATTEMPTS_PER_UTC_DAY,
  GIT_SIGN_QUOTA_KEY,
  admitGitSigningAttempt,
  utcDayOf,
  type GitSignQuota,
  type GitSignQuotaStorage,
} from './git-sign-quota.js';

function memoryStorage(initial?: unknown): GitSignQuotaStorage & { value: unknown } {
  const store = new Map<string, unknown>();
  if (initial !== undefined) store.set(GIT_SIGN_QUOTA_KEY, initial);
  return {
    get value() {
      return store.get(GIT_SIGN_QUOTA_KEY);
    },
    set value(next: unknown) {
      store.set(GIT_SIGN_QUOTA_KEY, next);
    },
    get<T>(key: string): T | undefined {
      return store.get(key) as T | undefined;
    },
    put(key: string, value: unknown): void {
      store.set(key, value);
    },
  };
}

const day = Date.UTC(2026, 11, 8, 12, 0, 0);

describe('personal commit signing daily quota', () => {
  it('admits the first attempt and records one durable entry', () => {
    const storage = memoryStorage();
    expect(admitGitSigningAttempt(storage, day, 3)).toBe(true);
    expect(storage.value).toEqual({ utcDay: utcDayOf(day), count: 1 });
  });

  it('admits exactly the cap and refuses every later attempt', () => {
    const cap = 5;
    const storage = memoryStorage();
    const results = Array.from({ length: 7 }, () => admitGitSigningAttempt(storage, day, cap));
    expect(results.filter(Boolean)).toHaveLength(cap);
    expect(results.slice(cap)).toEqual([false, false]);
    expect(storage.value).toEqual({ utcDay: utcDayOf(day), count: cap });
  });

  it('starts a new day at one and keeps one record', () => {
    const storage = memoryStorage({ utcDay: utcDayOf(day), count: 1_000 } satisfies GitSignQuota);
    const nextDay = day + 24 * 60 * 60 * 1000;
    expect(admitGitSigningAttempt(storage, nextDay)).toBe(true);
    expect(storage.value).toEqual({ utcDay: utcDayOf(nextDay), count: 1 });
  });

  it('uses the default cap', () => {
    const storage = memoryStorage({
      utcDay: utcDayOf(day),
      count: GIT_SIGN_ATTEMPTS_PER_UTC_DAY - 1,
    } satisfies GitSignQuota);
    expect(admitGitSigningAttempt(storage, day)).toBe(true);
    expect(admitGitSigningAttempt(storage, day)).toBe(false);
  });

  it('replaces an unreadable record instead of trusting it', () => {
    for (const value of [
      { utcDay: 'yesterday', count: 1 },
      { count: 3 },
      'garbage',
      { utcDay: utcDayOf(day), count: -1 },
    ]) {
      const storage = memoryStorage(value);
      expect(admitGitSigningAttempt(storage, day, 10)).toBe(true);
      expect(storage.value).toEqual({ utcDay: utcDayOf(day), count: 1 });
    }
  });
});
