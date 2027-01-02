import {
  BULK_DEVICE_CLOSE_BUDGET_MS,
  accumulateUnconfirmedDeviceClosures,
  emptyUnconfirmedDeviceClosures,
  type UnconfirmedDeviceClosures,
} from '@/lib/auth/device-session-realtime';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db';
import { and, isNull, or, sql, type SQL } from 'drizzle-orm';
import { emailHostSql, hasLocalPartSql } from '@/lib/abuse/blacklist-domain-stats';
import { extractEmailDomain } from '@/lib/email-domain';
import {
  blacklistDomainSpellings,
  canonicalizeBlacklistDomain,
} from '@kilocode/worker-utils/account-access';
import {
  ACCOUNT_BLOCK_BATCH_SIZE,
  blockUsersAndCloseSockets,
  unblockedUserCondition,
} from '@/lib/user/block';

/**
 * A distinct email host whose users match the blacklist, with its count.
 * `email_domain` is the stored registrable domain of those users, null for
 * rows written before the column existed.
 */
export type BlacklistedEmailHost = {
  email_host: string;
  email_domain: string | null;
  count: number;
};

/**
 * Matches one email domain against blacklist entries. An entry matches the
 * domain itself or any of its parent domains, so blocking `example.com` also
 * matches `sub.example.com` while `notexample.com` stays unmatched. Domains
 * are compared on label boundaries, never as raw string suffixes.
 */
export function emailDomainMatchesBlacklist(
  domain: string,
  blacklistedDomains: ReadonlySet<string>
): boolean {
  const labels = canonicalizeBlacklistDomain(domain).split('.');
  for (let i = 0; i < labels.length; i++) {
    if (blacklistedDomains.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

/**
 * Restricts candidate rows to stored `email_domain` values whose user host can
 * match the blacklist. The filter is a deliberate superset: the exact host
 * match still happens in Node so sibling hosts sharing a registrable domain are
 * excluded accurately.
 *
 * The matched domain list is built inside SQL with an index skip scan over
 * `IDX_kilocode_users_active_non_admin_email_domain_email`. Comparing the
 * lowercased stored domain against two deduplicated text[] parameters keeps the
 * bind count constant while matching exact entries, entries below the
 * registrable domain, and strict subdomain rows on label boundaries. Legacy
 * rows with a null `email_domain` stay eligible, and `.invalid` fallback rows
 * are matched through the blacklist-derived candidates instead of a scan.
 */
function blacklistedEmailDomainFilter(blacklist: ReadonlySet<string>): SQL {
  const candidateDomains = new Set<string>();
  const suffixTargets = new Set<string>();
  for (const entry of blacklist) {
    for (const domain of blacklistDomainSpellings(entry, { compatibility: false })) {
      candidateDomains.add(domain);
      suffixTargets.add(domain);
      // `extractEmailDomain` stores unresolved hosts as `<host>.invalid`. The
      // host can still fall under a resolvable blacklist entry, so admit both
      // exact and subdomain fallback rows through the same indexed predicate.
      candidateDomains.add(`${domain}.invalid`);
      suffixTargets.add(`${domain}.invalid`);
      const registrable = extractEmailDomain(`@${domain}`);
      if (registrable === null) continue;
      candidateDomains.add(registrable);
    }
  }

  const matchedDomainsSql = sql`ARRAY(
    WITH RECURSIVE
      candidate_domains(domain) AS (
        SELECT DISTINCT lower(candidate.value)
        FROM unnest(${sql.param([...candidateDomains])}::text[]) AS candidate(value)
      ),
      suffix_domains(domain) AS (
        SELECT DISTINCT lower(suffix.value)
        FROM unnest(${sql.param([...suffixTargets])}::text[]) AS suffix(value)
      ),
      distinct_domains(email_domain) AS (
        (
          SELECT ${kilocode_users.email_domain}
          FROM ${kilocode_users}
          WHERE ${unblockedUserCondition}
            AND ${blockableUserCondition()}
            AND ${kilocode_users.email_domain} IS NOT NULL
          ORDER BY ${kilocode_users.email_domain}
          LIMIT 1
        )
        UNION ALL
        SELECT next_domain.email_domain
        FROM distinct_domains
        CROSS JOIN LATERAL (
          SELECT ${kilocode_users.email_domain}
          FROM ${kilocode_users}
          WHERE ${unblockedUserCondition}
            AND ${blockableUserCondition()}
            AND ${kilocode_users.email_domain} > distinct_domains.email_domain
          ORDER BY ${kilocode_users.email_domain}
          LIMIT 1
        ) AS next_domain
      ),
      domain_suffixes(email_domain, suffix) AS (
        SELECT dd.email_domain, variants.suffix
        FROM distinct_domains dd
        CROSS JOIN LATERAL (
          VALUES (lower(dd.email_domain)), (lower(normalize(lower(dd.email_domain), NFKC)))
        ) AS variants(suffix)
        UNION
        SELECT ds.email_domain, substring(ds.suffix from strpos(ds.suffix, '.') + 1)
        FROM domain_suffixes ds
        WHERE strpos(ds.suffix, '.') > 0
      )
    SELECT DISTINCT matched.email_domain
    FROM (
      SELECT dd.email_domain
      FROM distinct_domains dd
      JOIN candidate_domains candidate
        ON candidate.domain = lower(dd.email_domain)
        OR candidate.domain = lower(normalize(lower(dd.email_domain), NFKC))
      UNION
      SELECT ds.email_domain
      FROM domain_suffixes ds
      JOIN suffix_domains suffix ON suffix.domain = ds.suffix
    ) AS matched
  )::text[]`;

  return (
    or(
      sql`${kilocode_users.email_domain} = ANY(${matchedDomainsSql})`,
      isNull(kilocode_users.email_domain)
    ) ?? sql`false`
  );
}

/**
 * Blockable, unblocked users grouped by email host, limited to hosts that match
 * the blacklist.
 *
 * The match reads the full host of the account email, as sign-in does. The
 * stored `email_domain` holds only the registrable domain, so an entry below it
 * (`mail.example.com`) never matches that column, and it is null on old rows.
 *
 * The SQL filter narrows candidates through the partial covering index before
 * grouping, and the in-process label match keeps the exact host semantics for
 * sibling hosts and legacy rows.
 */
export async function findBlacklistedEmailHosts(
  domains: string[],
  fromDb: Pick<typeof db, 'select'> = db
): Promise<BlacklistedEmailHost[]> {
  const blacklist = new Set(
    domains.map(domain => canonicalizeBlacklistDomain(domain)).filter(Boolean)
  );
  if (blacklist.size === 0) return [];

  const rows = await fromDb
    .select({
      email_host: emailHostSql,
      email_domain: kilocode_users.email_domain,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(kilocode_users)
    .where(
      and(
        unblockedUserCondition,
        blockableUserCondition(),
        hasLocalPartSql,
        blacklistedEmailDomainFilter(blacklist)
      )
    )
    .groupBy(emailHostSql, kilocode_users.email_domain);

  return rows.filter(row => emailDomainMatchesBlacklist(row.email_host, blacklist));
}

/**
 * Selects the users on the matched hosts. The `email_domain` predicate lets
 * each batch use that column's index; the host predicate decides the match.
 * Lists are bound as one array parameter each: a blocklist that matches most
 * hosts would otherwise approach PostgreSQL's bind-parameter limit.
 */
export function blacklistedHostCondition(
  matches: readonly BlacklistedEmailHost[]
): SQL | undefined {
  const hosts = [...new Set(matches.map(match => match.email_host))];
  const storedDomains = [
    ...new Set(matches.flatMap(match => (match.email_domain === null ? [] : [match.email_domain]))),
  ];
  return and(
    or(
      sql`${kilocode_users.email_domain} = ANY(${sql.param(storedDomains)}::text[])`,
      matches.some(match => match.email_domain === null)
        ? isNull(kilocode_users.email_domain)
        : undefined
    ),
    sql`${emailHostSql} = ANY(${sql.param(hosts)}::text[])`,
    hasLocalPartSql
  );
}

/**
 * Users who can be blocked by a domain backfill. Admins are excluded: a
 * blocked admin fails authorization before the admin check, so an automatic
 * domain block would lock the acting admin out with no way to undo it.
 */
export function blockableUserCondition(): SQL {
  return sql`${kilocode_users.is_admin} = false`;
}

export type BlockBlacklistedDomainsBackfillResponse = {
  processed: number;
  remaining: boolean;
  unconfirmedClosures: UnconfirmedDeviceClosures;
};

const BATCHES_PER_REQUEST = 50;
const BACKFILL_WORK_BUDGET_MS = 120_000;
const DB_AND_AUDIT_RESERVE_MS = 30_000;
export const BLOCKED_REASON = 'domainblocked';

export async function backfillBlockBlacklistedDomainsBatch(params: {
  /** Null records a scheduled system block. */
  actorId: string | null;
  domains: string[];
  deadlineAt?: number;
  /** Receives the ids each committed batch blocked. */
  onBlocked?: (userIds: string[]) => Promise<void>;
}): Promise<BlockBlacklistedDomainsBackfillResponse> {
  const unconfirmedClosures = emptyUnconfirmedDeviceClosures();
  const deadlineAt = Math.min(params.deadlineAt ?? Infinity, Date.now() + BACKFILL_WORK_BUDGET_MS);
  if (params.domains.length === 0) {
    return { processed: 0, remaining: false, unconfirmedClosures };
  }

  const matchingHosts = await findBlacklistedEmailHosts(params.domains);
  if (matchingHosts.length === 0) {
    return { processed: 0, remaining: false, unconfirmedClosures };
  }
  const condition = blacklistedHostCondition(matchingHosts);
  let totalProcessed = 0;
  // Track whether we ever hit a short select, which is the only reliable
  // signal that the result set is exhausted. Basing `remaining` on
  // `totalProcessed` alone would falsely report "done" if concurrent writers
  // block some of our selected rows before the guarded update.
  let reachedEnd = false;

  for (let i = 0; i < BATCHES_PER_REQUEST; i++) {
    if (Date.now() + DB_AND_AUDIT_RESERVE_MS + BULK_DEVICE_CLOSE_BUDGET_MS > deadlineAt) break;
    const rows = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(and(unblockedUserCondition, blockableUserCondition(), condition))
      .limit(ACCOUNT_BLOCK_BATCH_SIZE);

    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }

    if (Date.now() + DB_AND_AUDIT_RESERVE_MS + BULK_DEVICE_CLOSE_BUDGET_MS > deadlineAt) break;
    const batch = await blockUsersAndCloseSockets(
      {
        where: sql`${kilocode_users.id} = ANY(${sql.param(rows.map(row => row.id))}::text[]) AND ${blockableUserCondition()}`,
        reason: BLOCKED_REASON,
        blockedByKiloUserId: params.actorId,
      },
      deadlineAt
    );
    const updatedIds = batch.blockedIds;
    accumulateUnconfirmedDeviceClosures(unconfirmedClosures, batch.unconfirmedClosures);

    totalProcessed += updatedIds.length;
    await params.onBlocked?.(updatedIds);

    if (rows.length < ACCOUNT_BLOCK_BATCH_SIZE) {
      reachedEnd = true;
      break;
    }
  }

  return { processed: totalProcessed, remaining: !reachedEnd, unconfirmedClosures };
}
