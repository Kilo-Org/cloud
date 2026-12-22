import { and, eq, gt, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { IdentityStore, UtsDb } from '../db/client';
import { revocationFeedMeta, revocations } from '../db/schema';
import { FEED_MAX_ENTRIES, type FeedEntry, StoredFeedEntryRowSchema } from './entries';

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

export function epochMillis(column: SQLWrapper) {
  return sql`floor(extract(epoch FROM ${column}) * 1000)::float8`;
}

/** Drizzle select fields for a feed entry row, with timestamps in epoch milliseconds. */
export function feedEntrySelection() {
  return {
    kind: revocations.kind,
    id: revocations.subjectId,
    revoked_before: epochMillis(revocations.revokedBefore),
    revoked_at: epochMillis(revocations.revokedAt),
    expires_at: epochMillis(revocations.feedExpiresAt),
  };
}

/**
 * Raw-SQL projection shared by feed reads, producing the aliases parsed by
 * `StoredFeedEntryRowSchema` and converting timestamps to epoch milliseconds.
 */
export function feedEntryProjection(prefix: string) {
  const column = (name: string) => sql.raw(`${prefix}.${name}`);
  return sql`${column('kind')} AS kind,
    ${column('subject_id')} AS id,
    ${epochMillis(column('revoked_before'))} AS revoked_before,
    ${epochMillis(column('revoked_at'))} AS revoked_at,
    ${epochMillis(column('feed_expires_at'))} AS expires_at`;
}

/** Live-entry predicate shared by raw and Drizzle feed reads. */
export function liveFeedEntryPredicate(prefix = '') {
  const column = sql.raw(prefix ? `${prefix}.feed_expires_at` : 'feed_expires_at');
  return sql`${column} > now()`;
}

function selectEntries(db: UtsDb) {
  return db.select(feedEntrySelection()).from(revocations);
}

async function orderedEntries(tx: UtsDb, where: SQL | undefined): Promise<FeedEntry[]> {
  const rows = await selectEntries(tx).where(where).orderBy(revocations.id);
  return rows.map(row => StoredFeedEntryRowSchema.parse(row));
}

/**
 * The current revocation-feed revision. A caller applying several operations in one transaction
 * reads it before each operation so each reads only the entries that operation wrote.
 */
export async function revocationFeedWatermark(tx: UtsDb): Promise<number> {
  const [row] = await tx
    .select({ rev: revocationFeedMeta.rev })
    .from(revocationFeedMeta)
    .where(eq(revocationFeedMeta.id, 1));
  // `identityStoreTypes` decodes int8 as BigInt and Drizzle's number-mode bigint mapper passes
  // non-string driver values through unchanged, so coerce to the declared number contract.
  return Number(row?.rev ?? 0);
}

/**
 * Call after the revoking write, before committing that same transaction. When `afterFeedSeq`
 * is given, only entries stamped after that feed revision are returned, scoping one operation's
 * feed entries inside a transaction shared by several operations.
 */
export function feedEntriesOfTransaction(tx: UtsDb, afterFeedSeq?: number): Promise<FeedEntry[]> {
  const written = eq(revocations.revokedAt, sql`now()`);
  return orderedEntries(
    tx,
    afterFeedSeq === undefined ? written : and(written, gt(revocations.feedSeq, afterFeedSeq))
  );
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
  const liveEntry = liveFeedEntryPredicate();
  const where =
    read.kind === 'all'
      ? liveEntry
      : sql`${liveEntry} AND feed_seq > ${afterSeq} AND meta.rev > ${afterSeq}`;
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
             ${feedEntryProjection('entry')}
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
  let count = 0;
  for (const row of rows) {
    if (row.kind !== null) count += 1;
  }
  if (count > FEED_MAX_ENTRIES) return { status: 'too_many', limit: FEED_MAX_ENTRIES };
  const entries: FeedEntry[] = [];
  for (const row of rows) {
    if (row.kind === null) continue;
    entries.push(StoredFeedEntryRowSchema.parse(row));
  }
  return { status: 'read', entries, rev };
}
