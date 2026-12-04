import { and, gt, gte, sql } from 'drizzle-orm';
import type { IdentityStore } from '../db/client';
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

const columns = {
  kind: revocations.kind,
  id: revocations.subjectId,
  revoked_before: sql<
    number | null
  >`floor(extract(epoch FROM ${revocations.revokedBefore}) * 1000)::float8`,
  revoked_at: sql<number>`floor(extract(epoch FROM ${revocations.revokedAt}) * 1000)::float8`,
  expires_at: sql<number>`floor(extract(epoch FROM ${revocations.feedExpiresAt}) * 1000)::float8`,
};

export async function readFeedEntries(
  store: IdentityStore,
  read: FeedEntriesRead
): Promise<FeedEntriesResult> {
  const live = gt(revocations.feedExpiresAt, sql`now()`);
  const where =
    read.kind === 'recent' ? and(gte(revocations.revokedAt, sql`${read.since}`), live) : live;
  const rows = await store.drizzle(db =>
    db
      .select(columns)
      .from(revocations)
      .where(where)
      .limit(FEED_MAX_ENTRIES + 1)
  );
  const entries = rows.map(row => StoredFeedEntrySchema.parse(row));
  if (entries.length > FEED_MAX_ENTRIES) return { status: 'too_many', limit: FEED_MAX_ENTRIES };
  return { status: 'read', entries };
}
