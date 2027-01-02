import '@/tests/setup/mock-device-session-realtime';
import { closeBlockedAccounts } from '@/lib/auth/device-session-realtime';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { device_sessions, kilocode_users } from '@kilocode/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  backfillBlockBlacklistedDomainsBatch,
  blacklistedHostCondition,
  emailDomainMatchesBlacklist,
  findBlacklistedEmailHosts,
} from './block-blacklisted-domains';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/drizzle');
  const readDb = new Proxy(
    {},
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        const value = Reflect.get(actual.readDb, prop, actual.readDb);
        return typeof value === 'function' ? value.bind(actual.readDb) : value;
      },
    }
  );
  return { ...actual, readDb };
});

beforeEach(async () => {
  await cleanupDbForTest();
});

async function unblockedMatches(domains: string[]): Promise<string[]> {
  const matchedHosts = await findBlacklistedEmailHosts(domains);
  if (matchedHosts.length === 0) return [];
  const rows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        isNull(kilocode_users.blocked_reason),
        isNull(kilocode_users.blocked_at),
        blacklistedHostCondition(matchedHosts)
      )
    );
  return rows.map(r => r.id);
}

describe('emailDomainMatchesBlacklist', () => {
  it('matches canonical and Unicode spellings of IDN domains', () => {
    const canonical = new Set(['xn--mnchen-3ya.example.test']);
    expect(emailDomainMatchesBlacklist('mail.münchen.example.test', canonical)).toBe(true);
    expect(emailDomainMatchesBlacklist('mail.xn--mnchen-3ya.example.test', canonical)).toBe(true);
  });
});

describe('findBlacklistedEmailHosts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs the grouped scan on an explicit database handle', async () => {
    await insertTestUser({ google_user_email: 'a@mailinator.com', email_domain: 'mailinator.com' });
    const originalSelect = readDb.select.bind(readDb);
    const replicaSelect = jest.spyOn(readDb, 'select').mockImplementation(originalSelect);
    const primarySelect = jest.spyOn(db, 'select');

    const rows = await findBlacklistedEmailHosts(['mailinator.com'], readDb);

    expect(rows).toEqual([
      { email_host: 'mailinator.com', email_domain: 'mailinator.com', count: 1 },
    ]);
    expect(primarySelect).not.toHaveBeenCalled();
    expect(replicaSelect).toHaveBeenCalledTimes(1);
  });

  it('defaults to the primary database when no handle is supplied', async () => {
    await insertTestUser({ google_user_email: 'a@mailinator.com', email_domain: 'mailinator.com' });
    const originalSelect = readDb.select.bind(readDb);
    const replicaSelect = jest.spyOn(readDb, 'select').mockImplementation(originalSelect);
    const primarySelect = jest.spyOn(db, 'select');

    const rows = await findBlacklistedEmailHosts(['mailinator.com']);

    expect(rows).toEqual([
      { email_host: 'mailinator.com', email_domain: 'mailinator.com', count: 1 },
    ]);
    expect(primarySelect).toHaveBeenCalledTimes(1);
    expect(replicaSelect).not.toHaveBeenCalled();
  });

  it('returns each matching host once with its unblocked user count', async () => {
    await insertTestUser({ google_user_email: 'a@mailinator.com', email_domain: 'mailinator.com' });
    await insertTestUser({ google_user_email: 'b@mailinator.com', email_domain: 'mailinator.com' });
    await insertTestUser({ google_user_email: 'c@legit.com', email_domain: 'legit.com' });

    const rows = await findBlacklistedEmailHosts(['mailinator.com']);

    expect(rows).toEqual([
      { email_host: 'mailinator.com', email_domain: 'mailinator.com', count: 2 },
    ]);
  });

  it('matches users whose email_domain equals a blacklist entry', async () => {
    const user = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });
    const other = await insertTestUser({
      google_user_email: 'b@legit.com',
      email_domain: 'legit.com',
    });

    const matches = await unblockedMatches(['mailinator.com']);

    expect(matches).toContain(user.id);
    expect(matches).not.toContain(other.id);
  });

  it('matches users whose email_domain is a subdomain of a blacklist entry', async () => {
    // The extractEmailDomain helper normalises most emails to their registrable
    // domain, but a few corner cases (e.g. public-suffix-list leaves like
    // `someone.github.io`) legitimately store a subdomain. Cover that case.
    const user = await insertTestUser({
      google_user_email: 'a@evil.mailinator.com',
      email_domain: 'evil.mailinator.com',
    });

    const matches = await unblockedMatches(['mailinator.com']);

    expect(matches).toContain(user.id);
  });

  it('matches strict subdomain email_domain rows for private PSL leaves and invalid fallbacks', async () => {
    const privateSuffixLeafDomain = 'someone.github.io';
    const invalidFallbackHost = 'sub.localhost';
    const privateSuffixLeaf = await insertTestUser({
      google_user_email: `user@${privateSuffixLeafDomain}`,
      email_domain: privateSuffixLeafDomain,
    });
    const invalidFallback = await insertTestUser({
      google_user_email: `user@${invalidFallbackHost}`,
      email_domain: `${invalidFallbackHost}.invalid`,
    });

    expect(await unblockedMatches(['github.io'])).toContain(privateSuffixLeaf.id);
    expect(await unblockedMatches(['localhost'])).toContain(invalidFallback.id);
  });

  it('matches invalid fallback rows under a resolvable blacklist parent', async () => {
    const exactFallback = await insertTestUser({
      google_user_email: 'user@example.com',
      email_domain: 'example.com.invalid',
    });
    const fallback = await insertTestUser({
      google_user_email: 'user@sub.example.com',
      email_domain: 'sub.example.com.invalid',
    });
    const other = await insertTestUser({
      google_user_email: 'user@example.org',
      email_domain: 'example.org',
    });

    const matches = await unblockedMatches(['example.com']);

    expect(matches).toContain(exactFallback.id);
    expect(matches).toContain(fallback.id);
    expect(matches).not.toContain(other.id);
  });

  it('does not widen a subdomain blacklist entry to unrelated sibling subdomains', async () => {
    const unrelated = await insertTestUser({
      google_user_email: 'a@evil.example.com',
      email_domain: 'evil.example.com',
    });
    const matchingDescendant = await insertTestUser({
      google_user_email: 'a@sub.mail.example.com',
      email_domain: 'sub.mail.example.com',
    });

    const matches = await unblockedMatches(['mail.example.com']);

    expect(matches).not.toContain(unrelated.id);
    expect(matches).toContain(matchingDescendant.id);
  });

  it('matches stored domains whose compatibility spelling maps to uppercase ASCII', async () => {
    const exact = await insertTestUser({
      google_user_email: 'a@example.test',
      email_domain: '𝐄xample.test',
    });
    const nested = await insertTestUser({
      google_user_email: 'a@sub.example.test',
      email_domain: 'sub.𝐄xample.test',
    });

    expect(await unblockedMatches(['example.test'])).toEqual(
      expect.arrayContaining([exact.id, nested.id])
    );
  });

  it('matches compatibility-spelled stored email domains', async () => {
    const fullwidth = await insertTestUser({
      google_user_email: 'a@example.test',
      email_domain: 'ｅｘａｍｐｌｅ.test',
    });
    const ligature = await insertTestUser({
      google_user_email: 'a@fi.example.test',
      email_domain: 'ﬁ.example.test',
    });

    expect(await unblockedMatches(['example.test', 'fi.example.test'])).toEqual(
      expect.arrayContaining([fullwidth.id, ligature.id])
    );
  });

  it('is case-insensitive on stored email_domain values', async () => {
    const user = await insertTestUser({
      google_user_email: 'a@Example.COM',
      email_domain: 'EXAMPLE.COM',
    });

    const matches = await unblockedMatches(['example.com']);

    expect(matches).toContain(user.id);
  });

  it('does not match on label-boundary mismatches', async () => {
    const user = await insertTestUser({
      google_user_email: 'a@notmailinator.com',
      email_domain: 'notmailinator.com',
    });

    const matches = await unblockedMatches(['mailinator.com']);

    expect(matches).not.toContain(user.id);
  });

  it('is case-insensitive on blacklist entries', async () => {
    const user = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });

    const matches = await unblockedMatches(['MAILINATOR.COM']);

    expect(matches).toContain(user.id);
  });

  it('excludes users that already have a blocked_reason set', async () => {
    const alreadyBlocked = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
      blocked_reason: 'abuse',
    });
    const unblocked = await insertTestUser({
      google_user_email: 'b@mailinator.com',
      email_domain: 'mailinator.com',
    });

    const matches = await unblockedMatches(['mailinator.com']);

    expect(matches).not.toContain(alreadyBlocked.id);
    expect(matches).toContain(unblocked.id);
  });

  it('matches users with a null email_domain by their email host', async () => {
    const legacy = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: null,
    });
    const other = await insertTestUser({
      google_user_email: 'a@legit.com',
      email_domain: null,
    });
    const notAnAddress = await insertTestUser({
      google_user_email: 'mailinator.com',
      email_domain: null,
    });

    const matches = await unblockedMatches(['mailinator.com']);

    expect(matches).toContain(legacy.id);
    expect(matches).not.toContain(other.id);
    expect(matches).not.toContain(notAnAddress.id);
  });

  it('matches a blacklist entry below the registrable domain without its siblings', async () => {
    const onSubdomain = await insertTestUser({
      google_user_email: 'a@Mail.example.com',
      email_domain: 'example.com',
    });
    const onSibling = await insertTestUser({
      google_user_email: 'a@example.com',
      email_domain: 'example.com',
    });

    const matches = await unblockedMatches(['mail.example.com']);

    expect(matches).toContain(onSubdomain.id);
    expect(matches).not.toContain(onSibling.id);
  });

  it('matches against multiple blacklist entries', async () => {
    const a = await insertTestUser({
      google_user_email: 'a@spam.org',
      email_domain: 'spam.org',
    });
    const b = await insertTestUser({
      google_user_email: 'b@mailinator.com',
      email_domain: 'mailinator.com',
    });
    const c = await insertTestUser({
      google_user_email: 'c@legit.com',
      email_domain: 'legit.com',
    });

    const matches = await unblockedMatches(['mailinator.com', 'spam.org']);

    expect(matches).toContain(a.id);
    expect(matches).toContain(b.id);
    expect(matches).not.toContain(c.id);
  });

  it('matches nothing when the blacklist is empty', async () => {
    await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });

    const matches = await unblockedMatches([]);

    expect(matches).toEqual([]);
  });

  it('ignores whitespace and casing in blacklist entries', async () => {
    const user = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });

    const matches = await unblockedMatches(['  MAILINATOR.COM  ']);

    expect(matches).toContain(user.id);
  });

  it('handles a list large enough to exceed the bind-parameter limit', async () => {
    const user = await insertTestUser({
      google_user_email: 'a@mailinator.com',
      email_domain: 'mailinator.com',
    });
    const filler = Array.from({ length: 35_000 }, (_, i) => `filler-${i}.example`);

    const matches = await unblockedMatches([...filler, 'mailinator.com']);

    expect(matches).toContain(user.id);
  });
});

describe('backfillBlockBlacklistedDomainsBatch', () => {
  it('blocks matching users, rotates their api_token_pepper, and revokes their device sessions', async () => {
    const admin = await insertTestUser({ is_admin: true });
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
    await db.insert(device_sessions).values([
      { kilo_user_id: target.id, user_agent: 'DomainBlockTest/1.0' },
      { kilo_user_id: safe.id, user_agent: 'DomainBlockTest/1.0' },
    ]);

    jest
      .mocked(closeBlockedAccounts)
      .mockResolvedValueOnce({ 'session-ingest': 1, 'event-service': 0 });
    const result = await backfillBlockBlacklistedDomainsBatch({
      actorId: admin.id,
      domains: ['mailinator.com'],
    });
    expect(result).toMatchObject({
      processed: 1,
      unconfirmedClosures: { 'session-ingest': 1, 'event-service': 0 },
    });

    const rows = await db
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
        api_token_pepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [target.id, safe.id]));
    const byId = new Map(rows.map(r => [r.id, r]));

    const blocked = byId.get(target.id);
    expect(blocked?.blocked_reason).toBe('domainblocked');
    expect(blocked?.blocked_by_kilo_user_id).toBe(admin.id);
    expect(blocked?.api_token_pepper).toEqual(expect.any(String));
    expect(blocked?.api_token_pepper).not.toBe('initial-pepper');

    // Non-matching users are untouched.
    const untouched = byId.get(safe.id);
    expect(untouched?.blocked_reason).toBeNull();
    expect(untouched?.api_token_pepper).toBe('safe-pepper');

    const sessions = await db.query.device_sessions.findMany({
      where: inArray(device_sessions.kilo_user_id, [target.id, safe.id]),
      columns: { kilo_user_id: true, revoked_at: true, revoked_reason: true },
    });
    expect(sessions).toHaveLength(2);
    expect(sessions).toContainEqual({
      kilo_user_id: target.id,
      revoked_at: expect.any(String),
      revoked_reason: 'user_blocked',
    });
    expect(sessions).toContainEqual({
      kilo_user_id: safe.id,
      revoked_at: null,
      revoked_reason: null,
    });
  });

  it('does not block admin accounts', async () => {
    const adminUser = await insertTestUser({
      google_user_email: 'admin@mailinator.com',
      email_domain: 'mailinator.com',
      is_admin: true,
    });

    const result = await backfillBlockBlacklistedDomainsBatch({
      actorId: adminUser.id,
      domains: ['mailinator.com'],
    });
    expect(result.processed).toBe(0);

    const [row] = await db
      .select({ blocked_reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, adminUser.id));
    expect(row.blocked_reason).toBeNull();
  });

  it('does not overwrite or re-rotate an already-blocked user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const already = await insertTestUser({
      google_user_email: 'c@mailinator.com',
      email_domain: 'mailinator.com',
      blocked_reason: 'prior reason',
      api_token_pepper: 'prior-pepper',
    });

    const result = await backfillBlockBlacklistedDomainsBatch({
      actorId: admin.id,
      domains: ['mailinator.com'],
    });
    expect(result.processed).toBe(0);

    const [row] = await db
      .select({
        blocked_reason: kilocode_users.blocked_reason,
        api_token_pepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, already.id));
    expect(row.blocked_reason).toBe('prior reason');
    expect(row.api_token_pepper).toBe('prior-pepper');
  });

  it('excludes a timestamp-only block from candidate discovery and updates', async () => {
    const user = await insertTestUser({
      google_user_email: 'timestamp-only@mailinator.com',
      email_domain: 'mailinator.com',
      blocked_at: '2025-01-01T00:00:00.000Z',
      api_token_pepper: 'prior-pepper',
    });

    expect(await findBlacklistedEmailHosts(['mailinator.com'])).toEqual([]);
    expect(
      await backfillBlockBlacklistedDomainsBatch({ actorId: null, domains: ['mailinator.com'] })
    ).toEqual({
      processed: 0,
      remaining: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) })
    ).toMatchObject({
      blocked_at: user.blocked_at,
      blocked_reason: null,
      api_token_pepper: 'prior-pepper',
    });
  });
});

it('returns remaining without starting a batch that cannot fit the deadline', async () => {
  const user = await insertTestUser({
    google_user_email: 'user-1@example.com',
    email_domain: 'example.com',
  });
  const result = await backfillBlockBlacklistedDomainsBatch({
    actorId: null,
    domains: ['example.com'],
    deadlineAt: Date.now() + 10_000,
  });
  expect(result).toMatchObject({ processed: 0, remaining: true });
  const row = await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) });
  expect(row?.blocked_at).toBeNull();
});
