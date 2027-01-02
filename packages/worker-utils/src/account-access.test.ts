import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
} from '@kilocode/db/schema';
import {
  EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS,
  blacklistDomainSpellings,
  canSpendPaidUsage,
  canonicalizeBlacklistDomain,
  createEmailDomainBlacklistCache,
  dailyAllowanceLimitJoinCondition,
  dailyAllowanceUsageJoinCondition,
  emailDomainSuffixes,
  findBlacklistedDomains,
  findOrganizationMemberBalanceRow,
  findOrganizationMemberDisplayBalanceRow,
  findOrganizationMemberDisplayBalanceWithAccessRow,
  findOrganizationPayerFamily,
  isBlockedAccount,
  isEmailBlacklistedByDomain,
  isMemberBalanceEligibleRole,
  memberBalanceEligibilityCondition,
  monthlyAllowanceLimitJoinCondition,
  monthlyAllowanceUsageJoinCondition,
  organizationMemberBalance,
  requestOrganizationId,
} from './account-access';

const organization = { total_microdollars_acquired: 5_000, microdollars_used: 1_000 };

describe('account access rules', () => {
  it('treats an account as blocked when either blocked column is set', () => {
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

  it('lets a signed organization claim win over the mutable header', () => {
    expect(requestOrganizationId('signed-org', 'header-org')).toBe('signed-org');
    expect(requestOrganizationId(undefined, 'header-org')).toBe('header-org');
    expect(requestOrganizationId(undefined, null)).toBeUndefined();
  });

  it('ignores member limits for seat-based organizations and unlimited members', () => {
    const limited = { microdollar_limit: 500, microdollar_usage: 500 };
    expect(organizationMemberBalance({ ...organization, ...limited, require_seats: true })).toEqual(
      { balanceMicrodollars: 4_000, limitedByUserAllowance: false }
    );
    expect(
      organizationMemberBalance({
        ...organization,
        microdollar_limit: null,
        microdollar_usage: null,
        require_seats: false,
      })
    ).toEqual({ balanceMicrodollars: 4_000, limitedByUserAllowance: false });
  });

  it('caps a limited member at the smaller of allowance and organization balance', () => {
    expect(
      organizationMemberBalance({
        ...organization,
        microdollar_limit: 1_500,
        microdollar_usage: 500,
        require_seats: false,
      })
    ).toEqual({ balanceMicrodollars: 1_000, limitedByUserAllowance: false });
    expect(
      organizationMemberBalance({
        ...organization,
        microdollar_limit: 9_000,
        microdollar_usage: null,
        require_seats: false,
      })
    ).toEqual({ balanceMicrodollars: 4_000, limitedByUserAllowance: false });
    expect(
      organizationMemberBalance({
        ...organization,
        microdollar_limit: 500,
        microdollar_usage: 700,
        require_seats: false,
      })
    ).toEqual({ balanceMicrodollars: -200, limitedByUserAllowance: true });
  });

  it('enforces daily and monthly limits for bot users even on seat-based organizations', () => {
    expect(
      organizationMemberBalance({
        ...organization,
        require_seats: true,
        is_bot: true,
        microdollar_limit: 1_500,
        microdollar_usage: 500,
        monthly_microdollar_limit: 3_000,
        monthly_microdollar_usage: 2_500,
      })
    ).toEqual({ balanceMicrodollars: 500, limitedByUserAllowance: false });

    expect(
      organizationMemberBalance({
        ...organization,
        require_seats: true,
        is_bot: true,
        microdollar_limit: 1_500,
        microdollar_usage: 1_500,
        monthly_microdollar_limit: 10_000,
        monthly_microdollar_usage: 1_500,
      })
    ).toEqual({ balanceMicrodollars: 0, limitedByUserAllowance: true });

    expect(
      organizationMemberBalance({
        ...organization,
        require_seats: true,
        is_bot: true,
        microdollar_limit: null,
        microdollar_usage: null,
        monthly_microdollar_limit: 2_000,
        monthly_microdollar_usage: 2_400,
      })
    ).toEqual({ balanceMicrodollars: -400, limitedByUserAllowance: true });

    expect(
      organizationMemberBalance({
        ...organization,
        require_seats: true,
        is_bot: true,
        microdollar_limit: null,
        microdollar_usage: null,
        monthly_microdollar_limit: null,
        monthly_microdollar_usage: null,
      })
    ).toEqual({ balanceMicrodollars: 4_000, limitedByUserAllowance: false });
  });

  it('requires a positive balance for paid usage', () => {
    expect(canSpendPaidUsage(0.000001)).toBe(true);
    expect(canSpendPaidUsage(0)).toBe(false);
    expect(canSpendPaidUsage(-1)).toBe(false);
  });

  it('blocks a listed email domain and its subdomains, case-insensitively', () => {
    const domains = ['Spam.com'];
    expect(isEmailBlacklistedByDomain('user@SPAM.com', domains)).toBe(true);
    expect(isEmailBlacklistedByDomain('user@mail.spam.com', domains)).toBe(true);
    expect(isEmailBlacklistedByDomain('user@notspam.com', domains)).toBe(false);
    expect(isEmailBlacklistedByDomain('spam.com@legitimate.org', domains)).toBe(false);
    expect(isEmailBlacklistedByDomain('user@spam.com', undefined)).toBe(false);
  });

  it('matches a list entry that sits several labels above the host', () => {
    expect(isEmailBlacklistedByDomain('user@a.b.c.spam.com', ['spam.com'])).toBe(true);
    expect(isEmailBlacklistedByDomain('user@a.b.c.spam.com', ['b.c.spam.com'])).toBe(true);
    expect(isEmailBlacklistedByDomain('user@a.b.c.spam.com', ['c.spam.com.other.org'])).toBe(false);
  });

  it('does not reuse an index built for a different list', () => {
    expect(isEmailBlacklistedByDomain('user@spam.com', ['spam.com'])).toBe(true);
    expect(isEmailBlacklistedByDomain('user@spam.com', ['safe.com'])).toBe(false);
    expect(isEmailBlacklistedByDomain('user@spam.com', ['spam.com'])).toBe(true);
  });

  it('matches a bare host only through a dotted suffix', () => {
    expect(isEmailBlacklistedByDomain('spam.com', ['spam.com'])).toBe(false);
    expect(isEmailBlacklistedByDomain('a.spam.com', ['spam.com'])).toBe(true);
  });

  it('matches a bare TLD entry against every address on that TLD', () => {
    expect(isEmailBlacklistedByDomain('user@example.asia', ['asia'])).toBe(true);
    // A host equal to the entry also matches; only off-boundary suffixes do not.
    expect(isEmailBlacklistedByDomain('user@asia', ['asia'])).toBe(true);
    expect(isEmailBlacklistedByDomain('user@notasia.com', ['asia'])).toBe(false);
  });

  it('matches IDN addresses and entries in either U-label or A-label form', () => {
    expect(
      isEmailBlacklistedByDomain('user@münchen.example.test', ['xn--mnchen-3ya.example.test'])
    ).toBe(true);
    expect(
      isEmailBlacklistedByDomain('user@xn--mnchen-3ya.example.test', ['münchen.example.test'])
    ).toBe(true);
    expect(
      isEmailBlacklistedByDomain('user@mu\u0308nchen.example.test', ['münchen.example.test'])
    ).toBe(true);
    expect(
      isEmailBlacklistedByDomain('user@example.भारत.example.test', ['भारत.example.test'])
    ).toBe(true);
    expect(
      isEmailBlacklistedByDomain('user@example.xn--h2brj9c.example.test', ['भारत.example.test'])
    ).toBe(true);
    expect(isEmailBlacklistedByDomain('user@example.example.test', ['भारत.example.test'])).toBe(
      false
    );
  });
});

const dialect = new PgDialect();

function renderSql(fragment: SQL) {
  const query = dialect.sqlToQuery(fragment);
  return { sql: query.sql, params: query.params };
}

// Captures the family lateral passed to `innerJoinLateral` by either payer-family reader.
function familyQueryDb() {
  const laterals: SQL[] = [];
  const chain: Record<string, unknown> = {};
  const returnChain = () => chain;
  Object.assign(chain, {
    from: returnChain,
    $dynamic: returnChain,
    innerJoinLateral: (lateral: SQL) => {
      laterals.push(lateral);
      return chain;
    },
    innerJoin: returnChain,
    leftJoin: returnChain,
    where: returnChain,
    limit: async () => [],
  });
  return { db: { select: () => chain } as never, laterals };
}

async function expectCanonicalSsoDomainQuery(run: (db: never) => Promise<unknown>) {
  const { db, laterals } = familyQueryDb();

  await run(db);

  expect(laterals).toHaveLength(1);
  const rendered = dialect.sqlToQuery(laterals[0]!).sql;
  expect(rendered).toContain('organization_sso_domains');
  expect(rendered).toContain('min(sso.domain)');
  expect(rendered).not.toContain('root.sso_domain');
}

describe('organization payer family query', () => {
  it('findOrganizationPayerFamily reads canonical organization_sso_domains', () =>
    expectCanonicalSsoDomainQuery(db => findOrganizationPayerFamily(db, 'org')));

  it('findOrganizationMemberBalanceRow reads canonical organization_sso_domains', () =>
    expectCanonicalSsoDomainQuery(db => findOrganizationMemberBalanceRow(db, 'org', 'user')));

  it('findOrganizationMemberDisplayBalanceRow skips the payer family lateral', async () => {
    const { db, laterals } = familyQueryDb();
    await findOrganizationMemberDisplayBalanceRow(db, 'org', 'user');
    expect(laterals).toHaveLength(0);
  });

  it('findOrganizationMemberDisplayBalanceRow does strictly less structural SQL work than the full reader', async () => {
    async function structuralWork(
      run: (db: never) => Promise<unknown>
    ): Promise<{ columns: number; joins: number; work: number }> {
      const state = { columns: 0, joins: 0 };
      const chain: Record<string, unknown> = {};
      const returnChain = () => chain;
      Object.assign(chain, {
        from: returnChain,
        $dynamic: returnChain,
        innerJoin: () => {
          state.joins += 1;
          return chain;
        },
        leftJoin: () => {
          state.joins += 1;
          return chain;
        },
        innerJoinLateral: () => {
          state.joins += 1;
          return chain;
        },
        where: returnChain,
        limit: async () => [],
      });
      await run({
        select: (selection: Record<string, unknown>) => {
          state.columns = Object.keys(selection).length;
          return chain;
        },
      } as never);
      return { ...state, work: state.columns + state.joins };
    }

    const display = await structuralWork(db =>
      findOrganizationMemberDisplayBalanceRow(db, 'org', 'user')
    );
    const full = await structuralWork(db => findOrganizationMemberBalanceRow(db, 'org', 'user'));

    expect(display.columns).toBeLessThan(full.columns);
    expect(display.joins).toBeLessThan(full.joins);
    expect(display.work).toBeLessThan(full.work);
  });
});

const ELIGIBLE_BALANCE_ROW = {
  directRole: 'member',
  inheritedRole: null,
  microdollar_limit: 5_000_000,
  microdollar_usage: 1_000_000,
  monthly_microdollar_limit: 2_000_000,
  monthly_microdollar_usage: 500_000,
  total_microdollars_acquired: 50_000_000,
  microdollars_used: 12_500_000,
  require_seats: false,
  next_credit_expiration_at: null,
} as const;

function capturingQueryDb(rows: Record<string, unknown>[] = []) {
  const joins: { table: unknown; condition: unknown }[] = [];
  let whereCondition: unknown;
  const chain: Record<string, unknown> = {};
  const returnChain = () => chain;
  Object.assign(chain, {
    from: returnChain,
    $dynamic: returnChain,
    innerJoinLateral: returnChain,
    innerJoin: (table: unknown, condition: unknown) => {
      joins.push({ table, condition });
      return chain;
    },
    leftJoin: (table: unknown, condition: unknown) => {
      joins.push({ table, condition });
      return chain;
    },
    where: (condition: unknown) => {
      whereCondition = condition;
      return chain;
    },
    limit: async () => rows,
  });
  return { db: { select: () => chain } as never, joins, where: () => whereCondition };
}

describe('member balance eligibility and allowance helpers', () => {
  it('allows only non-billing direct roles to spend within the member allowance', () => {
    expect(isMemberBalanceEligibleRole('owner')).toBe(true);
    expect(isMemberBalanceEligibleRole('admin')).toBe(true);
    expect(isMemberBalanceEligibleRole('member')).toBe(true);
    expect(isMemberBalanceEligibleRole('billing_manager')).toBe(false);
    expect(isMemberBalanceEligibleRole(null)).toBe(false);
    expect(isMemberBalanceEligibleRole(undefined)).toBe(false);
  });

  it('renders the shared eligibility and UTC allowance join predicates', () => {
    expect(renderSql(memberBalanceEligibilityCondition(organization_memberships.role))).toEqual({
      sql: '("organization_memberships"."role" is not null and "organization_memberships"."role" not in ($1))',
      params: ['billing_manager'],
    });
    expect(renderSql(dailyAllowanceLimitJoinCondition(organization_user_limits, 'user-1'))).toEqual(
      {
        sql: '("organization_user_limits"."organization_id" = "organizations"."id" and "organization_user_limits"."kilo_user_id" = $1 and "organization_user_limits"."limit_type" = $2)',
        params: ['user-1', 'daily'],
      }
    );
    expect(renderSql(dailyAllowanceUsageJoinCondition(organization_user_usage, 'user-1'))).toEqual({
      sql: '("organization_user_usage"."organization_id" = "organizations"."id" and "organization_user_usage"."kilo_user_id" = $1 and "organization_user_usage"."limit_type" = $2 and "organization_user_usage"."usage_date" = (now() AT TIME ZONE \'UTC\')::date)',
      params: ['user-1', 'daily'],
    });
    expect(
      renderSql(monthlyAllowanceLimitJoinCondition(organization_user_limits, 'user-1'))
    ).toEqual({
      sql: '("organization_user_limits"."organization_id" = "organizations"."id" and "organization_user_limits"."kilo_user_id" = $1 and "organization_user_limits"."limit_type" = $2)',
      params: ['user-1', 'monthly'],
    });
    expect(
      renderSql(monthlyAllowanceUsageJoinCondition(organization_user_usage, 'user-1'))
    ).toEqual({
      sql: '("organization_user_usage"."organization_id" = "organizations"."id" and "organization_user_usage"."kilo_user_id" = $1 and "organization_user_usage"."limit_type" = $2 and "organization_user_usage"."usage_date" = date_trunc(\'month\', now() AT TIME ZONE \'UTC\')::date)',
      params: ['user-1', 'monthly'],
    });
  });

  it('full member balance query uses the shared eligibility and UTC allowance predicates', async () => {
    const { db, joins, where } = capturingQueryDb();
    await findOrganizationMemberBalanceRow(db, 'org-1', 'user-1');

    const renderedJoins = joins.map(join => dialect.sqlToQuery(join.condition as SQL).sql);
    expect(renderedJoins).toEqual([
      '"organization_memberships"."organization_id" = "organizations"."id"',
      '"kilocode_users"."id" = "organization_memberships"."kilo_user_id"',
      '("organization_user_limits"."organization_id" = "organizations"."id" and "organization_user_limits"."kilo_user_id" = $1 and "organization_user_limits"."limit_type" = $2)',
      '("organization_user_usage"."organization_id" = "organizations"."id" and "organization_user_usage"."kilo_user_id" = $1 and "organization_user_usage"."limit_type" = $2 and "organization_user_usage"."usage_date" = (now() AT TIME ZONE \'UTC\')::date)',
      '("monthly_organization_user_limits"."organization_id" = "organizations"."id" and "monthly_organization_user_limits"."kilo_user_id" = $1 and "monthly_organization_user_limits"."limit_type" = $2)',
      '("monthly_organization_user_usage"."organization_id" = "organizations"."id" and "monthly_organization_user_usage"."kilo_user_id" = $1 and "monthly_organization_user_usage"."limit_type" = $2 and "monthly_organization_user_usage"."usage_date" = date_trunc(\'month\', now() AT TIME ZONE \'UTC\')::date)',
    ]);
    const renderedWhere = dialect.sqlToQuery(where() as SQL);
    expect(renderedWhere.sql).toContain(
      '"organization_memberships"."role" is not null and "organization_memberships"."role" not in ('
    );
    expect(renderedWhere.params).toContain('billing_manager');
  });

  it('display balance access reader excludes billing managers and joins monthly limits only for bots', async () => {
    const billingManager = capturingQueryDb([
      { ...ELIGIBLE_BALANCE_ROW, directRole: 'billing_manager' },
    ]);
    await expect(
      findOrganizationMemberDisplayBalanceWithAccessRow(billingManager.db, 'org-1', 'user-1', false)
    ).resolves.toEqual({ hasAccess: true, displayBalanceRow: null });
    const humanJoins = billingManager.joins.map(
      join => dialect.sqlToQuery(join.condition as SQL).sql
    );
    expect(humanJoins.some(sqlText => sqlText.includes('monthly_organization_user_limits'))).toBe(
      false
    );
    expect(humanJoins.some(sqlText => sqlText.includes("(now() AT TIME ZONE 'UTC')::date"))).toBe(
      true
    );

    const bot = capturingQueryDb([ELIGIBLE_BALANCE_ROW]);
    await expect(
      findOrganizationMemberDisplayBalanceWithAccessRow(bot.db, 'org-1', 'user-1', true)
    ).resolves.toMatchObject({
      hasAccess: true,
      displayBalanceRow: {
        microdollar_limit: 5_000_000,
        monthly_microdollar_limit: 2_000_000,
        is_bot: true,
      },
    });
    const botJoins = bot.joins.map(join => dialect.sqlToQuery(join.condition as SQL).sql);
    expect(botJoins.some(sqlText => sqlText.includes('monthly_organization_user_limits'))).toBe(
      true
    );
    expect(
      botJoins.some(sqlText =>
        sqlText.includes("date_trunc('month', now() AT TIME ZONE 'UTC')::date")
      )
    ).toBe(true);
  });
});

// Answers `select domain from blacklisted_domains where domain in (...)` from the given rows,
// recording each lookup's rendered SQL and domains.
function blacklistDb(blockedDomains: readonly string[], options: { fail?: () => boolean } = {}) {
  const lookups: { sql: string; domains: string[] }[] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: async (condition: SQL) => {
          const query = dialect.sqlToQuery(condition);
          const domains = query.params.map(String);
          lookups.push({ sql: query.sql, domains });
          if (options.fail?.()) throw new Error('database unavailable');
          return domains
            .filter(domain => blockedDomains.includes(domain))
            .map(domain => ({ domain }));
        },
      }),
    }),
  };
  return { db: db as never, lookups };
}

describe('emailDomainSuffixes', () => {
  it('lists the host and its label-boundary suffixes, longest first and lowercased', () => {
    expect(emailDomainSuffixes('user@a.b.com')).toEqual(['a.b.com', 'b.com', 'com']);
    expect(emailDomainSuffixes('User@Mail.EXAMPLE.com')).toEqual([
      'mail.example.com',
      'example.com',
      'com',
    ]);
    expect(emailDomainSuffixes('user@localhost')).toEqual(['localhost']);
  });

  it('takes the host after the last @', () => {
    expect(emailDomainSuffixes('spam.com@legit.org')).toEqual(['legit.org', 'org']);
  });

  it('canonicalizes IDN hosts to their ASCII Punycode suffixes', () => {
    expect(emailDomainSuffixes('user@münchen.example.test')).toEqual([
      'xn--mnchen-3ya.example.test',
      'example.test',
      'test',
    ]);
    expect(emailDomainSuffixes('user@mu\u0308nchen.example.test')).toEqual([
      'xn--mnchen-3ya.example.test',
      'example.test',
      'test',
    ]);
    expect(emailDomainSuffixes('user@xn--mnchen-3ya.example.test')).toEqual([
      'xn--mnchen-3ya.example.test',
      'example.test',
      'test',
    ]);
    expect(emailDomainSuffixes('user@example.भारत.example.test')).toEqual([
      'example.xn--h2brj9c.example.test',
      'xn--h2brj9c.example.test',
      'example.test',
      'test',
    ]);
  });

  it('yields only dotted suffixes for an address without @', () => {
    expect(emailDomainSuffixes('something.evil.com')).toEqual(['evil.com', 'com']);
    expect(emailDomainSuffixes('evil')).toEqual([]);
  });

  it('yields nothing for an empty host and skips the empty suffix after a trailing dot', () => {
    expect(emailDomainSuffixes('')).toEqual([]);
    expect(emailDomainSuffixes('user@')).toEqual([]);
    expect(emailDomainSuffixes('user@evil.com.')).toEqual(['evil.com.', 'com.']);
  });

  it('skips suffixes longer than a DNS name', () => {
    const longestName = `${'a'.repeat(249)}.com`;
    expect(longestName).toHaveLength(253);
    expect(emailDomainSuffixes(`user@${longestName}`)).toEqual([longestName, 'com']);
    expect(emailDomainSuffixes(`user@x.${longestName}`)).toEqual([longestName, 'com']);
    expect(emailDomainSuffixes(`user@a${longestName}`)).toEqual(['com']);
  });

  it('bounds the suffixes of a very long host and still finds its short suffixes', () => {
    const host = `${'a.'.repeat(100_000)}evil.com`;
    const started = performance.now();
    const suffixes = emailDomainSuffixes(`user@${host}`);
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(suffixes.every(suffix => suffix.length <= 253)).toBe(true);
    // 'com', 'evil.com', and each 'a.'-prefixed suffix that fits in 253 characters.
    expect(suffixes).toHaveLength(124);
    expect(suffixes.slice(-3)).toEqual(['a.evil.com', 'evil.com', 'com']);
  });
});

describe('email domain blacklist lookups', () => {
  it('blocks an address whose parent domain is listed, in bounded IN lookups', async () => {
    const { db, lookups } = blacklistDb(['example.com']);
    const cache = createEmailDomainBlacklistCache();

    expect(await cache.isBlacklisted(db, 'dev@Mail.Example.com')).toBe(true);
    expect(lookups.length).toBeGreaterThan(0);
    for (const lookup of lookups) {
      expect(lookup.sql).toMatch(/^"blacklisted_domains"\."domain" in \(/);
      expect(lookup.domains.length).toBeLessThanOrEqual(1000);
    }
    expect(lookups.flatMap(lookup => lookup.domains)).toEqual(
      expect.arrayContaining([
        'mail.example.com',
        'ｍａｉｌ.example.com',
        'mail.ｅｘａｍｐｌｅ.com',
        'mail.example.ｃｏｍ',
        'ｍａｉｌ.ｅｘａｍｐｌｅ.ｃｏｍ',
        'example.com',
        'ｅｘａｍｐｌｅ.com',
        'example.ｃｏｍ',
        'ｅｘａｍｐｌｅ.ｃｏｍ',
        'com',
        'ｃｏｍ',
      ])
    );
  });

  it('admits an address whose suffixes are not listed', async () => {
    const { db } = blacklistDb(['example.com']);
    const cache = createEmailDomainBlacklistCache();

    expect(await cache.isBlacklisted(db, 'dev@notexample.com')).toBe(false);
    expect(await cache.isBlacklisted(db, 'example.com@legit.org')).toBe(false);
  });

  it('does not query for an address or domain list without suffixes', async () => {
    const { db, lookups } = blacklistDb(['example.com']);
    const cache = createEmailDomainBlacklistCache();

    expect(await cache.isBlacklisted(db, 'user@')).toBe(false);
    expect(await findBlacklistedDomains(db, [])).toEqual(new Set());
    expect(lookups).toHaveLength(0);
  });

  it('finds which of several domains are listed in one lookup', async () => {
    const { db, lookups } = blacklistDb(['spam.com', 'junk.org']);

    expect(await findBlacklistedDomains(db, ['spam.com', 'legit.org', 'junk.org'])).toEqual(
      new Set(['spam.com', 'junk.org'])
    );
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.domains).toEqual(
      expect.arrayContaining([
        'spam.com',
        'ｓｐａｍ.com',
        'spam.ｃｏｍ',
        'ｓｐａｍ.ｃｏｍ',
        'legit.org',
        'ｌｅｇｉｔ.org',
        'legit.ｏｒｇ',
        'ｌｅｇｉｔ.ｏｒｇ',
        'junk.org',
        'ｊｕｎｋ.org',
        'junk.ｏｒｇ',
        'ｊｕｎｋ.ｏｒｇ',
      ])
    );
  });

  it('bounds each lookup to the chunk size for long suffix lists', async () => {
    const domains = Array.from({ length: 30 }, (_, index) => `a${index}.example.com`);
    const { db, lookups } = blacklistDb(['a7.example.com']);

    expect(await findBlacklistedDomains(db, domains)).toEqual(new Set(['a7.example.com']));
    expect(lookups.length).toBeGreaterThan(1);
    for (const lookup of lookups) {
      expect(lookup.domains.length).toBeLessThanOrEqual(1000);
      expect(lookup.sql).not.toMatch(/\$1001/);
    }
  });

  it('canonicalizes stored Unicode entries and queries both spellings', async () => {
    expect(canonicalizeBlacklistDomain('MÜNCHEN.example.test')).toBe('xn--mnchen-3ya.example.test');
    const spellings = new Set(blacklistDomainSpellings('xn--mnchen-3ya.example.test'));
    expect(spellings).toContain('münchen.example.test');
    expect(spellings).toContain('mu\u0308nchen.example.test');
    expect(new Set(blacklistDomainSpellings('example.test'))).toContain('ｅｘａｍｐｌｅ.test');
    expect(new Set(blacklistDomainSpellings('example.test'))).toContain('eｘample.test');
    expect(new Set(blacklistDomainSpellings('fi.example.test'))).toContain('ﬁ.example.test');
    expect(new Set(blacklistDomainSpellings('xn--mnchen-3ya.example.test'))).toContain(
      'münchen.ｅｘａｍｐｌｅ.test'
    );
    expect(new Set(blacklistDomainSpellings('xn--mnchen-3ya.xn--p1ai'))).toContain(
      'münchen.xn--p1ai'
    );
    const { db, lookups } = blacklistDb(['münchen.example.test']);

    expect(
      await findBlacklistedDomains(db, ['xn--mnchen-3ya.example.test', 'example.test'])
    ).toEqual(new Set(['xn--mnchen-3ya.example.test']));
    const queriedDomains = lookups.flatMap(lookup => lookup.domains);
    expect(queriedDomains).toContain('xn--mnchen-3ya.example.test');
    expect(queriedDomains).toContain('münchen.example.test');
  });

  it('matches compatibility and mixed-label legacy entries', async () => {
    expect(canonicalizeBlacklistDomain('🄴xample.test')).toBe('example.test');
    expect(isEmailBlacklistedByDomain('user@ⓔxample.test', ['example.test'])).toBe(true);
    const fullwidth = blacklistDb(['ｅｘａｍｐｌｅ.test']);
    expect(await findBlacklistedDomains(fullwidth.db, ['example.test'])).toEqual(
      new Set(['example.test'])
    );
    const symbol = blacklistDb(['🄴xample.test']);
    expect(await findBlacklistedDomains(symbol.db, ['example.test'])).toEqual(
      new Set(['example.test'])
    );
    const mixed = blacklistDb(['münchen.xn--p1ai']);
    expect(await findBlacklistedDomains(mixed.db, ['xn--mnchen-3ya.xn--p1ai'])).toEqual(
      new Set(['xn--mnchen-3ya.xn--p1ai'])
    );
    const partial = blacklistDb(['eｘample.test']);
    expect(await findBlacklistedDomains(partial.db, ['example.test'])).toEqual(
      new Set(['example.test'])
    );
    const partialMixed = blacklistDb(['eｘample.ｔest']);
    expect(await findBlacklistedDomains(partialMixed.db, ['example.test'])).toEqual(
      new Set(['example.test'])
    );
    const ligature = blacklistDb(['ﬁ.example.test']);
    expect(await findBlacklistedDomains(ligature.db, ['fi.example.test'])).toEqual(
      new Set(['fi.example.test'])
    );
  });
});

describe('createEmailDomainBlacklistCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers the same host from the cache within the TTL', async () => {
    const { db, lookups } = blacklistDb(['example.com']);
    const cache = createEmailDomainBlacklistCache();

    expect(await cache.isBlacklisted(db, 'a@mail.example.com')).toBe(true);
    const initialLookups = lookups.length;
    expect(initialLookups).toBeGreaterThan(0);
    expect(await cache.isBlacklisted(db, 'b@MAIL.example.com')).toBe(true);
    expect(lookups).toHaveLength(initialLookups);

    expect(await cache.isBlacklisted(db, 'a@example.com')).toBe(true);
    expect(lookups.length).toBeGreaterThan(initialLookups);
  });

  it('looks the host up again once the TTL has passed', async () => {
    let time = 0;
    const { db, lookups } = blacklistDb([]);
    const cache = createEmailDomainBlacklistCache({ now: () => time });

    await cache.isBlacklisted(db, 'dev@example.com');
    time = EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS - 1;
    await cache.isBlacklisted(db, 'dev@example.com');
    expect(lookups).toHaveLength(1);

    time = EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS;
    await cache.isBlacklisted(db, 'dev@example.com');
    expect(lookups).toHaveLength(2);
  });

  it('caches the answer once the first lookup resolves', async () => {
    const { db, lookups } = blacklistDb(['example.com']);
    const cache = createEmailDomainBlacklistCache();

    expect(await cache.isBlacklisted(db, 'a@example.com')).toBe(true);
    expect(lookups).toHaveLength(1);

    expect(await cache.isBlacklisted(db, 'b@example.com')).toBe(true);
    expect(lookups).toHaveLength(1);
  });

  it('expires answers on the system clock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { db, lookups } = blacklistDb([]);
    const cache = createEmailDomainBlacklistCache();

    await cache.isBlacklisted(db, 'dev@example.com');
    vi.setSystemTime(EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS - 1);
    await cache.isBlacklisted(db, 'dev@example.com');
    expect(lookups).toHaveLength(1);

    vi.setSystemTime(EMAIL_DOMAIN_BLACKLIST_CACHE_TTL_MS);
    await cache.isBlacklisted(db, 'dev@example.com');
    expect(lookups).toHaveLength(2);
  });

  it('does not cache a failed lookup', async () => {
    let failing = true;
    const { db, lookups } = blacklistDb(['example.com'], { fail: () => failing });
    const cache = createEmailDomainBlacklistCache();

    await expect(cache.isBlacklisted(db, 'dev@example.com')).rejects.toThrow(
      'database unavailable'
    );
    failing = false;
    expect(await cache.isBlacklisted(db, 'dev@example.com')).toBe(true);
    expect(lookups).toHaveLength(2);
  });

  it('forgets every answer on clear', async () => {
    const { db, lookups } = blacklistDb([]);
    const cache = createEmailDomainBlacklistCache();

    await cache.isBlacklisted(db, 'dev@example.com');
    cache.clear();
    await cache.isBlacklisted(db, 'dev@example.com');
    expect(lookups).toHaveLength(2);
  });

  it('evicts the oldest host beyond 10,000 entries', async () => {
    let lookups = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: async () => {
            lookups += 1;
            return [];
          },
        }),
      }),
    };
    const cache = createEmailDomainBlacklistCache();

    for (let i = 0; i <= 10_000; i++) {
      await cache.isBlacklisted(db as never, `dev@host${i}.test`);
    }
    expect(lookups).toBe(10_001);

    await cache.isBlacklisted(db as never, 'dev@host1.test');
    expect(lookups).toBe(10_001);
    await cache.isBlacklisted(db as never, 'dev@host0.test');
    expect(lookups).toBe(10_002);
  });
});
