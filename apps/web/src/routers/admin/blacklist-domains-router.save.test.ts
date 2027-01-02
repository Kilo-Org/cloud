import '@/tests/setup/mock-device-session-realtime';
jest.mock('@/lib/abuse/block-blacklisted-domains', () => {
  const actual = jest.requireActual('@/lib/abuse/block-blacklisted-domains');
  return {
    ...actual,
    backfillBlockBlacklistedDomainsBatch: jest.fn(),
  };
});

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    eval: jest.fn(),
  };
  return { redisClient, getRedisClient: async () => redisClient };
});

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<typeof Sentry>('@sentry/nextjs'),
  captureException: jest.fn(),
}));
import type * as Sentry from '@sentry/nextjs';
import { describe, expect, it, beforeEach } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { blacklisted_domains, blacklisted_domains_settings, kilocode_users } from '@kilocode/db';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { count, eq, inArray, sql } from 'drizzle-orm';
import { createSessionCallerForRouter } from '@/routers/router-test-caller';
import { anonymizeCloudUserData } from '@/lib/user';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import {
  BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY,
  LEGACY_BLACKLIST_DOMAINS_REDIS_KEY,
  LEGACY_BLACKLIST_DOMAINS_UPDATED_AT_REDIS_KEY,
} from '@kilocode/web-shared/lib/redis-keys';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import {
  admin,
  blockSettingsWrite,
  conflictMessage,
  insertBlacklistedDomains,
  insertSettings,
  mockedBackfill,
  mockedCaptureException,
  mockedRedisDel,
  mockedRedisEval,
  mockedRedisGet,
  mockedRedisSet,
  previousSettings,
  redisTtls,
  redisValues,
  saveFailureMessage,
  settingsFields,
  setupBlacklistTestEnv,
  storeLegacyBlob,
  storeSettings,
  tableDomains,
  tableSettings,
  testRouter,
  unusedVersion,
  waitForBlockedLock,
  waitForTransactionLock,
} from './blacklist-domains-router.test-helpers';

beforeEach(setupBlacklistTestEnv);

describe('admin.blacklistDomains.set', () => {
  it('rejects non-admin reads and saves without changing storage', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['previous.example']);
    const raw = storeSettings(previousSettings);
    const user = await insertTestUser({ is_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    await expect(caller.admin.blacklistDomains.get()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.blacklistDomains.set({ domains: [], expected_version: unusedVersion })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await tableDomains()).toEqual(['previous.example']);
    expect(await tableSettings()).toEqual([{ id: 1, ...previousSettings }]);
    expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(raw);
    expect(mockedRedisEval).not.toHaveBeenCalled();
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('blocks existing accounts on a newly added domain', async () => {
    const target = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
      api_token_pepper: 'initial-pepper',
    });
    const safe = await insertTestUser({
      google_user_email: 'b@legit.com',
      email_domain: 'legit.com',
      api_token_pepper: 'safe-pepper',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      expected_version: version,
    });

    expect(result).toEqual({
      domains: ['mailinator.com'],
      addedCount: 1,
      removedCount: 0,
      blocked_signup_tlds: ['shop', 'top'],
      updated_at: expect.any(String),
      updated_by: admin.id,
      updated_by_email: admin.google_user_email,
      backfill: {
        blocked: 1,
        remaining: false,
        failed: false,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      },
    });
    expect(await tableDomains()).toEqual(['mailinator.com']);

    const rows = await db
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
        api_token_pepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [target.id, safe.id]));
    const byId = new Map(rows.map(row => [row.id, row]));

    const blocked = byId.get(target.id);
    expect(blocked?.blocked_reason).toBe('domainblocked');
    expect(blocked?.blocked_by_kilo_user_id).toBe(admin.id);
    expect(blocked?.api_token_pepper).not.toBe('initial-pepper');

    const untouched = byId.get(safe.id);
    expect(untouched?.blocked_reason).toBeNull();
    expect(untouched?.api_token_pepper).toBe('safe-pepper');
  });

  it('returns stored signup TLDs as bare labels, including a legacy trailing dot', async () => {
    await insertSettings({ ...previousSettings, blocked_signup_tlds: ['.ASIA.'] });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const loaded = await caller.admin.blacklistDomains.get();

    expect(loaded.blocked_signup_tlds).toEqual(['asia']);
  });

  it('writes domains, settings and editor metadata to Postgres, not Redis', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com', 'spam.org'],
      blocked_tlds: ['asia'],
      expected_version: version,
    });

    expect(await tableDomains()).toEqual(['mailinator.com', 'spam.org']);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);
    expect(mockedRedisGet).not.toHaveBeenCalled();
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedRedisDel).not.toHaveBeenCalled();
    expect(mockedRedisEval).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it('stores normalized settings and editor metadata on repeated saves, including an empty list', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const initial = await caller.admin.blacklistDomains.get();
    expect(await tableSettings()).toEqual([]);

    const first = await caller.admin.blacklistDomains.set({
      domains: ['example.com'],
      blocked_tlds: [' .ASIA ', 'shop', 'asia'],
      expected_version: initial.version,
    });
    expect(first.blocked_signup_tlds).toEqual(['asia', 'shop']);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(first) }]);

    const secondAdmin = await insertTestUser({
      google_user_email: 'second-admin@admin.example.com',
      is_admin: true,
    });
    const secondCaller = await createSessionCallerForRouter(testRouter, secondAdmin.id);
    const loaded = await secondCaller.admin.blacklistDomains.get();
    const second = await secondCaller.admin.blacklistDomains.set({
      domains: ['example.com'],
      blocked_tlds: [],
      expected_version: loaded.version,
    });
    expect(second.blocked_signup_tlds).toEqual([]);
    expect(second.updated_by).toBe(secondAdmin.id);
    expect(second.updated_by_email).toBe(secondAdmin.google_user_email);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(second) }]);

    const afterEmpty = await secondCaller.admin.blacklistDomains.get();
    const third = await secondCaller.admin.blacklistDomains.set({
      domains: ['example.com'],
      expected_version: afterEmpty.version,
    });
    expect(third.blocked_signup_tlds).toEqual([]);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(third) }]);
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedRedisEval).toHaveBeenCalledTimes(3);
  });

  it('rejects a save after deletion wins the actor lock without restoring editor PII', async () => {
    const previousRaw = storeSettings(previousSettings);
    await insertBlacklistedDomains(['previous.example']);
    await db.insert(blacklisted_domains_settings).values({
      blocked_signup_tlds: ['asia'],
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: admin.id,
      updated_by_email: admin.google_user_email,
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const deletionReady = Promise.withResolvers<number>();
    const releaseDeletion = Promise.withResolvers<void>();
    const deletion = withWebAuthorityWriter(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (!rows[0]) throw new Error('Missing deletion transaction PID');
      await anonymizeCloudUserData(tx, admin.id);
      deletionReady.resolve(rows[0].pid);
      await releaseDeletion.promise;
    });
    const operations: Promise<unknown>[] = [deletion];
    try {
      const deletionPid = await Promise.race([
        deletionReady.promise,
        deletion.then(() => {
          throw new Error('Deletion finished without holding its transaction open');
        }),
      ]);
      const save = caller.admin.blacklistDomains.set({
        domains: ['new.example'],
        blocked_tlds: [],
        expected_version: version,
      });
      operations.push(save);
      const saveResult = save.then(
        () => null,
        (error: unknown) => error
      );
      expect(await waitForTransactionLock(deletionPid, 'blocker')).toBe(true);
      releaseDeletion.resolve();
      await deletion;
      expect(await saveResult).toMatchObject({
        code: 'FORBIDDEN',
        message: 'Blacklist editor account is deleted or being deleted.',
      });

      expect(await tableDomains()).toEqual(['previous.example']);
      expect(await tableSettings()).toEqual([
        {
          id: 1,
          blocked_signup_tlds: ['asia'],
          updated_at: previousSettings.updated_at,
          updated_by: null,
          updated_by_email: null,
        },
      ]);
      expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(previousRaw);
      expect(mockedRedisSet).not.toHaveBeenCalled();
      expect(mockedRedisDel).not.toHaveBeenCalled();
      expect(mockedRedisEval).not.toHaveBeenCalled();
      expect(mockedBackfill).not.toHaveBeenCalled();
    } finally {
      releaseDeletion.resolve();
      await Promise.allSettled(operations);
    }
  }, 30000);

  it('holds the actor lock until a winning save commits, then deletion scrubs its editor', async () => {
    storeSettings(previousSettings);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const blocker = await blockSettingsWrite();
    const save = caller.admin.blacklistDomains.set({
      domains: [],
      blocked_tlds: ['shop'],
      expected_version: version,
    });
    const operations: Promise<unknown>[] = [save];
    try {
      expect(await waitForTransactionLock(blocker.pid, 'blocker')).toBe(true);
      const deletionStarted = Promise.withResolvers<number>();
      const deletion = withWebAuthorityWriter(async tx => {
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        if (!rows[0]) throw new Error('Missing deletion transaction PID');
        deletionStarted.resolve(rows[0].pid);
        await anonymizeCloudUserData(tx, admin.id);
      });
      operations.push(deletion);
      const deletionPid = await Promise.race([
        deletionStarted.promise,
        deletion.then(() => {
          throw new Error('Deletion finished without starting its transaction');
        }),
      ]);
      expect(await waitForTransactionLock(deletionPid, 'waiter')).toBe(true);
      blocker.release();
      const saved = await save;
      await deletion;

      expect(await tableSettings()).toEqual([
        { id: 1, ...settingsFields(saved), updated_by: null, updated_by_email: null },
      ]);
      expect(mockedRedisSet).not.toHaveBeenCalled();
    } finally {
      blocker.release();
      await Promise.allSettled(operations);
      await blocker.cleanup();
    }
  }, 30000);

  it('rejects a previously authorized editor whose deletion is in progress', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const legacyRaw = JSON.stringify(previousSettings);
    storeLegacyBlob(legacyRaw);
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createDeletionInProgressBlockedReason() })
      .where(eq(kilocode_users.id, admin.id));

    await expect(
      caller.admin.blacklistDomains.set({ domains: [], expected_version: version })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await tableSettings()).toEqual([]);
    expect(redisValues.has(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(false);
    expect(redisValues.get(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY)).toBe(legacyRaw);
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedRedisEval).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'absent', ttl: undefined, present: false, remains: false },
    { state: 'persistent', ttl: -1, present: true, remains: false },
    { state: 'expiring', ttl: 5000, present: true, remains: true },
    { state: 'expiring immediately', ttl: 0, present: true, remains: true },
  ])('cleans up only $state settings after a committed save', async ({ ttl, present, remains }) => {
    const raw = JSON.stringify(previousSettings);
    if (present) redisValues.set(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY, raw);
    if (ttl !== undefined) redisTtls.set(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY, ttl);
    storeLegacyBlob('legacy blob');
    redisValues.set('unrelated', 'keep');
    const evalImpl = mockedRedisEval.getMockImplementation();
    let committedDomains: string[] | undefined;
    let committedSettings: Awaited<ReturnType<typeof tableSettings>> | undefined;
    mockedRedisEval.mockImplementationOnce(async (...args) => {
      committedDomains = await tableDomains();
      committedSettings = await tableSettings();
      if (!evalImpl) throw new Error('Missing Redis eval implementation');
      return evalImpl(...args);
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const saved = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      blocked_tlds: [],
      expected_version: version,
    });

    expect(committedDomains).toEqual(['mailinator.com']);
    expect(committedSettings).toEqual([{ id: 1, ...settingsFields(saved) }]);
    expect(redisValues.has(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(remains);
    if (remains) expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(raw);
    expect(redisValues.get(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY)).toBe('legacy blob');
    expect(redisValues.has(LEGACY_BLACKLIST_DOMAINS_UPDATED_AT_REDIS_KEY)).toBe(true);
    expect(redisValues.get('unrelated')).toBe('keep');
    expect(mockedRedisGet).not.toHaveBeenCalled();
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedRedisDel).not.toHaveBeenCalled();
    expect(mockedRedisEval).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).not.toHaveBeenCalled();
    const [script, keys, args] = mockedRedisEval.mock.calls[0];
    expect(script.replace(/\s+/g, ' ').trim()).toMatch(
      /^if redis\.call\(['"]PTTL['"], KEYS\[1\]\) == -1 then return redis\.call\(['"]DEL['"], KEYS\[1\]\) end return 0$/
    );
    expect(keys).toEqual([BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY]);
    expect(args).toEqual([]);
  });

  it('preserves a TTL-bearing value installed before the atomic cleanup', async () => {
    storeSettings(previousSettings);
    const evalImpl = mockedRedisEval.getMockImplementation();
    mockedRedisEval.mockImplementationOnce(async (...args) => {
      redisValues.set(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY, 'new cache value');
      redisTtls.set(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY, 1000);
      if (!evalImpl) throw new Error('Missing Redis eval implementation');
      return evalImpl(...args);
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    await caller.admin.blacklistDomains.set({ domains: [], expected_version: version });

    expect(mockedRedisEval).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).not.toHaveBeenCalled();
    expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe('new cache value');
  });

  it('repeats cleanup on later saves, including a newly persistent settings key', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const initial = await caller.admin.blacklistDomains.get();
    await caller.admin.blacklistDomains.set({ domains: [], expected_version: initial.version });
    storeSettings(previousSettings);
    const loaded = await caller.admin.blacklistDomains.get();
    await caller.admin.blacklistDomains.set({ domains: [], expected_version: loaded.version });

    expect(redisValues.has(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(false);
    expect(mockedRedisEval).toHaveBeenCalledTimes(2);
  });

  it('returns success and still backfills when settings cleanup fails', async () => {
    const target = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });
    const deleteError = new Error('redis delete failed');
    const raw = storeSettings(previousSettings);
    mockedRedisEval.mockRejectedValue(deleteError);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      expected_version: version,
    });

    expect(result.domains).toEqual(['mailinator.com']);
    expect(result.backfill).toEqual({
      blocked: 1,
      remaining: false,
      failed: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(await tableDomains()).toEqual(['mailinator.com']);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);
    expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(raw);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledWith(deleteError, {
      tags: { source: 'blacklist_domains_legacy_cleanup' },
    });
    const [row] = await db
      .select({ blocked_reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, target.id));
    expect(row.blocked_reason).toBe('domainblocked');
  });

  it('applies the saved list to access checks immediately', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    await expect(isEmailBlacklisted('user@mailinator.com')).resolves.toBe(false);

    const { version } = await caller.admin.blacklistDomains.get();
    await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      expected_version: version,
    });

    await expect(isEmailBlacklisted('user@mailinator.com')).resolves.toBe(true);
  });

  it('replaces the full normalized list but only backfills newly added domains', async () => {
    await insertBlacklistedDomains(['mailinator.com', 'removed.example']);
    const existing = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      domains: [' MAILINATOR.COM ', 'Spam.ORG', 'spam.org', '   '],
      expected_version: version,
    });

    expect(result.domains).toEqual(['mailinator.com', 'spam.org']);
    expect(result.addedCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(await tableDomains()).toEqual(['mailinator.com', 'spam.org']);
    expect(result.backfill).toEqual({
      blocked: 0,
      remaining: false,
      failed: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(mockedBackfill).toHaveBeenCalledTimes(1);
    expect(mockedBackfill).toHaveBeenCalledWith({ actorId: admin.id, domains: ['spam.org'] });

    const [row] = await db
      .select({ blocked_reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id));
    expect(row.blocked_reason).toBeNull();
  });

  it('applies actual delta changes from a filtered page and only backfills newly added domains', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['keep.example', 'off-page.example', 'remove.example']);
    const existing = await insertTestUser({ google_user_email: 'existing@keep.example' });
    const added = await insertTestUser({ google_user_email: 'added@new.example' });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const page = await caller.admin.blacklistDomains.get({ search: 'REMOVE', offset: 0, limit: 1 });
    expect(page.domains).toEqual(['remove.example']);
    await expect(isEmailBlacklisted('added@new.example')).resolves.toBe(false);
    await expect(isEmailBlacklisted('user@remove.example')).resolves.toBe(true);

    const result = await caller.admin.blacklistDomains.set({
      add: [' Keep.EXAMPLE ', ' New.EXAMPLE ', 'new.example'],
      remove: ['remove.example', 'remove.example', 'missing.example'],
      expected_version: page.version,
    });

    expect(result).toMatchObject({
      domains: [],
      addedCount: 1,
      removedCount: 1,
      blocked_signup_tlds: ['asia'],
      updated_by: admin.id,
      backfill: { blocked: 1, remaining: false, failed: false },
    });
    expect(await tableDomains()).toEqual(['keep.example', 'new.example', 'off-page.example']);
    expect(mockedBackfill).toHaveBeenCalledTimes(1);
    expect(mockedBackfill).toHaveBeenCalledWith({ actorId: admin.id, domains: ['new.example'] });
    expect(mockedRedisEval).toHaveBeenCalledTimes(1);
    await expect(isEmailBlacklisted('added@new.example')).resolves.toBe(true);
    await expect(isEmailBlacklisted('user@remove.example')).resolves.toBe(false);
    const rows = await db
      .select({ id: kilocode_users.id, reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [existing.id, added.id]));
    expect(Object.fromEntries(rows.map(row => [row.id, row.reason]))).toEqual({
      [existing.id]: null,
      [added.id]: 'domainblocked',
    });
  });

  it('removes the exact stored key without changing another row with the same lowercase form', async () => {
    await insertBlacklistedDomains(['Case.example', 'case.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const page = await caller.admin.blacklistDomains.get({ search: 'case', offset: 0, limit: 2 });
    expect(page.domains).toContain('Case.example');

    const result = await caller.admin.blacklistDomains.set({
      add: [],
      remove: ['Case.example', 'CASE.example'],
      expected_version: page.version,
    });

    expect(result).toMatchObject({ domains: [], addedCount: 0, removedCount: 1 });
    expect(await tableDomains()).toEqual(['case.example']);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('removes a legacy Unicode blacklist entry by its canonical IDN key', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['münchen.example.test']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const page = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      add: [],
      remove: ['xn--mnchen-3ya.example.test'],
      expected_version: page.version,
    });

    expect(result).toMatchObject({ addedCount: 0, removedCount: 1 });
    expect(await tableDomains()).toEqual([]);
  });

  it('merges a re-added entry stored under a mixed-case spelling', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['Case.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version, totalCount } = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      add: ['case.example'],
      remove: [],
      expected_version: version,
    });

    expect(totalCount).toBe(1);
    expect(result).toMatchObject({ addedCount: 0, removedCount: 0 });
    expect(await tableDomains()).toEqual(['case.example']);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('merges a re-added IDN entry stored under its legacy Unicode spelling', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['münchen.example.test']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      add: ['xn--mnchen-3ya.example.test'],
      remove: [],
      expected_version: version,
    });

    expect(result).toMatchObject({ addedCount: 0, removedCount: 0 });
    expect(await tableDomains()).toEqual(['xn--mnchen-3ya.example.test']);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('merges a re-added entry stored under a compatibility spelling with uppercase NFKC mapping', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['𝐄xample.test']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      add: ['example.test'],
      remove: [],
      expected_version: version,
    });

    expect(result).toMatchObject({ addedCount: 0, removedCount: 0 });
    expect(await tableDomains()).toEqual(['example.test']);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('merges a re-added entry stored under a compatibility spelling', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['münchen.ｅｘａｍｐｌｅ.test']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      add: ['xn--mnchen-3ya.example.test'],
      remove: [],
      expected_version: version,
    });

    expect(result).toMatchObject({ addedCount: 0, removedCount: 0 });
    expect(await tableDomains()).toEqual(['xn--mnchen-3ya.example.test']);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('rejects the entire batch if it includes a bare TLD or a URL', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    for (const invalid of ['com', 'https://example.com', 'foo@example.com', 'com.']) {
      await expect(
        caller.admin.blacklistDomains.set({
          add: ['new.example', invalid],
          remove: [],
          expected_version: version,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(await tableDomains()).toEqual([]);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('rejects mixed mutation forms and conflicting delta changes', async () => {
    await insertBlacklistedDomains(['previous.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const mixed = { domains: [], add: [], remove: [], expected_version: version };
    await expect(caller.admin.blacklistDomains.set(mixed)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller.admin.blacklistDomains.set({
        add: [' Previous.EXAMPLE '],
        remove: ['previous.example'],
        expected_version: version,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await tableDomains()).toEqual(['previous.example']);
    expect(await tableSettings()).toEqual([]);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it.each([{ domains: ['mailinator.com'] }, { domains: [] }])(
    'removes domains without backfilling: $domains',
    async ({ domains: remainingDomains }) => {
      await insertSettings();
      await insertBlacklistedDomains(['mailinator.com', 'removed.example']);
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const { version } = await caller.admin.blacklistDomains.get();

      const result = await caller.admin.blacklistDomains.set({
        domains: remainingDomains,
        expected_version: version,
      });

      expect(result.domains).toEqual(remainingDomains);
      expect(await tableDomains()).toEqual(remainingDomains);
      expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);
      expect(result.blocked_signup_tlds).toEqual(['asia']);
      expect(mockedBackfill).not.toHaveBeenCalled();
    }
  );

  it('commits the list before starting the existing-account backfill', async () => {
    let committedDomains: { domain: string }[] | undefined;
    mockedBackfill.mockImplementationOnce(async () => {
      committedDomains = await db.transaction(async tx => {
        await tx.execute(sql`LOCK TABLE ${blacklisted_domains} IN EXCLUSIVE MODE NOWAIT`);
        return tx.select().from(blacklisted_domains);
      });
      return {
        processed: 7,
        remaining: false,
        unconfirmedClosures: { 'session-ingest': 2, 'event-service': 5 },
      };
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();

    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      expected_version: version,
    });

    expect(result.backfill).toEqual({
      blocked: 7,
      remaining: false,
      failed: false,
      unconfirmedClosures: { 'session-ingest': 2, 'event-service': 5 },
    });
    expect(committedDomains).toEqual([{ domain: 'mailinator.com' }]);
  });

  it('keeps the saved list when the automatic block fails', async () => {
    mockedBackfill.mockRejectedValue(new Error('database unavailable'));

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      expected_version: version,
    });

    expect(result.domains).toEqual(['mailinator.com']);
    expect(result.backfill).toEqual({
      blocked: 0,
      remaining: false,
      failed: true,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);
    expect(await tableDomains()).toEqual(['mailinator.com']);
  });

  it('rejects a stale version after a direct table edit without changing anything', async () => {
    const previousRaw = storeSettings(previousSettings);
    storeLegacyBlob(previousRaw);
    await insertBlacklistedDomains(['first.example', 'second.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const loaded = await caller.admin.blacklistDomains.get();
    await insertBlacklistedDomains(['third.example']);

    await expect(
      caller.admin.blacklistDomains.set({
        domains: loaded.domains,
        blocked_tlds: ['shop'],
        expected_version: loaded.version,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: conflictMessage });

    expect(await tableDomains()).toEqual(['first.example', 'second.example', 'third.example']);
    expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(previousRaw);
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedRedisDel).not.toHaveBeenCalled();
    expect(mockedRedisEval).not.toHaveBeenCalled();
    expect(redisValues.get(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY)).toBe(previousRaw);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('rejects a delta after an off-page direct edit that did not change the counts', async () => {
    await insertBlacklistedDomains(['first.example', 'other.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const input = { search: 'first', offset: 0, limit: 1 };
    const page = await caller.admin.blacklistDomains.get(input);
    await db
      .update(blacklisted_domains)
      .set({ domain: 'renamed.example' })
      .where(eq(blacklisted_domains.domain, 'other.example'));

    const current = await caller.admin.blacklistDomains.get(input);
    expect(current.version).not.toBe(page.version);
    expect(current).toEqual({ ...page, version: current.version });
    await expect(
      caller.admin.blacklistDomains.set({
        add: ['new.example'],
        remove: ['first.example'],
        expected_version: page.version,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: conflictMessage });
    expect(await tableDomains()).toEqual(['first.example', 'renamed.example']);
    expect(await tableSettings()).toEqual([]);
    expect(mockedBackfill).not.toHaveBeenCalled();
    expect(mockedRedisEval).not.toHaveBeenCalled();
  });

  it('rejects a stale version after the settings changed without changing anything', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['first.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const loaded = await caller.admin.blacklistDomains.get();
    await db
      .update(blacklisted_domains_settings)
      .set({ blocked_signup_tlds: ['top'] })
      .where(eq(blacklisted_domains_settings.id, 1));

    await expect(
      caller.admin.blacklistDomains.set({
        domains: [...loaded.domains, 'second.example'],
        expected_version: loaded.version,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: conflictMessage });

    expect(await tableDomains()).toEqual(['first.example']);
    expect(await tableSettings()).toEqual([
      { id: 1, ...previousSettings, blocked_signup_tlds: ['top'] },
    ]);
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedRedisDel).not.toHaveBeenCalled();
    expect(mockedRedisEval).not.toHaveBeenCalled();
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('rolls back domains and settings and skips Redis cleanup if the settings write fails', async () => {
    const previousRaw = storeSettings(previousSettings);
    await insertSettings();
    storeLegacyBlob(previousRaw);
    await insertBlacklistedDomains(['previous.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    await db.execute(sql`
      CREATE FUNCTION public.fail_blacklist_settings_mirror() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced settings mirror failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_blacklist_settings_mirror
        BEFORE INSERT OR UPDATE ON public.blacklisted_domains_settings
        FOR EACH ROW EXECUTE FUNCTION public.fail_blacklist_settings_mirror();
    `);
    try {
      await expect(
        caller.admin.blacklistDomains.set({
          domains: ['new.example'],
          blocked_tlds: [],
          expected_version: version,
        })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: saveFailureMessage,
        cause: { cause: { message: 'forced settings mirror failure' } },
      });

      expect(await tableDomains()).toEqual(['previous.example']);
      expect(await tableSettings()).toEqual([{ id: 1, ...previousSettings }]);
      expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(previousRaw);
      expect(mockedRedisSet).not.toHaveBeenCalled();
      expect(mockedRedisDel).not.toHaveBeenCalled();
      expect(mockedRedisEval).not.toHaveBeenCalled();
      expect(redisValues.get(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY)).toBe(previousRaw);
      expect(mockedBackfill).not.toHaveBeenCalled();
      await expect(caller.admin.blacklistDomains.get()).resolves.toMatchObject({ version });
    } finally {
      await db.execute(sql`
        DROP TRIGGER fail_blacklist_settings_mirror ON public.blacklisted_domains_settings;
        DROP FUNCTION public.fail_blacklist_settings_mirror();
      `);
    }
  });

  it.each(['replacement', 'delta'])(
    'rolls the %s save back on a second-batch failure and backfills new domains on retry',
    async mode => {
      await insertBlacklistedDomains(['previous.example', 'removed.example']);
      const previousRaw = storeSettings(previousSettings);
      const addedDomains = Array.from({ length: 1001 }, (_, i) => `batch${i}.example`);
      const domains = ['previous.example', ...addedDomains];
      const existing = await insertTestUser({
        google_user_email: 'existing@previous.example',
        email_domain: 'previous.example',
      });
      const target = await insertTestUser({
        google_user_email: 'target@batch1000.example',
        email_domain: 'batch1000.example',
      });
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const { version } = await caller.admin.blacklistDomains.get();
      const input =
        mode === 'delta'
          ? { add: addedDomains, remove: ['removed.example'], expected_version: version }
          : { domains, expected_version: version };
      await db.execute(sql`
      CREATE FUNCTION public.fail_blacklist_second_batch() RETURNS trigger AS $$
      BEGIN
        IF NEW.domain = 'batch1000.example' THEN
          RAISE EXCEPTION 'forced second blacklist batch failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_blacklist_second_batch
        BEFORE INSERT ON public.blacklisted_domains
        FOR EACH ROW EXECUTE FUNCTION public.fail_blacklist_second_batch();
    `);
      try {
        await expect(caller.admin.blacklistDomains.set(input)).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: saveFailureMessage,
          cause: { cause: { message: 'forced second blacklist batch failure' } },
        });

        expect(await tableDomains()).toEqual(['previous.example', 'removed.example']);
        expect(await tableSettings()).toEqual([]);
        expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(previousRaw);
        expect(mockedRedisSet).not.toHaveBeenCalled();
        expect(mockedRedisDel).not.toHaveBeenCalled();
        expect(mockedRedisEval).not.toHaveBeenCalled();
        expect(mockedBackfill).not.toHaveBeenCalled();
      } finally {
        await db.execute(sql`
        DROP TRIGGER fail_blacklist_second_batch ON public.blacklisted_domains;
        DROP FUNCTION public.fail_blacklist_second_batch();
      `);
      }
      const result = await caller.admin.blacklistDomains.set(input);

      expect(result.addedCount).toBe(addedDomains.length);
      expect(result.removedCount).toBe(1);
      expect(result.backfill).toEqual({
        blocked: 1,
        remaining: false,
        failed: false,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      });
      expect(mockedRedisSet).not.toHaveBeenCalled();
      expect(mockedRedisDel).not.toHaveBeenCalled();
      expect(mockedRedisEval).toHaveBeenCalledTimes(1);
      expect(mockedBackfill).toHaveBeenCalledTimes(1);
      expect(mockedBackfill).toHaveBeenCalledWith({ actorId: admin.id, domains: addedDomains });
      expect(await db.select({ count: count() }).from(blacklisted_domains)).toEqual([
        { count: domains.length },
      ]);
      const rows = await db
        .select({ id: kilocode_users.id, blocked_reason: kilocode_users.blocked_reason })
        .from(kilocode_users)
        .where(inArray(kilocode_users.id, [existing.id, target.id]));
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: existing.id, blocked_reason: null },
          { id: target.id, blocked_reason: 'domainblocked' },
        ])
      );
    }
  );

  it('serializes saves before reading the current list and rejects the stale concurrent version', async () => {
    await insertSettings({ ...previousSettings, blocked_signup_tlds: ['shop'] });
    mockedBackfill.mockResolvedValue({
      processed: 0,
      remaining: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version: expectedVersion } = await caller.admin.blacklistDomains.get();
    const blocker = await blockSettingsWrite();
    const first = caller.admin.blacklistDomains.set({
      domains: ['first.example'],
      blocked_tlds: ['asia'],
      expected_version: expectedVersion,
    });
    const saves = [first];
    try {
      expect(await waitForTransactionLock(blocker.pid, 'blocker')).toBe(true);
      const second = caller.admin.blacklistDomains.set({
        domains: ['first.example', 'second.example'],
        expected_version: expectedVersion,
      });
      saves.push(second);
      const secondFailure = expect(second).rejects.toMatchObject({
        code: 'CONFLICT',
        message: conflictMessage,
      });

      expect(await waitForBlockedLock('ExclusiveLock')).toBe(true);
      expect(mockedRedisGet).not.toHaveBeenCalled();
      expect(mockedRedisSet).not.toHaveBeenCalled();
      expect(mockedRedisEval).not.toHaveBeenCalled();
      expect(await tableDomains()).toEqual([]);
      expect(await tableSettings()).toEqual([
        { id: 1, ...previousSettings, blocked_signup_tlds: ['shop'] },
      ]);
      blocker.release();
      const firstResult = await first;
      await secondFailure;

      expect(firstResult.blocked_signup_tlds).toEqual(['asia']);
      expect(mockedRedisGet).not.toHaveBeenCalled();
      expect(mockedRedisSet).not.toHaveBeenCalled();
      expect(mockedRedisEval).toHaveBeenCalledTimes(1);
      expect(mockedBackfill).toHaveBeenCalledTimes(1);
      expect(mockedBackfill).toHaveBeenCalledWith({
        actorId: admin.id,
        domains: ['first.example'],
      });
      expect(await tableDomains()).toEqual(['first.example']);
      expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(firstResult) }]);
    } finally {
      blocker.release();
      await Promise.allSettled(saves);
      await blocker.cleanup();
    }
  }, 30_000);

  it('stores normalized signup TLDs and never backfills on a TLD change', async () => {
    const onDomain = await insertTestUser({
      google_user_email: 'a@example.asia',
      email_domain: 'example.asia',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      add: [],
      remove: [],
      blocked_tlds: ['  .ASIA  ', 'shop', 'asia'],
      expected_version: version,
    });

    expect(result.blocked_signup_tlds).toEqual(['asia', 'shop']);
    expect(result.addedCount).toBe(0);
    expect(result.removedCount).toBe(0);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);

    // A TLD gates new signups only, so existing accounts stay untouched.
    expect(mockedBackfill).not.toHaveBeenCalled();
    const [row] = await db
      .select({ blocked_reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, onDomain.id));
    expect(row.blocked_reason).toBeNull();
  });

  it('keeps signup TLDs from the prior save when the field is omitted', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const initial = await caller.admin.blacklistDomains.get();
    await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      blocked_tlds: ['asia'],
      expected_version: initial.version,
    });
    const loaded = await caller.admin.blacklistDomains.get();
    mockedBackfill.mockClear();
    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com', 'spam.org'],
      expected_version: loaded.version,
    });

    expect(result.blocked_signup_tlds).toEqual(['asia']);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);
    expect(mockedBackfill).toHaveBeenCalledTimes(1);
    expect(mockedBackfill).toHaveBeenCalledWith({ actorId: admin.id, domains: ['spam.org'] });
  });

  it('stores the effective TLD fallback when no list is stored yet', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      domains: ['mailinator.com'],
      expected_version: version,
    });

    // The settings are written with the effective list auth enforces, not an
    // empty field that would silently re-allow every TLD.
    expect(result.blocked_signup_tlds).toEqual(['shop', 'top']);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(result) }]);
  });
});
