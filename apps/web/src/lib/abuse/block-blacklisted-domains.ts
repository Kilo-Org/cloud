import {
  BULK_DEVICE_CLOSE_BUDGET_MS,
  accumulateUnconfirmedDeviceClosures,
  emptyUnconfirmedDeviceClosures,
  type UnconfirmedDeviceClosures,
} from '@/lib/auth/device-session-realtime';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db';
import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import {
  ACCOUNT_BLOCK_BATCH_SIZE,
  blockUsersAndCloseSockets,
  committedBlockedIdsFromError,
  unblockedUserCondition,
} from '@/lib/user/block';

/** A distinct email domain whose users match the blacklist, with its count. */
export type BlacklistedEmailDomain = {
  email_domain: string;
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
  const labels = domain.toLowerCase().split('.');
  for (let i = 0; i < labels.length; i++) {
    if (blacklistedDomains.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

/**
 * Blockable, unblocked users grouped by email domain, limited to domains that
 * match the blacklist.
 *
 * Matching every blacklist entry against every user is not viable: an imported
 * blocklist makes `email_domain LIKE ANY (patterns)` exceed the statement
 * timeout. The users table holds far fewer distinct email domains than rows, so
 * one grouped scan plus an in-process label match returns quickly and hands the
 * callers a small domain list for the indexed `email_domain` lookups that follow.
 */
export async function findBlacklistedEmailDomains(
  domains: string[],
  fromDb: Pick<typeof db, 'select'> = db
): Promise<BlacklistedEmailDomain[]> {
  const blacklist = new Set(domains.map(domain => domain.toLowerCase().trim()).filter(Boolean));
  if (blacklist.size === 0) return [];

  const rows = await fromDb
    .select({
      email_domain: kilocode_users.email_domain,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(kilocode_users)
    .where(
      and(unblockedUserCondition, blockableUserCondition(), isNotNull(kilocode_users.email_domain))
    )
    .groupBy(kilocode_users.email_domain);

  return rows.flatMap(row =>
    row.email_domain !== null && emailDomainMatchesBlacklist(row.email_domain, blacklist)
      ? [{ email_domain: row.email_domain, count: row.count }]
      : []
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

  const matchingDomains = (await findBlacklistedEmailDomains(params.domains)).map(
    row => row.email_domain
  );
  if (matchingDomains.length === 0) {
    return { processed: 0, remaining: false, unconfirmedClosures };
  }
  // Bind the whole list as one array parameter: a blocklist that matches most
  // stored domains would otherwise approach PostgreSQL's bind-parameter limit.
  const condition = sql`${kilocode_users.email_domain} = ANY(${sql.param(matchingDomains)}::text[])`;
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
    let batch: Awaited<ReturnType<typeof blockUsersAndCloseSockets>>;
    try {
      batch = await blockUsersAndCloseSockets(
        {
          where: sql`${kilocode_users.id} = ANY(${sql.param(rows.map(row => row.id))}::text[]) AND ${blockableUserCondition()}`,
          reason: BLOCKED_REASON,
          blockedByKiloUserId: params.actorId,
        },
        deadlineAt
      );
    } catch (error) {
      const committedIds = committedBlockedIdsFromError(error);
      if (committedIds.length > 0) {
        totalProcessed += committedIds.length;
        await params.onBlocked?.(committedIds);
      }
      throw error;
    }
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
