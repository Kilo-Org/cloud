import { and, eq, gt, gte, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { IdentityStore, UtsDb } from '../db/client';
import { revocations } from '../db/schema';
import { FEED_MAX_ENTRIES, type FeedEntry, StoredFeedEntrySchema } from './entries';

/**
 * The feed objects' backfill read (design 5.6): the live entries of `uts.revocations`, as the app
 * login, which holds SELECT on the table. Each read is one statement.
 * * `recent` reads the entries revoked at or after `since` (the last 20 minutes) through
 *   `revocations_revoked_at_idx`.
 * * `all` reads every entry still in the feed through `revocations_feed_expires_idx`; a feed
 *   object runs it when it has no recent good read, after a restart or a long outage.
 * Each read asks for one row more than a feed object holds, so a read that finds too many entries
 * is told apart from a full one.
 */
export type FeedEntriesRead = { kind: 'recent'; since: Date } | { kind: 'all' };

export type FeedEntriesResult =
  | { status: 'read'; entries: FeedEntry[] }
  | { status: 'too_many'; limit: number };

function epochMillis(column: SQLWrapper) {
  return sql`floor(extract(epoch FROM ${column}) * 1000)::float8`;
}

function selectEntries(db: UtsDb) {
  return db.select({
    kind: revocations.kind,
    id: revocations.subjectId,
    revoked_before: epochMillis(revocations.revokedBefore),
    revoked_at: epochMillis(revocations.revokedAt),
    expires_at: epochMillis(revocations.feedExpiresAt),
  }).from(revocations);
}

async function orderedEntries(tx: UtsDb, where: SQL | undefined): Promise<FeedEntry[]> {
  const rows = await selectEntries(tx).where(where).orderBy(revocations.id);
  return rows.map(row => StoredFeedEntrySchema.parse(row));
}

/** Call after the revoking write, before committing that same transaction. */
export function feedEntriesOfTransaction(tx: UtsDb): Promise<FeedEntry[]> {
  return orderedEntries(tx, eq(revocations.revokedAt, sql`now()`));
}

/** Republishes a previously revoked credential while its feed entry is still live. */
export function liveFeedEntries(
  tx: UtsDb,
  kind: FeedEntry['kind'],
  idOrIds: string | readonly string[]
): Promise<FeedEntry[]> {
  return orderedEntries(
    tx,
    and(
      eq(revocations.kind, kind),
      typeof idOrIds === 'string'
        ? eq(revocations.subjectId, idOrIds)
        : inArray(revocations.subjectId, idOrIds),
      gt(revocations.feedExpiresAt, sql`now()`)
    )
  );
}

export async function readFeedEntries(
  store: IdentityStore,
  read: FeedEntriesRead
): Promise<FeedEntriesResult> {
  const limit = FEED_MAX_ENTRIES + 1;
  const rows = await store.drizzle(db =>
    selectEntries(db)
      .where(
        and(
          gt(revocations.feedExpiresAt, sql`now()`),
          read.kind === 'recent'
            ? gte(revocations.revokedAt, read.since.toISOString())
            : undefined
        )
      )
      .limit(limit)
  );
  const entries = rows.map(row => StoredFeedEntrySchema.parse(row));
  if (entries.length > FEED_MAX_ENTRIES) return { status: 'too_many', limit: FEED_MAX_ENTRIES };
  return { status: 'read', entries };
}
