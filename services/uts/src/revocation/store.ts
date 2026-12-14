import { and, eq, gt, gte, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { IdentityStore, UtsDb } from '../db/client';
import { revocations } from '../db/schema';
import { FEED_MAX_ENTRIES, type FeedEntry, StoredFeedEntrySchema } from './entries';

/**
 * The feed objects' backfill read (design 5.6): the live entries of `uts.revocations`, as the app
 * login, which holds SELECT on the table. Each read runs in one repeatable-read read-only
 * transaction, so the sequence `rev` and the entries share one snapshot.
 * * `recent` reads the entries revoked at or after `since` (the last 20 minutes) through
 *   `revocations_revoked_at_idx`.
 * * `all` reads every entry still in the feed through `revocations_feed_expires_idx`; a feed
 *   object runs it when it has no recent good read, after a restart or a long outage.
 * Each read asks for one row more than a feed object holds, so a read that finds too many entries
 * is told apart from a full one.
 */
export type FeedEntriesRead = { kind: 'recent'; since: Date } | { kind: 'all' };

export type FeedEntriesResult =
  | { status: 'read'; entries: FeedEntry[]; rev: number }
  | { status: 'too_many'; limit: number };

function epochMillis(column: SQLWrapper) {
  return sql`floor(extract(epoch FROM ${column}) * 1000)::float8`;
}

function selectEntries(db: UtsDb) {
  return db
    .select({
      kind: revocations.kind,
      id: revocations.subjectId,
      revoked_before: epochMillis(revocations.revokedBefore),
      revoked_at: epochMillis(revocations.revokedAt),
      expires_at: epochMillis(revocations.feedExpiresAt),
    })
    .from(revocations);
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

/**
 * The live rows behind stored receipt entries, for a replay that republishes to the feed.
 * Receipt JSON names candidates only: a `kid` entry never republishes this way (only the
 * operator routine writes one), and every time comes from the current `uts.revocations` row,
 * never from the receipt, so forged or stale receipt JSON cannot publish an arbitrary entry.
 */
export function verifiedFeedEntries(
  tx: UtsDb,
  candidates: readonly FeedEntry[]
): Promise<FeedEntry[]> {
  const idsByKind = new Map<FeedEntry['kind'], string[]>();
  for (const candidate of candidates) {
    if (candidate.kind === 'kid') continue;
    const ids = idsByKind.get(candidate.kind) ?? [];
    if (!ids.includes(candidate.id)) ids.push(candidate.id);
    idsByKind.set(candidate.kind, ids);
  }
  if (idsByKind.size === 0) return Promise.resolve([]);
  const named = [...idsByKind].map(([kind, ids]) =>
    and(eq(revocations.kind, kind), inArray(revocations.subjectId, ids))
  );
  return orderedEntries(
    tx,
    and(gt(revocations.feedExpiresAt, sql`now()`), named.length === 1 ? named[0] : or(...named))
  );
}

export async function readFeedEntries(
  store: IdentityStore,
  read: FeedEntriesRead
): Promise<FeedEntriesResult> {
  const limit = FEED_MAX_ENTRIES + 1;
  // One REPEATABLE READ read-only transaction: the singleton `rev` and the entries share one
  // snapshot, so the signed `rev` never claims an entry the read did not see. `rev` is the
  // `uts.revocation_feed_meta` counter the stamp trigger increments in the revoking transaction
  // itself, so an uncommitted revocation's bump is invisible to this snapshot exactly like its
  // row: `rev` and its entries commit together, strictly serialized on the singleton row.
  // Never `max(feed_seq)` over purgeable rows, so maintenance deletes of expired revocations
  // cannot regress it.
  const { rows, rev } = await store.transaction(
    async db => {
      const revRows = await db.execute<{ rev: number }>(
        sql`SELECT rev::float8 AS rev FROM uts.revocation_feed_meta WHERE id = 1`
      );
      const entryRows = await selectEntries(db)
        .where(
          and(
            gt(revocations.feedExpiresAt, sql`now()`),
            read.kind === 'recent'
              ? gte(revocations.revokedAt, read.since.toISOString())
              : undefined
          )
        )
        .limit(limit);
      return { rows: entryRows, rev: revRows.rows[0]?.rev ?? 0 };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
  if (rows.length > FEED_MAX_ENTRIES) return { status: 'too_many', limit: FEED_MAX_ENTRIES };
  return { status: 'read', entries: rows.map(row => StoredFeedEntrySchema.parse(row)), rev };
}
