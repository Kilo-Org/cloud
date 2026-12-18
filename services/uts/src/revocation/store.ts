import { and, eq, gt, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { IdentityStore, UtsDb } from '../db/client';
import { revocations } from '../db/schema';
import { FEED_MAX_ENTRIES, type FeedEntry, StoredFeedEntrySchema } from './entries';

/**
 * The feed objects' backfill read (design 5.6): the live entries of `uts.revocations`, as the app
 * login, which holds SELECT on the table. One standalone SELECT reads the sequence `rev` and the
 * entries against one MVCC snapshot.
 * * `since` reads the entries with `feed_seq > afterSeq` through `revocations_feed_seq_idx`; the
 *   lateral scan is skipped when `meta.rev <= afterSeq`.
 * * `all` reads every entry still in the feed through `revocations_feed_expires_idx`; a feed
 *   object runs it when it has no recent good read, after a restart or a long outage.
 * Each read asks for one row more than a feed object holds, so a read that finds too many entries
 * is told apart from a full one.
 */
export type FeedEntriesRead = { kind: 'since'; afterSeq: number } | { kind: 'all' };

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
  const afterSeq = read.kind === 'since' ? read.afterSeq : 0;
  const where =
    read.kind === 'all'
      ? sql`feed_expires_at > now()`
      : sql`feed_expires_at > now() AND feed_seq > ${afterSeq} AND meta.rev > ${afterSeq}`;
  // One standalone SELECT: PostgreSQL evaluates every table it reads against one MVCC snapshot,
  // so the signed `rev` never claims an entry the read did not see, with no transaction round
  // trips and no Hyperdrive backend held across BEGIN/COMMIT. `rev` is the singleton
  // `uts.revocation_feed_meta` counter the stamp trigger increments in the revoking transaction
  // itself, never `max(feed_seq)` over purgeable rows, so purge deletes cannot regress it and an
  // uncommitted revocation's bump stays invisible exactly like its row. Gating the lateral scan
  // on `meta.rev > afterSeq` makes an idle incremental tick skip `uts.revocations` entirely.
  const { rows } = await store.drizzle(db =>
    db.execute<{
      rev: number;
      kind: string | null;
      id: string | null;
      revoked_before: number | null;
      revoked_at: number | null;
      expires_at: number | null;
    }>(sql`
      SELECT meta.rev::float8 AS rev,
             entry.kind,
             entry.subject_id AS id,
             floor(extract(epoch FROM entry.revoked_before) * 1000)::float8 AS revoked_before,
             floor(extract(epoch FROM entry.revoked_at) * 1000)::float8 AS revoked_at,
             floor(extract(epoch FROM entry.feed_expires_at) * 1000)::float8 AS expires_at
        FROM (
          SELECT COALESCE((SELECT rev FROM uts.revocation_feed_meta WHERE id = 1), 0) AS rev
        ) AS meta
        LEFT JOIN LATERAL (
          SELECT kind, subject_id, revoked_before, revoked_at, feed_expires_at
            FROM uts.revocations
           WHERE ${where}
           LIMIT ${limit}
        ) AS entry ON true
    `)
  );
  const rev = rows[0]?.rev ?? 0;
  const entries = rows.filter(row => row.kind !== null);
  if (entries.length > FEED_MAX_ENTRIES) return { status: 'too_many', limit: FEED_MAX_ENTRIES };
  return {
    status: 'read',
    entries: entries.map(row =>
      StoredFeedEntrySchema.parse({
        kind: row.kind,
        id: row.id,
        revoked_before: row.revoked_before,
        revoked_at: row.revoked_at,
        expires_at: row.expires_at,
      })
    ),
    rev,
  };
}
