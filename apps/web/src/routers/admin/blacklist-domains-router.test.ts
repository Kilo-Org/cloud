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
import { blacklisted_domains_settings, kilocode_users } from '@kilocode/db';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';
import { createSessionCallerForRouter } from '@/routers/router-test-caller';
import { computeBlacklistStats } from '@/lib/abuse/blacklist-domain-stats';
import { isDomainOnBlacklist } from './blacklist-domains-router';
import {
  BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY,
  LEGACY_BLACKLIST_DOMAINS_REDIS_KEY,
} from '@kilocode/web-shared/lib/redis-keys';
import { createHash } from 'node:crypto';
import {
  admin,
  blockSettingsWrite,
  insertBlacklistedDomains,
  insertSettings,
  mockedBackfill,
  mockedRedisEval,
  mockedRedisGet,
  mockedRedisSet,
  previousSettings,
  redisValues,
  saveFailureMessage,
  settingsFields,
  setupBlacklistTestEnv,
  storeSettings,
  tableDomains,
  tableSettings,
  testRouter,
  waitForBlockedLock,
  waitForTransactionLock,
} from './blacklist-domains-router.test-helpers';

beforeEach(setupBlacklistTestEnv);

describe('isDomainOnBlacklist', () => {
  it('matches exact equality', () => {
    expect(isDomainOnBlacklist('mailinator.com', ['mailinator.com'])).toBe(true);
  });

  it('matches subdomains of blacklist entries', () => {
    expect(isDomainOnBlacklist('evil.mailinator.com', ['mailinator.com'])).toBe(true);
    expect(isDomainOnBlacklist('a.b.mailinator.com', ['mailinator.com'])).toBe(true);
  });

  it('is case-insensitive on the domain side', () => {
    expect(isDomainOnBlacklist('MAILINATOR.COM', ['mailinator.com'])).toBe(true);
  });

  it('does not match unrelated domains', () => {
    expect(isDomainOnBlacklist('legit.com', ['mailinator.com'])).toBe(false);
  });

  it('does not match on label-boundary mismatch', () => {
    // 'notmailinator.com' should not match 'mailinator.com' just because the
    // latter is a suffix of the former as a raw string.
    expect(isDomainOnBlacklist('notmailinator.com', ['mailinator.com'])).toBe(false);
  });

  it('returns false on empty blacklist', () => {
    expect(isDomainOnBlacklist('anything.com', [])).toBe(false);
  });

  it('matches IDN entries in either Unicode or Punycode form', () => {
    expect(isDomainOnBlacklist('mail.münchen.example.test', ['xn--mnchen-3ya.example.test'])).toBe(
      true
    );
    expect(isDomainOnBlacklist('mail.xn--mnchen-3ya.example.test', ['münchen.example.test'])).toBe(
      true
    );
  });
});

describe('computeBlacklistStats', () => {
  it('sums per-host counts for each blacklist entry by exact match', () => {
    const stats = computeBlacklistStats(
      ['mailinator.com', 'spam.org'],
      [
        { email_host: 'mailinator.com', has_local_part: true, count: 12 },
        { email_host: 'spam.org', has_local_part: true, count: 5 },
        { email_host: 'legit.com', has_local_part: true, count: 99 },
      ]
    );

    expect(stats.domains).toEqual([
      { domain: 'mailinator.com', blockedCount: 12 },
      { domain: 'spam.org', blockedCount: 5 },
    ]);
    expect(stats.totalDomains).toBe(2);
    expect(stats.totalBlockedUsers).toBe(17);
  });

  it('counts a stored Unicode entry against canonicalized email hosts', () => {
    const stats = computeBlacklistStats(
      ['münchen.example.test'],
      [
        { email_host: 'xn--mnchen-3ya.example.test', has_local_part: true, count: 2 },
        { email_host: 'münchen.example.test', has_local_part: true, count: 3 },
      ]
    );

    expect(stats.domains).toEqual([{ domain: 'münchen.example.test', blockedCount: 5 }]);
    expect(stats.totalBlockedUsers).toBe(5);
  });

  it('includes subdomain groups in the count for a blacklist entry', () => {
    const stats = computeBlacklistStats(
      ['mailinator.com'],
      [
        { email_host: 'mailinator.com', has_local_part: true, count: 4 },
        { email_host: 'evil.mailinator.com', has_local_part: true, count: 3 },
        { email_host: 'a.b.mailinator.com', has_local_part: true, count: 2 },
        { email_host: 'notmailinator.com', has_local_part: true, count: 100 },
      ]
    );

    expect(stats.domains).toEqual([{ domain: 'mailinator.com', blockedCount: 9 }]);
    expect(stats.totalBlockedUsers).toBe(9);
  });

  it('orders result by blockedCount descending', () => {
    const stats = computeBlacklistStats(
      ['first.com', 'second.com', 'third.com'],
      [
        { email_host: 'first.com', has_local_part: true, count: 1 },
        { email_host: 'second.com', has_local_part: true, count: 10 },
        { email_host: 'third.com', has_local_part: true, count: 5 },
      ]
    );

    expect(stats.domains.map(d => d.domain)).toEqual(['second.com', 'third.com', 'first.com']);
  });

  it('caps the returned rows while keeping the full domain total', () => {
    const stats = computeBlacklistStats(
      ['first.com', 'second.com', 'third.com'],
      [
        { email_host: 'first.com', has_local_part: true, count: 1 },
        { email_host: 'second.com', has_local_part: true, count: 10 },
        { email_host: 'third.com', has_local_part: true, count: 5 },
      ],
      2
    );

    expect(stats.domains).toEqual([
      { domain: 'second.com', blockedCount: 10 },
      { domain: 'third.com', blockedCount: 5 },
    ]);
    expect(stats.totalDomains).toBe(3);
    expect(stats.totalBlockedUsers).toBe(16);
  });

  it('skips suffixes longer than the maximum domain length', () => {
    const overlongHost = `${'a'.repeat(255)}.mailinator.com`;
    const stats = computeBlacklistStats(
      [overlongHost, 'mailinator.com'],
      [{ email_host: overlongHost, has_local_part: true, count: 2 }]
    );

    expect(stats.domains).toEqual([
      { domain: 'mailinator.com', blockedCount: 2 },
      { domain: overlongHost, blockedCount: 0 },
    ]);
    expect(stats.totalBlockedUsers).toBe(2);
  });

  it('ignores rows with a null host', () => {
    const stats = computeBlacklistStats(
      ['mailinator.com'],
      [
        { email_host: null, has_local_part: true, count: 999 },
        { email_host: 'mailinator.com', has_local_part: true, count: 3 },
      ]
    );

    expect(stats.domains).toEqual([{ domain: 'mailinator.com', blockedCount: 3 }]);
  });

  it('returns zero-count entries for blacklist entries with no matching users', () => {
    const stats = computeBlacklistStats(
      ['unused.com'],
      [{ email_host: 'other.com', has_local_part: true, count: 10 }]
    );

    expect(stats.domains).toEqual([{ domain: 'unused.com', blockedCount: 0 }]);
    expect(stats.totalBlockedUsers).toBe(0);
  });

  it('counts one group once for each matching entry, including nested entries', () => {
    const stats = computeBlacklistStats(
      ['mailinator.com', 'sub.mailinator.com'],
      [{ email_host: 'sub.mailinator.com', has_local_part: true, count: 3 }]
    );

    expect(stats.domains).toEqual([
      { domain: 'mailinator.com', blockedCount: 3 },
      { domain: 'sub.mailinator.com', blockedCount: 3 },
    ]);
    expect(stats.totalBlockedUsers).toBe(6);
  });

  it('credits an address without @ only through a dotted entry', () => {
    const stats = computeBlacklistStats(
      ['deep.spam.org', 'spam.org'],
      [{ email_host: 'deep.spam.org', has_local_part: false, count: 2 }]
    );

    expect(stats.domains).toEqual([
      { domain: 'spam.org', blockedCount: 2 },
      { domain: 'deep.spam.org', blockedCount: 0 },
    ]);
  });

  it('does not match a group whose label boundary differs from the entry', () => {
    const stats = computeBlacklistStats(
      ['mailinator.com'],
      [{ email_host: 'notmailinator.com', has_local_part: true, count: 50 }]
    );

    expect(stats.domains).toEqual([{ domain: 'mailinator.com', blockedCount: 0 }]);
  });

  it('returns empty stats for an empty blacklist', () => {
    const stats = computeBlacklistStats(
      [],
      [{ email_host: 'anything.com', has_local_part: true, count: 5 }]
    );

    expect(stats.domains).toEqual([]);
    expect(stats.totalDomains).toBe(0);
    expect(stats.totalBlockedUsers).toBe(0);
  });
});

describe('admin.blacklistDomains.stats', () => {
  it('returns an empty breakdown for an empty blacklist', async () => {
    await insertTestUser({
      google_user_email: 'a@example.com',
      email_domain: 'example.com',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const stats = await caller.admin.blacklistDomains.stats();

    expect(stats).toEqual({ domains: [], totalDomains: 0, totalBlockedUsers: 0 });
  });

  it('counts users for each stored domain, including subdomains', async () => {
    await insertBlacklistedDomains(['mailinator.com', 'spam.org', 'unused.io']);
    await insertTestUser({ google_user_email: 'a@mailinator.com' });
    await insertTestUser({ google_user_email: 'b@sub.mailinator.com' });
    await insertTestUser({ google_user_email: 'c@spam.org' });
    await insertTestUser({ google_user_email: 'd@notmailinator.com' });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const stats = await caller.admin.blacklistDomains.stats();

    expect(stats).toEqual({
      domains: [
        { domain: 'mailinator.com', blockedCount: 2 },
        { domain: 'spam.org', blockedCount: 1 },
        { domain: 'unused.io', blockedCount: 0 },
      ],
      totalDomains: 3,
      totalBlockedUsers: 3,
    });
  });

  it('invalidates cached host counts when a blacklist save commits', async () => {
    await insertBlacklistedDomains(['example.org']);
    await insertTestUser({ google_user_email: 'first@example.org' });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const before = await caller.admin.blacklistDomains.stats();
    expect(before.totalBlockedUsers).toBe(1);

    await insertTestUser({ google_user_email: 'second@example.org' });
    const { version } = await caller.admin.blacklistDomains.get();
    await caller.admin.blacklistDomains.set({
      domains: ['example.org'],
      expected_version: version,
    });

    const after = await caller.admin.blacklistDomains.stats();
    expect(after).toEqual({
      domains: [{ domain: 'example.org', blockedCount: 2 }],
      totalDomains: 1,
      totalBlockedUsers: 2,
    });
  });
});

describe('admin.blacklistDomains.suspicious', () => {
  it('aggregates user counts by email_domain and returns blocked counts and percent', async () => {
    await insertTestUser({
      google_user_email: 'a@example.com',
      email_domain: 'example.com',
    });
    await insertTestUser({
      google_user_email: 'b@example.com',
      email_domain: 'example.com',
    });
    await insertTestUser({
      google_user_email: 'c@example.com',
      email_domain: 'example.com',
      blocked_reason: 'abuse',
    });
    await insertTestUser({
      google_user_email: 'x@spam.org',
      email_domain: 'spam.org',
      blocked_reason: 'abuse',
    });
    await insertTestUser({
      google_user_email: 'y@spam.org',
      email_domain: 'spam.org',
      blocked_reason: 'abuse',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious();

    const byDomain = Object.fromEntries(domains.map(d => [d.domain, d]));
    expect(byDomain['example.com']).toMatchObject({
      accountCount: 3,
      blockedAccountCount: 1,
      blockedAccountPercent: 33.33,
    });
    expect(byDomain['spam.org']).toMatchObject({
      accountCount: 2,
      blockedAccountCount: 2,
      blockedAccountPercent: 100,
    });
  });

  it('orders rows by blocked_account_count desc then account_count desc', async () => {
    // more-blocked.com: 2 of 4 blocked (50%)
    for (let i = 0; i < 2; i++) {
      await insertTestUser({
        google_user_email: `u${i}@more-blocked.com`,
        email_domain: 'more-blocked.com',
      });
    }
    for (let i = 0; i < 2; i++) {
      await insertTestUser({
        google_user_email: `b${i}@more-blocked.com`,
        email_domain: 'more-blocked.com',
        blocked_reason: 'abuse',
      });
    }
    // fewer-blocked.com: 1 of 2 blocked (50%)
    await insertTestUser({
      google_user_email: 'u@fewer-blocked.com',
      email_domain: 'fewer-blocked.com',
    });
    await insertTestUser({
      google_user_email: 'b@fewer-blocked.com',
      email_domain: 'fewer-blocked.com',
      blocked_reason: 'abuse',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious();

    const ordered = domains.map(d => d.domain);
    expect(ordered.indexOf('more-blocked.com')).toBeLessThan(ordered.indexOf('fewer-blocked.com'));
  });

  it('hides domains with fewer than 30% of accounts blocked', async () => {
    // noisy.com: 10 clean users + 0 blocked → 0% → filtered out
    for (let i = 0; i < 10; i++) {
      await insertTestUser({
        google_user_email: `u${i}@noisy.com`,
        email_domain: 'noisy.com',
      });
    }
    // under-threshold.com: 8 clean + 2 blocked → 20% → filtered out (below 30%)
    for (let i = 0; i < 8; i++) {
      await insertTestUser({
        google_user_email: `u${i}@under-threshold.com`,
        email_domain: 'under-threshold.com',
      });
    }
    for (let i = 0; i < 2; i++) {
      await insertTestUser({
        google_user_email: `b${i}@under-threshold.com`,
        email_domain: 'under-threshold.com',
        blocked_reason: 'abuse',
      });
    }
    // over-threshold.com: 7 clean + 3 blocked → 30% → surfaced
    for (let i = 0; i < 7; i++) {
      await insertTestUser({
        google_user_email: `u${i}@over-threshold.com`,
        email_domain: 'over-threshold.com',
      });
    }
    for (let i = 0; i < 3; i++) {
      await insertTestUser({
        google_user_email: `b${i}@over-threshold.com`,
        email_domain: 'over-threshold.com',
        blocked_reason: 'abuse',
      });
    }

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious();

    const names = domains.map(d => d.domain);
    expect(names).toContain('over-threshold.com');
    expect(names).not.toContain('noisy.com');
    expect(names).not.toContain('under-threshold.com');
  });

  it('includes domains below the blocked-percent threshold when provider filtering is disabled', async () => {
    for (let i = 0; i < 9; i++) {
      await insertTestUser({
        google_user_email: `u${i}@hotmail.com`,
        email_domain: 'hotmail.com',
      });
    }
    await insertTestUser({
      google_user_email: 'blocked@hotmail.com',
      email_domain: 'hotmail.com',
      blocked_reason: 'abuse',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious({
      hideLegitimateProviders: false,
    });

    expect(domains.map(d => d.domain)).toContain('hotmail.com');
  });

  it('excludes users whose email_domain is NULL', async () => {
    await insertTestUser({
      google_user_email: 'a@example.com',
      email_domain: null,
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious();

    expect(domains).toHaveLength(0);
  });

  it('returns first_seen and last_seen timestamps', async () => {
    await insertTestUser({
      google_user_email: 'a@example.com',
      email_domain: 'example.com',
      blocked_reason: 'abuse',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious();

    const example = domains.find(d => d.domain === 'example.com');
    expect(example).toBeDefined();
    expect(typeof example!.firstSeen).toBe('string');
    expect(typeof example!.lastSeen).toBe('string');
  });

  it('flags domains covered by a stored blacklist entry', async () => {
    await insertBlacklistedDomains(['spam.org']);
    await insertTestUser({
      google_user_email: 'x@spam.org',
      email_domain: 'spam.org',
      blocked_reason: 'abuse',
    });
    await insertTestUser({
      google_user_email: 'y@mail.spam.org',
      email_domain: 'mail.spam.org',
      blocked_reason: 'abuse',
    });
    await insertTestUser({
      google_user_email: 'z@notspam.org',
      email_domain: 'notspam.org',
      blocked_reason: 'abuse',
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.suspicious();

    expect(Object.fromEntries(domains.map(d => [d.domain, d.isBlacklisted]))).toEqual({
      'spam.org': true,
      'mail.spam.org': true,
      'notspam.org': false,
    });
  });
});

describe('admin.blacklistDomains.set', () => {
  it('reports an actor lock timeout before saving and allows a retry after the lock clears', async () => {
    const previousRaw = storeSettings(previousSettings);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { version } = await caller.admin.blacklistDomains.get();
    const lockReady = Promise.withResolvers<number>();
    const releaseLock = Promise.withResolvers<void>();
    const blocker = db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (!rows[0]) throw new Error('Missing blocking transaction PID');
      await tx.select().from(kilocode_users).where(eq(kilocode_users.id, admin.id)).for('update');
      lockReady.resolve(rows[0].pid);
      await releaseLock.promise;
    });
    const operations: Promise<unknown>[] = [blocker];
    try {
      const blockerPid = await Promise.race([
        lockReady.promise,
        blocker.then(() => {
          throw new Error('Blocker finished without holding the actor lock');
        }),
      ]);
      const input = { domains: [], blocked_tlds: [], expected_version: version };
      const save = caller.admin.blacklistDomains.set(input);
      operations.push(save);
      const failure = expect(save).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: saveFailureMessage,
      });
      expect(await waitForTransactionLock(blockerPid, 'blocker')).toBe(true);
      await failure;
      expect(redisValues.get(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(previousRaw);
      expect(await tableSettings()).toEqual([]);
      expect(mockedRedisSet).not.toHaveBeenCalled();
      expect(mockedRedisEval).not.toHaveBeenCalled();

      releaseLock.resolve();
      await blocker;
      await expect(caller.admin.blacklistDomains.set(input)).resolves.toMatchObject({
        blocked_signup_tlds: [],
      });
    } finally {
      releaseLock.resolve();
      await Promise.allSettled(operations);
    }
  }, 30000);
});

describe('admin.blacklistDomains.get', () => {
  it('shows defaults and the effective TLD list when nothing is stored yet', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const config = await caller.admin.blacklistDomains.get();

    expect(config).toEqual({
      domains: [],
      totalCount: 0,
      matchCount: 0,
      blocked_signup_tlds: ['shop', 'top'],
      updated_at: null,
      updated_by: null,
      updated_by_email: null,
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(mockedRedisSet).not.toHaveBeenCalled();
  });

  it('returns the Postgres domains with the stored settings', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['spam.org', 'mailinator.com']);

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const config = await caller.admin.blacklistDomains.get();

    expect(config).toEqual({
      ...previousSettings,
      domains: ['mailinator.com', 'spam.org'],
      totalCount: 2,
      matchCount: 2,
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('sorts and filters literal case-insensitive matches before applying the offset and limit', async () => {
    await insertSettings();
    await insertBlacklistedDomains([
      'z%_example.org',
      'a%_EXAMPLE.org',
      'zaaexample.org',
      'other.org',
    ]);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const complete = await caller.admin.blacklistDomains.get();
    const input = { search: '%_ExAmPlE', offset: 0, limit: 1 };

    await expect(caller.admin.blacklistDomains.get(input)).resolves.toEqual({
      ...complete,
      domains: ['a%_EXAMPLE.org'],
      matchCount: 2,
    });
    await expect(caller.admin.blacklistDomains.get({ ...input, offset: 1 })).resolves.toEqual({
      ...complete,
      domains: ['z%_example.org'],
      matchCount: 2,
    });
    await expect(caller.admin.blacklistDomains.get({ ...input, offset: 2 })).resolves.toEqual({
      ...complete,
      domains: [],
      matchCount: 2,
    });
    await expect(
      caller.admin.blacklistDomains.get({ ...input, search: 'not-found' })
    ).resolves.toEqual({
      ...complete,
      domains: [],
      matchCount: 0,
    });
    expect(complete.totalCount).toBe(4);
    expect(complete.matchCount).toBe(4);
  });

  it('keeps the legacy version for the full list even when it contains escaped characters', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['mailinator.com', 'legacy"\\\n\x01.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const { domains } = await caller.admin.blacklistDomains.get();
    const expected = createHash('sha256')
      .update(JSON.stringify({ domains, settings: previousSettings }))
      .digest('hex');

    await expect(
      caller.admin.blacklistDomains.get({ search: '', offset: 1, limit: 1 })
    ).resolves.toMatchObject({ version: expected });
  });

  it('rejects out-of-range page sizes', async () => {
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    await expect(
      caller.admin.blacklistDomains.get({ search: '', offset: 0, limit: 101 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('keeps the version stable until the table or the settings change', async () => {
    await insertSettings();
    await insertBlacklistedDomains(['mailinator.com']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const first = await caller.admin.blacklistDomains.get();
    const unchanged = await caller.admin.blacklistDomains.get();
    await insertBlacklistedDomains(['spam.org']);
    const afterTableEdit = await caller.admin.blacklistDomains.get();
    await db
      .update(blacklisted_domains_settings)
      .set({ blocked_signup_tlds: ['top'] })
      .where(eq(blacklisted_domains_settings.id, 1));
    const afterSettingsEdit = await caller.admin.blacklistDomains.get();

    expect(unchanged.version).toBe(first.version);
    expect(afterTableEdit.domains).toEqual(['mailinator.com', 'spam.org']);
    expect(afterTableEdit.version).not.toBe(first.version);
    expect(afterSettingsEdit.version).not.toBe(afterTableEdit.version);
  });

  it('uses Postgres settings and versioning even when Redis differs or changes', async () => {
    storeSettings(previousSettings);
    await insertSettings({ ...previousSettings, blocked_signup_tlds: [] });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const original = await caller.admin.blacklistDomains.get();
    storeSettings({ ...previousSettings, blocked_signup_tlds: ['top'] });
    const afterRedisEdit = await caller.admin.blacklistDomains.get();

    expect(afterRedisEdit).toEqual(original);
    expect(afterRedisEdit).toMatchObject({ ...previousSettings, blocked_signup_tlds: [] });
    expect(mockedRedisGet).not.toHaveBeenCalled();
    expect(mockedRedisSet).not.toHaveBeenCalled();

    const saved = await caller.admin.blacklistDomains.set({
      domains: [],
      expected_version: original.version,
    });
    expect(saved.blocked_signup_tlds).toEqual([]);
    expect(await tableSettings()).toEqual([{ id: 1, ...settingsFields(saved) }]);
  });

  it('does not migrate legacy Redis settings or its domain list', async () => {
    await insertBlacklistedDomains(['postgres.example']);
    const legacyRaw = JSON.stringify({ ...previousSettings, domains: ['legacy-only.example'] });
    redisValues.set(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY, legacyRaw);

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const config = await caller.admin.blacklistDomains.get();

    expect(config).toEqual({
      blocked_signup_tlds: ['shop', 'top'],
      updated_at: null,
      updated_by: null,
      updated_by_email: null,
      domains: ['postgres.example'],
      totalCount: 1,
      matchCount: 1,
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(mockedRedisGet).not.toHaveBeenCalled();
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(redisValues.get(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY)).toBe(legacyRaw);

    const again = await caller.admin.blacklistDomains.get();
    expect(again.version).toBe(config.version);
    expect(mockedRedisSet).not.toHaveBeenCalled();

    const result = await caller.admin.blacklistDomains.set({
      domains: config.domains,
      expected_version: config.version,
    });
    expect(result.blocked_signup_tlds).toEqual(['shop', 'top']);
    expect(await tableDomains()).toEqual(['postgres.example']);
    expect(redisValues.get(LEGACY_BLACKLIST_DOMAINS_REDIS_KEY)).toBe(legacyRaw);
    expect(mockedBackfill).not.toHaveBeenCalled();
  });

  it('waits for an in-flight save and returns its committed list and settings', async () => {
    mockedBackfill.mockResolvedValue({
      processed: 0,
      remaining: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const initial = await caller.admin.blacklistDomains.get();
    const blocker = await blockSettingsWrite();
    const save = caller.admin.blacklistDomains.set({
      domains: ['saved.example'],
      blocked_tlds: ['asia'],
      expected_version: initial.version,
    });
    const pending: Promise<unknown>[] = [save];
    try {
      expect(await waitForTransactionLock(blocker.pid, 'blocker')).toBe(true);
      const read = caller.admin.blacklistDomains.get();
      pending.push(read);

      expect(await waitForBlockedLock('ShareLock')).toBe(true);
      blocker.release();
      await save;
      const loaded = await read;

      expect(loaded).toMatchObject({
        domains: ['saved.example'],
        blocked_signup_tlds: ['asia'],
        updated_by: admin.id,
      });
      expect(loaded.version).toBe((await caller.admin.blacklistDomains.get()).version);
    } finally {
      blocker.release();
      await Promise.allSettled(pending);
      await blocker.cleanup();
    }
  }, 30_000);

  it.each(['', 'not-json'])('ignores malformed Redis settings %j on get and save', async raw => {
    redisValues.set(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY, raw);
    await insertBlacklistedDomains(['previous.example']);
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const config = await caller.admin.blacklistDomains.get();
    const result = await caller.admin.blacklistDomains.set({
      domains: ['previous.example'],
      expected_version: config.version,
    });
    expect(result.blocked_signup_tlds).toEqual(['shop', 'top']);
    expect(await tableDomains()).toEqual(['previous.example']);
    expect(redisValues.has(BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY)).toBe(false);
    expect(mockedRedisGet).not.toHaveBeenCalled();
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedBackfill).not.toHaveBeenCalled();
  });
});
