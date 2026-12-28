import {
  BULK_DEVICE_CLOSE_BUDGET_MS,
  accumulateUnconfirmedDeviceClosures,
  emptyUnconfirmedDeviceClosures,
  type UnconfirmedDeviceClosures,
} from '@/lib/auth/device-session-realtime';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db';
import { canonicalizeEmailDomain } from '@kilocode/web-shared/lib/email-address';
import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { emailHostSql, hasLocalPartSql } from '@/lib/abuse/blacklist-domain-stats';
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

function emailDomainMatchesCanonicalBlacklist(
  domain: string,
  blacklistedDomains: ReadonlySet<string>
): boolean {
  const labels = canonicalizeEmailDomain(domain.trim()).split('.');
  for (let i = 0; i < labels.length; i++) {
    if (blacklistedDomains.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

/**
 * Matches one email domain against blacklist entries. An entry matches the
 * domain itself or any of its parent domains, so blocking `example.com` also
 * matches `sub.example.com` while `notexample.com` stays unmatched. Domains
 * are compared on canonical label boundaries, never as raw string suffixes.
 */
export function emailDomainMatchesBlacklist(
  domain: string,
  blacklistedDomains: ReadonlySet<string>
): boolean {
  const canonicalBlacklist = new Set(
    [...blacklistedDomains].map(entry => canonicalizeEmailDomain(entry.trim())).filter(Boolean)
  );
  return emailDomainMatchesCanonicalBlacklist(domain, canonicalBlacklist);
}

/**
 * Blockable, unblocked users grouped by email host, limited to hosts that match
 * the blacklist.
 *
 * The match reads the full host of the account email, as sign-in does. The
 * stored `email_domain` holds only the registrable domain, so an entry below it
 * (`mail.example.com`) never matches that column, and it is null on old rows.
 *
 * Matching every blacklist entry against every user is not viable: an imported
 * blocklist makes `LIKE ANY (patterns)` exceed the statement timeout. The users
 * table holds far fewer distinct email hosts than rows, so one grouped scan plus
 * an in-process label match returns quickly.
 */
export async function findBlacklistedEmailHosts(
  domains: string[],
  fromDb: Pick<typeof db, 'select'> = db
): Promise<BlacklistedEmailHost[]> {
  const blacklist = new Set(
    domains.map(domain => canonicalizeEmailDomain(domain.trim())).filter(Boolean)
  );
  if (blacklist.size === 0) return [];

  const rows = await fromDb
    .select({
      email_host: emailHostSql,
      email_domain: kilocode_users.email_domain,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(kilocode_users)
    .where(and(unblockedUserCondition, blockableUserCondition(), hasLocalPartSql))
    .groupBy(emailHostSql, kilocode_users.email_domain);

  return rows.filter(row => emailDomainMatchesCanonicalBlacklist(row.email_host, blacklist));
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
  return eq(kilocode_users.is_admin, false);
}

export type BlockBlacklistedDomainsBackfillResponse = {
  processed: number;
  remaining: boolean;
  unconfirmedClosures: UnconfirmedDeviceClosures;
};

const BATCHES_PER_REQUEST = 50;
const BACKFILL_WORK_BUDGET_MS = 120_000;
const DB_AND_AUDIT_RESERVE_MS = 30_000;
const BLOCKED_REASON = 'domainblocked';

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
