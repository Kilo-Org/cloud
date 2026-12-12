/**
 * Admitted personal commit-signing attempts per logical sandbox per UTC day.
 * One record bounds the whole sandbox; it is not a per-user cap across sandboxes.
 */
export const GIT_SIGN_ATTEMPTS_PER_UTC_DAY = 1_000;

/** The single durable record: `{ utcDay: 'YYYY-MM-DD', count: number }`. */
export const GIT_SIGN_QUOTA_KEY = 'git_sign_quota';

export type GitSignQuota = { utcDay: string; count: number };

/** The synchronous KV surface the quota needs; read and write run in one turn. */
export type GitSignQuotaStorage = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
};

export function utcDayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function parseQuota(value: unknown): GitSignQuota | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const utcDay = record.utcDay;
  const count = record.count;
  if (typeof utcDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) return null;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
  return { utcDay, count };
}

/**
 * Admits one attempt and records it. Call it inside the Durable Object's serial
 * queue so the check and the increment cannot interleave. A new UTC day starts
 * at one; an unreadable record is replaced rather than trusted.
 */
export function admitGitSigningAttempt(
  storage: GitSignQuotaStorage,
  now: number,
  limit = GIT_SIGN_ATTEMPTS_PER_UTC_DAY
): boolean {
  const utcDay = utcDayOf(now);
  const stored = parseQuota(storage.get<unknown>(GIT_SIGN_QUOTA_KEY));
  const count = stored?.utcDay === utcDay ? stored.count : 0;
  if (count >= limit) return false;
  storage.put(GIT_SIGN_QUOTA_KEY, { utcDay, count: count + 1 });
  return true;
}
