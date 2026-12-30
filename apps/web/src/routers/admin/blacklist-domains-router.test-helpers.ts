import { expect } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { blacklisted_domains, blacklisted_domains_settings } from '@kilocode/db';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { sql } from 'drizzle-orm';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { invalidateEmailHostCountsCache } from '@/lib/abuse/blacklist-domain-stats';
import { adminBlacklistDomainsRouter } from './blacklist-domains-router';
import { backfillBlockBlacklistedDomainsBatch } from '@/lib/abuse/block-blacklisted-domains';
import {
  BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY,
  LEGACY_BLACKLIST_DOMAINS_REDIS_KEY,
  LEGACY_BLACKLIST_DOMAINS_UPDATED_AT_REDIS_KEY,
} from '@kilocode/web-shared/lib/redis-keys';
import { clearEmailBlacklistCache } from '@kilocode/web-shared/lib/blacklist-domains-config';
import type { User } from '@kilocode/db/schema';

export const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ blacklistDomains: adminBlacklistDomainsRouter }),
});

const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

type BackfillBatch = typeof backfillBlockBlacklistedDomainsBatch;

const actualBackfillModule = jest.requireActual<{
  backfillBlockBlacklistedDomainsBatch: BackfillBatch;
}>('@/lib/abuse/block-blacklisted-domains');
export const mockedBackfill = jest.mocked(backfillBlockBlacklistedDomainsBatch);
export const mockedRedisGet = jest.mocked(redisClient.get);
export const mockedRedisSet = jest.mocked(redisClient.set);
export const mockedRedisDel = jest.mocked(redisClient.del);
export const mockedRedisEval = jest.mocked(redisClient.eval);
export const mockedCaptureException = jest.mocked(captureException);
export const redisValues = new Map<string, string>();
export const redisTtls = new Map<string, number>();

export const saveFailureMessage = 'Blacklist save failed. Reload the list before retrying.';
export const conflictMessage = 'Blacklist changed. Reload the list before saving.';
export const unusedVersion = '0'.repeat(64);

export type StoredSettings = {
  blocked_signup_tlds?: string[];
  updated_at: string | null;
  updated_by: string | null;
  updated_by_email: string | null;
};

export const previousSettings: StoredSettings = {
  blocked_signup_tlds: ['asia'],
  updated_at: '2026-01-01T00:00:00.000Z',
  updated_by: 'previous-admin',
  updated_by_email: 'previous-admin@example.com',
};

export function storeSettings(settings: StoredSettings): string {
  const raw = JSON.stringify(settings);
  redisValues.set(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY, raw);
  return raw;
}

export function storeLegacyBlob(raw: string): void {
  redisValues.set(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY, raw);
  redisValues.set(LEGACY_BLACKLIST_DOMAINS_UPDATED_AT_REDIS_KEY, '1767225600000');
}

export async function insertSettings(
  settings: typeof previousSettings = previousSettings
): Promise<void> {
  await db.insert(blacklisted_domains_settings).values({
    ...settings,
    blocked_signup_tlds: settings.blocked_signup_tlds ?? [],
    updated_at: settings.updated_at ?? new Date().toISOString(),
  });
}

export function settingsFields(settings: StoredSettings): StoredSettings {
  return {
    blocked_signup_tlds: settings.blocked_signup_tlds,
    updated_at: settings.updated_at,
    updated_by: settings.updated_by,
    updated_by_email: settings.updated_by_email,
  };
}

export async function insertBlacklistedDomains(domains: string[]): Promise<void> {
  await db.insert(blacklisted_domains).values(domains.map(domain => ({ domain })));
}

export async function tableDomains(): Promise<string[]> {
  const rows = await db.select().from(blacklisted_domains).orderBy(blacklisted_domains.domain);
  return rows.map(row => row.domain);
}

export async function tableSettings() {
  const rows = await db.select().from(blacklisted_domains_settings);
  return rows.map(({ updated_at, ...settings }) => ({
    ...settings,
    updated_at: new Date(updated_at).toISOString(),
  }));
}

// Polls pg_locks until one transaction holds the blacklist lock and another waits for it.
export async function waitForBlockedLock(
  waitingMode: 'ShareLock' | 'ExclusiveLock'
): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await db.execute<{ mode: string; granted: boolean }>(sql`
      SELECT mode, granted FROM pg_locks
      WHERE relation = 'public.blacklisted_domains'::regclass
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `);
    const held = rows.some(row => row.mode === 'ExclusiveLock' && row.granted);
    const waiting = rows.some(row => row.mode === waitingMode && !row.granted);
    if (held && waiting) return true;
  }
  return false;
}

// Wait for a specific transaction to block or be blocked, without relying on timing alone.
export async function waitForTransactionLock(
  pid: number,
  role: 'blocker' | 'waiter'
): Promise<boolean> {
  const condition =
    role === 'blocker'
      ? sql`${pid} = ANY(pg_blocking_pids(pid))`
      : sql`pid = ${pid} AND cardinality(pg_blocking_pids(pid)) > 0`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await db.execute<{ blocked: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${condition}) AS blocked
    `);
    if (rows[0]?.blocked) return true;
  }
  return false;
}

// Pause a save inside the settings write while it still holds its table and actor locks.
export async function blockSettingsWrite() {
  await db.execute(sql`
    CREATE FUNCTION public.pause_blacklist_settings() RETURNS trigger AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(781203);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER pause_blacklist_settings
      BEFORE INSERT OR UPDATE ON public.blacklisted_domains_settings
      FOR EACH ROW EXECUTE FUNCTION public.pause_blacklist_settings();
  `);
  const ready = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const blocker = db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(781203)`);
    const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    if (!rows[0]) throw new Error('Missing blocker PID');
    ready.resolve(rows[0].pid);
    await release.promise;
  });
  const pid = await Promise.race([
    ready.promise,
    blocker.then(() => {
      throw new Error('Blocker finished without holding the advisory lock');
    }),
  ]);
  return {
    pid,
    release: () => release.resolve(),
    async cleanup() {
      release.resolve();
      await blocker;
      await db.execute(sql`
        DROP TRIGGER pause_blacklist_settings ON public.blacklisted_domains_settings;
        DROP FUNCTION public.pause_blacklist_settings();
      `);
    },
  };
}

export let admin: User;

export async function setupBlacklistTestEnv(): Promise<void> {
  await cleanupDbForTest();
  invalidateEmailHostCountsCache();
  clearEmailBlacklistCache();
  redisValues.clear();
  redisTtls.clear();
  mockedRedisGet.mockReset();
  mockedRedisGet.mockImplementation(async <T>(key: string) => {
    return (redisValues.get(key) ?? null) as T | null;
  });
  mockedRedisSet.mockReset();
  mockedRedisSet.mockImplementation(async (key: string, value: unknown, opts?: object) => {
    if (opts && 'nx' in opts && opts.nx && redisValues.has(key)) return null;
    redisValues.set(key, String(value));
    return 'OK';
  });
  mockedRedisDel.mockReset();
  mockedRedisDel.mockImplementation(async (...keys: string[]) => {
    return keys.filter(key => redisValues.delete(key)).length;
  });
  mockedRedisEval.mockReset();
  mockedRedisEval.mockImplementation(async (script, keys, args) => {
    // Fail on a changed script rather than blindly modeling the intended behavior.
    expect(script).toMatch(/redis\.call\(['"]PTTL['"],\s*KEYS\[1\]\)\s*==\s*-1/);
    expect(script).toMatch(/redis\.call\(['"]DEL['"],\s*KEYS\[1\]\)/);
    expect(keys).toEqual([BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY]);
    expect(args).toEqual([]);
    const key = keys[0];
    if (!key || !redisValues.has(key) || (redisTtls.get(key) ?? -1) !== -1) return 0;
    redisValues.delete(key);
    return 1;
  });
  mockedCaptureException.mockReset();
  mockedBackfill.mockReset();
  mockedBackfill.mockImplementation(actualBackfillModule.backfillBlockBlacklistedDomainsBatch);
  admin = await insertTestUser({
    google_user_email: `admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
}
