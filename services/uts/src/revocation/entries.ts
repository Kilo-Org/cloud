import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  FEED_SHARD_COUNT,
  RevocationListWireSchema,
  type RevocationListWire,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { revocationKind } from '../db/tables';

export const grantFeedExpiry = sql`now() + interval '20 minutes'`;

type RevocationKind = (typeof revocationKind.enumValues)[number];
type IdKind = Exclude<RevocationKind, 'subject'>;

/**
 * The most entries a feed object holds. A backfill that finds more refuses to sign a head, so no
 * verifier gets a list that leaves an entry out; the count stays far below it (README, "Revocation
 * feed").
 */
export const FEED_MAX_ENTRIES = 50_000;

const EpochMs = z.number().int().positive();

const ID_KINDS = revocationKind.enumValues.filter((kind): kind is IdKind => kind !== 'subject');
const EntryShape = {
  // PostgreSQL `varchar(255)` counts Unicode code points, so a non-BMP id can take 510 UTF-16
  // code units; counting code units only would refuse SQL-valid rows and stop every backfill.
  // The count short-circuits at 255 UTF-16 code units: code-point count never exceeds the
  // code-unit count, so an id of at most 255 code units has at most 255 code points and needs
  // no `[...value]` scan at all.
  id: z
    .string()
    .min(1)
    .max(510)
    .refine(
      value => value.length <= 255 || Array.from(value).length <= 255,
      'id exceeds 255 code points'
    ),
  revokedAt: EpochMs,
  expiresAt: EpochMs,
};

/**
 * One revocation-feed entry, as `uts.revocations` holds it (design 5.6), with times in epoch
 * milliseconds. A `subject` entry carries `revokedBefore`: the subject's tokens issued at or
 * before it are revoked. Every other kind names one revoked id. Every entry leaves the feed at
 * `expiresAt`.
 */
export const FeedEntrySchema = z.union([
  z.strictObject({
    ...EntryShape,
    kind: z.literal('subject'),
    revokedBefore: z.number().int().nonnegative(),
  }),
  z.strictObject({ ...EntryShape, kind: z.enum(ID_KINDS), revokedBefore: z.null() }),
]);
export type FeedEntry = z.infer<typeof FeedEntrySchema>;

/** A batch one statement hands to the feed objects; it crosses an RPC boundary, so it is parsed. */
export const FeedEntriesSchema = z.array(FeedEntrySchema).max(FEED_MAX_ENTRIES);

/** `uts.feed_entries_of_statement()` and the backfill read name the columns this way. */
export const StoredFeedEntrySchema = z
  .strictObject({
    kind: z.enum(revocationKind.enumValues),
    id: z.string().min(1),
    revoked_before: EpochMs.nullable(),
    revoked_at: EpochMs,
    expires_at: EpochMs,
  })
  .transform(row => ({
    kind: row.kind,
    id: row.id,
    revokedBefore: row.revoked_before,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
  }))
  .pipe(FeedEntrySchema);

export const StatementFeedEntriesSchema = z.array(StoredFeedEntrySchema);

/** Entries keyed by kind and id, as the table's unique key names them. */
export type FeedEntries = Map<string, FeedEntry>;

export function entryKey(entry: Pick<FeedEntry, 'kind' | 'id'>): string {
  return `${entry.kind}\u0000${entry.id}`;
}

/**
 * Adds `entry`, or raises the held entry's `revokedBefore`, `revokedAt` and `expiresAt` to the
 * later of both, so an entry never loses ground to an older copy of itself (a backfill can bring
 * an entry a publish already brought). Returns whether the held entries changed.
 *
 * An unblock (`unblocked_account`) is the one entry that takes another away: it removes the
 * account's `blocked_account` entry unless that block is newer than the unblock, and while it is
 * held, an older copy of the block, which a backfill that started before the unblock can still
 * bring, is not taken. A block newer than the unblock (a block again) wins. The unblock statement
 * also dates the block entry at its own time and keeps the unblock entry longer, so every reader
 * of one also reads the other (migration 0014).
 */
export function mergeEntry(entries: FeedEntries, entry: FeedEntry): boolean {
  if (entry.kind === 'blocked_account') {
    const unblocked = entries.get(entryKey({ kind: 'unblocked_account', id: entry.id }));
    if (unblocked !== undefined && unblocked.revokedAt >= entry.revokedAt) return false;
  }
  let removedBlock = false;
  if (entry.kind === 'unblocked_account') {
    const blockKey = entryKey({ kind: 'blocked_account', id: entry.id });
    const blocked = entries.get(blockKey);
    if (blocked !== undefined && blocked.revokedAt <= entry.revokedAt) {
      entries.delete(blockKey);
      removedBlock = true;
    }
  }
  return mergeSame(entries, entry) || removedBlock;
}

function mergeSame(entries: FeedEntries, entry: FeedEntry): boolean {
  const key = entryKey(entry);
  const held = entries.get(key);
  if (held === undefined) {
    entries.set(key, entry);
    return true;
  }
  // Compare before allocating: when neither copy raises a held time, the held entry already
  // is the merge, so return it directly and leave the map untouched. The key includes the
  // kind, so both are subject entries or neither is.
  const revokedAt = Math.max(held.revokedAt, entry.revokedAt);
  const expiresAt = Math.max(held.expiresAt, entry.expiresAt);
  if (held.kind === 'subject' && entry.kind === 'subject') {
    const revokedBefore = Math.max(held.revokedBefore, entry.revokedBefore);
    if (
      revokedBefore === held.revokedBefore &&
      revokedAt === held.revokedAt &&
      expiresAt === held.expiresAt
    ) {
      return false;
    }
    entries.set(key, { ...held, revokedAt, expiresAt, revokedBefore });
    return true;
  }
  if (revokedAt === held.revokedAt && expiresAt === held.expiresAt) {
    return false;
  }
  entries.set(key, { ...held, revokedAt, expiresAt });
  return true;
}

/** Drops every entry whose feed time ended at or before `now`; returns whether any left. */
export function dropExpired(entries: FeedEntries, now: number): boolean {
  let dropped = false;
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) {
      entries.delete(key);
      dropped = true;
    }
  }
  return dropped;
}

/**
 * Which list field each entry kind feeds; a token's `sid` names a grant, family or session. An
 * unblock feeds none: it only takes a block away (`mergeEntry`).
 */
const LIST_FIELD: Readonly<
  Record<Exclude<IdKind, 'unblocked_account'>, Exclude<keyof RevocationListWire, 'revoked_before'>>
> = {
  session: 'revoked_sids',
  grant: 'revoked_sids',
  third_party_family: 'revoked_sids',
  sandbox_grant: 'revoked_sids',
  runtime_lease: 'revoked_sids',
  workflow_grant: 'revoked_sids',
  pat: 'revoked_pat_ids',
  bot_key: 'revoked_pat_ids',
  kid: 'revoked_kids',
  blocked_account: 'blocked_accounts',
};

/** The serialized list a head covers: its exact text, UTF-8 byte length, and base64url SHA-256. */
export type SerializedList = { text: string; hash: string; bytes: number };

type WireIdField = Exclude<keyof RevocationListWire, 'revoked_before'>;

/**
 * The canonical fields of a list: subject seconds in UTF-16 code-unit order and each id array
 * sorted and free of repeats. Every operation on these fields is linear in their combined size.
 */
export type CanonicalListFields = {
  revokedBefore: readonly (readonly [subject: string, seconds: number])[];
  ids: Readonly<Record<WireIdField, readonly string[]>>;
};

function canonicalFields(
  revokedBefore: ReadonlyMap<string, number>,
  ids: Readonly<Record<WireIdField, ReadonlySet<string>>>
): CanonicalListFields {
  return {
    revokedBefore: [...revokedBefore.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ids: {
      revoked_sids: [...ids.revoked_sids].sort(),
      revoked_kids: [...ids.revoked_kids].sort(),
      revoked_pat_ids: [...ids.revoked_pat_ids].sort(),
      blocked_accounts: [...ids.blocked_accounts].sort(),
    },
  };
}

/** The canonical fields of `entries`, without serializing or hashing them. */
export function canonicalizeEntries(entries: Iterable<FeedEntry>): CanonicalListFields {
  const revokedBefore = new Map<string, number>();
  const ids: Record<WireIdField, Set<string>> = {
    revoked_sids: new Set(),
    revoked_kids: new Set(),
    revoked_pat_ids: new Set(),
    blocked_accounts: new Set(),
  };
  for (const entry of entries) {
    if (entry.kind === 'subject') {
      const seconds = Math.floor(entry.revokedBefore / 1000);
      revokedBefore.set(entry.id, Math.max(revokedBefore.get(entry.id) ?? 0, seconds));
    } else if (entry.kind !== 'unblocked_account') {
      ids[LIST_FIELD[entry.kind]].add(entry.id);
    }
  }
  return canonicalFields(revokedBefore, ids);
}

const EMPTY_CANONICAL_FIELDS: CanonicalListFields = canonicalizeEntries([]);

/** The canonical list text of one set of fields: what `serializeList` writes, by hand. */
export function emitCanonicalList(fields: CanonicalListFields): SerializedList {
  const members = fields.revokedBefore.map(
    ([subject, seconds]) => `${JSON.stringify(subject)}:${String(seconds)}`
  );
  const text =
    `{"revoked_before":{${members.join(',')}}` +
    `,"revoked_sids":${JSON.stringify(fields.ids.revoked_sids)}` +
    `,"revoked_kids":${JSON.stringify(fields.ids.revoked_kids)}` +
    `,"revoked_pat_ids":${JSON.stringify(fields.ids.revoked_pat_ids)}` +
    `,"blocked_accounts":${JSON.stringify(fields.ids.blocked_accounts)}}`;
  return {
    text,
    hash: createHash('sha256').update(text, 'utf8').digest('base64url'),
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

/**
 * The list of `entries` in one canonical form: every id array sorted and free of repeats, the
 * `revoked_before` members in ascending key order, written by hand so that no engine rule on
 * integer-like keys reorders them. Equal entry sets give equal bytes in both feed objects, so
 * their heads name the same hash. `revoked_before` is the subject's time in whole seconds, rounded
 * down, so every token issued before it, whose `iat` is rounded down too, compares at or before it.
 */
export function serializeList(entries: Iterable<FeedEntry>): SerializedList {
  return emitCanonicalList(canonicalizeEntries(entries));
}

function mergeSortedIds(a: readonly string[], b: readonly string[]): string[] {
  const merged: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const left = a[i];
    const right = b[j];
    if (left === undefined || right === undefined) break;
    if (left < right) {
      merged.push(left);
      i += 1;
    } else if (right < left) {
      merged.push(right);
      j += 1;
    } else {
      merged.push(left);
      i += 1;
      j += 1;
    }
  }
  while (i < a.length) {
    const left = a[i];
    if (left !== undefined) merged.push(left);
    i += 1;
  }
  while (j < b.length) {
    const right = b[j];
    if (right !== undefined) merged.push(right);
    j += 1;
  }
  return merged;
}

function mergeTwoFields(a: CanonicalListFields, b: CanonicalListFields): CanonicalListFields {
  const revokedBefore: (readonly [subject: string, seconds: number])[] = [];
  let i = 0;
  let j = 0;
  while (i < a.revokedBefore.length && j < b.revokedBefore.length) {
    const left = a.revokedBefore[i];
    const right = b.revokedBefore[j];
    if (left === undefined || right === undefined) break;
    if (left[0] < right[0]) {
      revokedBefore.push(left);
      i += 1;
    } else if (right[0] < left[0]) {
      revokedBefore.push(right);
      j += 1;
    } else {
      revokedBefore.push([left[0], Math.max(left[1], right[1])]);
      i += 1;
      j += 1;
    }
  }
  while (i < a.revokedBefore.length) {
    const left = a.revokedBefore[i];
    if (left !== undefined) revokedBefore.push(left);
    i += 1;
  }
  while (j < b.revokedBefore.length) {
    const right = b.revokedBefore[j];
    if (right !== undefined) revokedBefore.push(right);
    j += 1;
  }
  return {
    revokedBefore,
    ids: {
      revoked_sids: mergeSortedIds(a.ids.revoked_sids, b.ids.revoked_sids),
      revoked_kids: mergeSortedIds(a.ids.revoked_kids, b.ids.revoked_kids),
      revoked_pat_ids: mergeSortedIds(a.ids.revoked_pat_ids, b.ids.revoked_pat_ids),
      blocked_accounts: mergeSortedIds(a.ids.blocked_accounts, b.ids.blocked_accounts),
    },
  };
}

/**
 * The fields of `fields` merged pairwise in linear time: a subject's seconds take the largest and
 * each id array takes the sorted union. With pre-sorted inputs this costs O(total entries), with
 * no hashing, parsing, or re-sorting.
 */
export function mergeCanonicalFields(fields: readonly CanonicalListFields[]): CanonicalListFields {
  const first = fields[0];
  if (first === undefined) return EMPTY_CANONICAL_FIELDS;
  let merged = first;
  for (let index = 1; index < fields.length; index += 1) {
    const next = fields[index];
    if (next !== undefined) merged = mergeTwoFields(merged, next);
  }
  return merged;
}

/**
 * The shard one entry belongs to: the first nibble (top 4 bits) of the SHA-256 of
 * `${kind}\0${id}`, the same key the entry map uses, so an entry lands in the same shard in
 * every feed object and every rebuild. `% shardCount` is the identity at the wire count
 * (`FEED_SHARD_COUNT`, a power of two) and keeps any other count deterministic.
 */
export function shardIndexOf(entry: Pick<FeedEntry, 'kind' | 'id'>, shardCount: number): number {
  const digest = createHash('sha256').update(`${entry.kind}\u0000${entry.id}`, 'utf8').digest();
  return ((digest[0] ?? 0) >> 4) % shardCount;
}

/**
 * `entries` as `shardCount` serialized lists, shard `i` holding the entries `shardIndexOf`
 * assigns to it. Each shard is a whole canonical list under its own hash, and the union of the
 * shards is the whole list: every entry feeds exactly one wire field in exactly one shard, and
 * a subject's `revoked_before` seconds are in its shard alone. Equal entry sets give equal
 * shard hashes in both feed objects, as the whole list does.
 */
export function serializeShards(
  entries: Iterable<FeedEntry>,
  shardCount: number = FEED_SHARD_COUNT
): SerializedList[] {
  const buckets: FeedEntry[][] = Array.from({ length: shardCount }, () => []);
  for (const entry of entries) {
    buckets[shardIndexOf(entry, shardCount)].push(entry);
  }
  return buckets.map(bucket => serializeList(bucket));
}

/**
 * The whole list the serialized `shards` union to, byte for byte: every shard parsed, its
 * fields merged (a subject's seconds take the largest, each id array the sorted union), and
 * the result emitted in the same canonical form `serializeList` writes. A feed object keeps
 * only the shards of a replaced list and rebuilds its whole text from them on demand, so the
 * bytes — and therefore the hash a legacy verifier checks — are exactly the replaced list's.
 */
export function mergeSerializedShards(shards: readonly SerializedList[]): SerializedList {
  const revokedBefore = new Map<string, number>();
  const ids: Record<WireIdField, Set<string>> = {
    revoked_sids: new Set(),
    revoked_kids: new Set(),
    revoked_pat_ids: new Set(),
    blocked_accounts: new Set(),
  };
  for (const shard of shards) {
    const wire = RevocationListWireSchema.parse(JSON.parse(shard.text));
    for (const [subject, seconds] of Object.entries(wire.revoked_before)) {
      revokedBefore.set(subject, Math.max(revokedBefore.get(subject) ?? 0, seconds));
    }
    for (const id of wire.revoked_sids) ids.revoked_sids.add(id);
    for (const id of wire.revoked_kids) ids.revoked_kids.add(id);
    for (const id of wire.revoked_pat_ids) ids.revoked_pat_ids.add(id);
    for (const id of wire.blocked_accounts) ids.blocked_accounts.add(id);
  }
  return emitCanonicalList(canonicalFields(revokedBefore, ids));
}
