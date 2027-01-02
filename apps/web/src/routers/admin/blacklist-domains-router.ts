import { emptyUnconfirmedDeviceClosures } from '@/lib/auth/device-session-realtime';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import {
  BlacklistDomainsInputSchema,
  DEFAULT_BLACKLIST_DOMAINS_SETTINGS,
  clearEmailBlacklistCache,
  envFallbackSignupTlds,
  listBlacklistedDomains,
  normalizeSignupTlds,
  readBlacklistDomainsSettings,
  type BlacklistDomainsSettings,
} from '@kilocode/web-shared/lib/blacklist-domains-config';
import { BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY } from '@kilocode/web-shared/lib/redis-keys';
import { captureException } from '@sentry/nextjs';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  blacklisted_domains,
  blacklisted_domains_settings,
  kilocode_users,
} from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { hasNonAsciiCodePoint } from '@kilocode/app-shared/organizations/sso-domain';
import { TRPCError } from '@trpc/server';
import { sql, asc, count, isNotNull, desc, min, max, eq, inArray, or } from 'drizzle-orm';
import * as z from 'zod';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { backfillBlockBlacklistedDomainsBatch } from '@/lib/abuse/block-blacklisted-domains';
import {
  blacklistDomainSpellings,
  canonicalizeBlacklistDomain,
} from '@kilocode/worker-utils/account-access';
import { isBlockableDomain } from '@/lib/abuse/blacklist-domain-input';
import {
  BLACKLIST_STATS_ROW_LIMIT,
  computeBlacklistStats,
  countUsersByEmailHost,
  invalidateEmailHostCountsCache,
} from '@/lib/abuse/blacklist-domain-stats';

const SuspiciousDomainsInputSchema = z
  .object({
    hideLegitimateProviders: z.boolean().default(true),
  })
  .optional();

const BlacklistDomainsPageSchema = z
  .object({
    search: z.string().refine(search => !search.includes('\0'), 'Invalid search string'),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(100),
  })
  .optional();

const ExpectedVersionSchema = z.string().length(64);
const AdminBlacklistDomainsInputSchema = z.union([
  BlacklistDomainsInputSchema.extend({ expected_version: ExpectedVersionSchema }).strict(),
  BlacklistDomainsInputSchema.omit({ domains: true })
    .extend({
      add: BlacklistDomainsInputSchema.shape.domains,
      remove: z.array(z.string()),
      expected_version: ExpectedVersionSchema,
    })
    .strict(),
]);

const DOMAIN_BATCH_SIZE = 1000;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Serialize reads and saves so a version never pairs settings and domains from different saves.
async function lockBlacklist(tx: Transaction, mode: 'SHARE' | 'EXCLUSIVE') {
  await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
  await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
  await tx.execute(sql`LOCK TABLE ${blacklisted_domains} IN ${sql.raw(mode)} MODE`);
}

async function readConfig(tx: Transaction, domainMatches = sql`true`) {
  const settings = (await readBlacklistDomainsSettings(tx)) ?? DEFAULT_BLACKLIST_DOMAINS_SETTINGS;
  const domain = blacklisted_domains.domain;
  const [summary] = await tx
    .select({
      totalCount: count(),
      matchCount: sql<number>`count(*) FILTER (WHERE ${domainMatches})`.mapWith(Number),
      // Preserve the existing SHA-256 of compact JSON without moving all domains out of Postgres.
      version: sql<string>`encode(sha256(convert_to(
        '{"domains":[' || coalesce(string_agg(to_json(${domain})::text, ',' ORDER BY ${domain}), '')
        || '],"settings":' || ${JSON.stringify(settings)}::text || '}', 'UTF8'
      )), 'hex')`,
    })
    .from(blacklisted_domains);
  return { ...summary, settings };
}

function normalizeDomains(domains: string[]) {
  return [...new Set(domains.map(domain => canonicalizeBlacklistDomain(domain)).filter(Boolean))];
}

function hasIdnSpelling(domain: string): boolean {
  return hasNonAsciiCodePoint(domain) || domain.toLowerCase().includes('xn--');
}

function normalizeDomainChanges(input: z.output<typeof AdminBlacklistDomainsInputSchema>) {
  if ('domains' in input) return { add: normalizeDomains(input.domains), remove: undefined };

  const add = normalizeDomains(input.add);
  if (!add.every(isBlockableDomain)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Enter full email domains, such as example.com.',
    });
  }
  const remove = [...new Set(input.remove)];
  const normalizedRemovals = new Set(normalizeDomains(remove));
  if (add.some(domain => normalizedRemovals.has(domain))) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'A domain cannot be added and removed.' });
  }
  return { add, remove };
}

async function updateDomains(tx: Transaction, add: string[], remove: string[] | undefined) {
  const deadline = Date.now() + 120_000;
  let removedCount = 0;
  if (remove === undefined) {
    const result = await tx.delete(blacklisted_domains).where(sql`NOT EXISTS (
      SELECT 1 FROM unnest(${sql.param(add)}::text[]) AS replacement(domain)
      WHERE replacement.domain = ${blacklisted_domains.domain}
    )`);
    removedCount = result.rowCount ?? 0;
  } else {
    // Remove the selected keys and every equivalent IDN or compatibility spelling, while
    // preserving exact-key removal for plain ASCII keys with different case.
    const removalTargets = [
      ...new Set(
        remove.flatMap(domain => {
          const trimmed = domain.trim();
          const canonical = canonicalizeBlacklistDomain(trimmed);
          return hasIdnSpelling(trimmed) || trimmed === canonical
            ? [domain, ...blacklistDomainSpellings(trimmed)]
            : [domain];
        })
      ),
    ];
    for (let offset = 0; offset < removalTargets.length; offset += DOMAIN_BATCH_SIZE) {
      if (Date.now() > deadline) throw new Error('Blacklist save timed out');
      const result = await tx
        .delete(blacklisted_domains)
        .where(
          inArray(
            blacklisted_domains.domain,
            removalTargets.slice(offset, offset + DOMAIN_BATCH_SIZE)
          )
        );
      removedCount += result.rowCount ?? 0;
    }
  }

  const pendingAdds: string[] = [];
  const ADD_LOOKUP_CHUNK_SIZE = 200;
  for (let offset = 0; offset < add.length; offset += ADD_LOOKUP_CHUNK_SIZE) {
    if (Date.now() > deadline) throw new Error('Blacklist save timed out');
    const chunk = add.slice(offset, offset + ADD_LOOKUP_CHUNK_SIZE);
    // Compare exact legacy spellings plus the NFKC form of stored rows, so
    // compatibility spellings match without enumerating every per-character
    // preimage into the query parameters.
    const lookupDomains = [
      ...new Set(
        chunk.flatMap(domain => blacklistDomainSpellings(domain, { compatibility: false }))
      ),
    ];
    const lookupNfkc = [
      ...new Set(lookupDomains.map(domain => domain.normalize('NFKC').toLowerCase())),
    ];
    const existingRows = await tx
      .select({ domain: blacklisted_domains.domain })
      .from(blacklisted_domains)
      .where(
        or(
          sql`${blacklisted_domains.domain} = ANY(${sql.param(lookupDomains)}::text[])`,
          sql`lower(normalize(lower(${blacklisted_domains.domain}), NFKC)) = ANY(${sql.param(lookupNfkc)}::text[])`
        )
      );
    const existingByCanonical = new Map<string, string[]>();
    const existingRowDomains = new Set<string>();
    for (const row of existingRows) {
      if (existingRowDomains.has(row.domain)) continue;
      existingRowDomains.add(row.domain);
      const canonical = canonicalizeBlacklistDomain(row.domain);
      const matches = existingByCanonical.get(canonical);
      if (matches) matches.push(row.domain);
      else existingByCanonical.set(canonical, [row.domain]);
    }
    for (const domain of chunk) {
      const matches = existingByCanonical.get(domain) ?? [];
      if (matches.length === 0) {
        pendingAdds.push(domain);
        continue;
      }
      // Re-adding an entry stored under an older spelling merges it in place rather than
      // inserting a duplicate row that would double-count in stats.
      const legacyMatches = matches.filter(match => match !== domain);
      if (!matches.includes(domain) && legacyMatches.length > 0) {
        const promoted = legacyMatches.shift();
        if (promoted !== undefined) {
          await tx
            .update(blacklisted_domains)
            .set({ domain })
            .where(eq(blacklisted_domains.domain, promoted));
        }
      }
      if (legacyMatches.length > 0) {
        const result = await tx
          .delete(blacklisted_domains)
          .where(inArray(blacklisted_domains.domain, legacyMatches));
        removedCount += result.rowCount ?? 0;
      }
    }
  }

  const addedDomains: string[] = [];
  for (let offset = 0; offset < pendingAdds.length; offset += DOMAIN_BATCH_SIZE) {
    if (Date.now() > deadline) throw new Error('Blacklist save timed out');
    const rows = await tx
      .insert(blacklisted_domains)
      .values(pendingAdds.slice(offset, offset + DOMAIN_BATCH_SIZE).map(domain => ({ domain })))
      .onConflictDoNothing({ target: blacklisted_domains.domain })
      .returning({ domain: blacklisted_domains.domain });
    for (const { domain } of rows) addedDomains.push(domain);
  }
  return { addedDomains, removedCount };
}

// Preserve expiring values, including a cache installed concurrently with the save.
const deletePersistentSettings = `
if redis.call('PTTL', KEYS[1]) == -1 then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

async function cleanupLegacySettings() {
  try {
    const redis = await getRedisClient();
    await redis.eval(deletePersistentSettings, [BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY], []);
  } catch (error) {
    captureException(error, { tags: { source: 'blacklist_domains_legacy_cleanup' } });
  }
}

export const adminBlacklistDomainsRouter = createTRPCRouter({
  get: adminProcedure.input(BlacklistDomainsPageSchema).query(({ input }) =>
    db.transaction(async tx => {
      await lockBlacklist(tx, 'SHARE');
      const domain = blacklisted_domains.domain;
      const domainMatches = input?.search
        ? sql`strpos(lower(${domain}), lower(${input.search})) > 0`
        : undefined;
      const { settings, ...summary } = await readConfig(tx, domainMatches);
      const domains = input
        ? (
            await tx
              .select({ domain })
              .from(blacklisted_domains)
              .where(domainMatches)
              .orderBy(asc(domain))
              .limit(input.limit)
              .offset(input.offset)
          ).map(row => row.domain)
        : await listBlacklistedDomains(tx);
      return {
        ...settings,
        ...summary,
        domains,
        // The editor always shows an editable list: the stored one, or the effective fallback
        // (env or built-in) before an admin first saves one. Normalizing it here keeps a legacy
        // entry such as `asia.` showing the bare label that enforcement already compares.
        blocked_signup_tlds: normalizeSignupTlds(
          settings.blocked_signup_tlds ?? envFallbackSignupTlds
        ),
      };
    })
  ),

  set: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'blacklist_domains.set' } })
    .input(AdminBlacklistDomainsInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { add, remove } = normalizeDomainChanges(input);

      let saved;
      try {
        saved = await db.transaction(async tx => {
          // Serializes saves, including the previous-config read.
          await lockBlacklist(tx, 'EXCLUSIVE');
          // Deletion locks the user before scrubbing the settings row. Hold the same user lock
          // through the settings write so an already-authorized save cannot restore deleted PII.
          const [actor] = await tx
            .select({ blocked_reason: kilocode_users.blocked_reason })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, ctx.user.id))
            .for('update');
          if (!actor || isGoneOrDeletingBlockedReason(actor.blocked_reason)) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Blacklist editor account is deleted or being deleted.',
            });
          }
          // Only contend with account deletions that actually scrub this settings row.
          await tx
            .select({ id: blacklisted_domains_settings.id })
            .from(blacklisted_domains_settings)
            .for('update');
          const previous = await readConfig(tx);
          if (previous.version !== input.expected_version) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Blacklist changed. Reload the list before saving.',
            });
          }
          const settings = {
            blocked_signup_tlds: normalizeSignupTlds(
              input.blocked_tlds ?? previous.settings.blocked_signup_tlds ?? envFallbackSignupTlds
            ),
            updated_at: new Date().toISOString(),
            updated_by: ctx.user.id,
            updated_by_email: ctx.user.google_user_email,
          } satisfies BlacklistDomainsSettings;
          const { addedDomains, removedCount } = await updateDomains(tx, add, remove);
          await tx
            .insert(blacklisted_domains_settings)
            .values(settings)
            .onConflictDoUpdate({ target: blacklisted_domains_settings.id, set: settings });
          return {
            settings,
            addedDomains,
            removedCount,
            totalCount: previous.totalCount + addedDomains.length - removedCount,
          };
        });
      } catch (error) {
        if (
          error instanceof TRPCError &&
          (error.code === 'CONFLICT' || error.code === 'FORBIDDEN')
        ) {
          throw error;
        }
        captureException(error, { tags: { source: 'blacklist_domains_save' } });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Blacklist save failed. Reload the list before retrying.',
          cause: error,
        });
      }
      const { settings, addedDomains, removedCount, totalCount } = saved;
      clearEmailBlacklistCache();
      invalidateEmailHostCountsCache();
      // Cleanup is best effort and cannot be atomic with the Postgres commit.
      await cleanupLegacySettings();

      // The list is already live for auth checks at this point, so a backfill
      // failure must not fail the save. Report it and point the admin at the
      // manual backfill instead.
      const backfill = {
        blocked: 0,
        remaining: false,
        failed: false,
        unconfirmedClosures: emptyUnconfirmedDeviceClosures(),
      };
      if (addedDomains.length > 0) {
        try {
          const result = await backfillBlockBlacklistedDomainsBatch({
            actorId: ctx.user.id,
            domains: addedDomains,
          });
          backfill.blocked = result.processed;
          backfill.remaining = result.remaining;
          backfill.unconfirmedClosures = result.unconfirmedClosures;
        } catch (error) {
          captureException(error, { tags: { source: 'blacklist_domains_auto_backfill' } });
          backfill.failed = true;
        }
      }

      addAdminAuditMetadata({
        domainCount: totalCount,
        addedDomainCount: addedDomains.length,
        removedDomainCount: removedCount,
        backfillBlocked: backfill.blocked,
      });

      return {
        ...settings,
        domains: remove === undefined ? add : [],
        addedCount: addedDomains.length,
        removedCount,
        backfill,
      };
    }),

  stats: adminProcedure.query(async () => {
    // Read-only admin report: the list and the grouped aggregate stay off the primary pool.
    const [domains, emailHostCounts] = await Promise.all([
      listBlacklistedDomains(readDb),
      countUsersByEmailHost(readDb),
    ]);

    return computeBlacklistStats(domains, emailHostCounts, BLACKLIST_STATS_ROW_LIMIT);
  }),

  suspicious: adminProcedure.input(SuspiciousDomainsInputSchema).query(async ({ input }) => {
    const normalizedBlacklist = await listBlacklistedDomains(readDb);
    const hideLegitimateProviders = input?.hideLegitimateProviders ?? true;

    const blockedCountExpr = sql<number>`count(*) FILTER (WHERE ${kilocode_users.blocked_reason} IS NOT NULL)`;
    // Hide noise: require at least 30% of users on the domain to have been
    // blocked before surfacing it. Keeps large legitimate providers (gmail,
    // hotmail, etc.) from showing up.
    const minBlockedPercent = sql`${blockedCountExpr} * 100 >= count(*) * 30`;

    const query = db
      .select({
        email_domain: kilocode_users.email_domain,
        account_count: count(),
        blocked_account_count: blockedCountExpr.mapWith(Number),
        first_seen: min(kilocode_users.created_at),
        last_seen: max(kilocode_users.created_at),
      })
      .from(kilocode_users)
      .where(isNotNull(kilocode_users.email_domain))
      .groupBy(kilocode_users.email_domain);

    const rows = await (hideLegitimateProviders ? query.having(minBlockedPercent) : query)
      .orderBy(desc(blockedCountExpr), desc(count()))
      .limit(100);

    const domains = rows.map(row => ({
      domain: row.email_domain ?? '',
      accountCount: row.account_count,
      blockedAccountCount: row.blocked_account_count,
      blockedAccountPercent:
        row.account_count === 0
          ? 0
          : Math.round((10000 * row.blocked_account_count) / row.account_count) / 100,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      isBlacklisted: isDomainOnBlacklist(row.email_domain ?? '', normalizedBlacklist),
    }));

    return { domains };
  }),
});

// Mirrors the suffix semantics of emailDomainSuffixes, but operates
// directly on a domain string (e.g. the value stored in email_domain). A
// blacklist entry matches a domain when the domain equals it or is a
// subdomain of it.
export function isDomainOnBlacklist(domain: string, normalizedBlacklist: string[]): boolean {
  const lower = canonicalizeBlacklistDomain(domain);
  return normalizedBlacklist.some(entry => {
    const canonical = canonicalizeBlacklistDomain(entry);
    return lower === canonical || lower.endsWith('.' + canonical);
  });
}
