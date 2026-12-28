import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  type RevocationListWire,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { revocationKind } from '../db/tables';

export const grantFeedGrace = sql`interval '20 minutes'`;
export const [grantFeedExpiry, grantFeedCutoff] = [
  sql`now() + ${grantFeedGrace}`,
  sql`now() - ${grantFeedGrace}`,
];

/** Exact match for the `pat` revocation feed expiry check constraint (revoked_at + 15 minutes). */
export const credentialFeedExpiry = sql`now() + interval '15 minutes'`;

/** The standard subject revocation retention window: the bot token lifetime plus a 10-minute grace. */
export const SUBJECT_REVOCATION_KEEP_MINUTES =
  Math.ceil(UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS / 60) + 10;

/** A deleted account's subject revocation retention: 24 hours. */
export const ACCOUNT_DELETED_REVOCATION_KEEP_MINUTES = 24 * 60;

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

const StoredEntryFields = {
  id: EntryShape.id,
  revoked_at: EpochMs,
  expires_at: EpochMs,
};

function toStoredSubject(row: {
  id: string;
  revoked_before: number;
  revoked_at: number;
  expires_at: number;
}): FeedEntry {
  return {
    kind: 'subject',
    id: row.id,
    revokedBefore: row.revoked_before,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
  };
}

function toStoredId(row: {
  kind: IdKind;
  id: string;
  revoked_at: number;
  expires_at: number;
}): FeedEntry {
  return {
    kind: row.kind,
    id: row.id,
    revokedBefore: null,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
  };
}

/** `uts.feed_entries_of_statement()` and the backfill read name the columns this way. */
export const StoredFeedEntrySchema = z.union([
  z
    .strictObject({
      ...StoredEntryFields,
      kind: z.literal('subject'),
      revoked_before: EpochMs,
    })
    .transform(toStoredSubject),
  z
    .strictObject({ ...StoredEntryFields, kind: z.enum(ID_KINDS), revoked_before: z.null() })
    .transform(toStoredId),
]);

/** The same columns as `StoredFeedEntrySchema`, ignoring non-entry SQL columns in a row. */
export const StoredFeedEntryRowSchema = z.union([
  z
    .object({
      ...StoredEntryFields,
      kind: z.literal('subject'),
      revoked_before: EpochMs,
    })
    .transform(toStoredSubject),
  z
    .object({ ...StoredEntryFields, kind: z.enum(ID_KINDS), revoked_before: z.null() })
    .transform(toStoredId),
]);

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

/**
 * The id-list fields of the wire object, in the exact order `emitList` writes them. Every
 * accumulation, merge, canonicalization, and emission path iterates this one tuple, so the field
 * set cannot drift between paths.
 */
const LIST_FIELDS = [
  'revoked_sids',
  'revoked_kids',
  'revoked_pat_ids',
  'blocked_accounts',
] as const satisfies readonly Exclude<keyof RevocationListWire, 'revoked_before'>[];

type ListField = (typeof LIST_FIELDS)[number];

/**
 * Which list field each entry kind feeds; a token's `sid` names a grant, family or session. An
 * unblock feeds none: it only takes a block away (`mergeEntry`).
 */
const LIST_FIELD: Readonly<Record<Exclude<IdKind, 'unblocked_account'>, ListField>> = {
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

type RawFields = {
  revokedBefore: Map<string, number>;
  ids: Record<ListField, Set<string>>;
};

function emptyRawFields(): RawFields {
  const ids = {} as Record<ListField, Set<string>>;
  for (const field of LIST_FIELDS) ids[field] = new Set<string>();
  return { revokedBefore: new Map<string, number>(), ids };
}

function collectFields(entries: Iterable<FeedEntry>): ListFields {
  const { revokedBefore, ids } = emptyRawFields();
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

/**
 * The list of `entries` in one canonical form: every id array sorted and free of repeats, the
 * `revoked_before` members in ascending key order, written by hand so that no engine rule on
 * integer-like keys reorders them. Equal entry sets give equal bytes in both feed objects, so
 * their heads name the same hash. `revoked_before` is the subject's time in whole seconds, rounded
 * down, so every token issued before it, whose `iat` is rounded down too, compares at or before it.
 */
export function serializeList(entries: Iterable<FeedEntry>): SerializedList {
  return emitList(collectFields(entries));
}

/** One canonical list's fields, already sorted: what `emitList` writes and `mergeListFields` merges. */
export type ListFields = {
  revokedBefore: readonly { id: string; seconds: number }[];
} & { [K in ListField]: readonly string[] };

/** Sorts and deduplicates the raw fields one list or shard holds into its canonical form. */
function canonicalFields(
  revokedBefore: ReadonlyMap<string, number>,
  ids: Readonly<Record<ListField, ReadonlySet<string>>>
): ListFields {
  const listFields = {} as Record<ListField, readonly string[]>;
  for (const field of LIST_FIELDS) listFields[field] = [...ids[field]].sort();
  return {
    revokedBefore: [...revokedBefore.keys()].sort().map(id => ({
      id,
      seconds: revokedBefore.get(id) ?? 0,
    })),
    ...listFields,
  };
}

/** One shard's canonical fields beside the serialized list they emit. */
export function serializeFields(entries: Iterable<FeedEntry>): {
  fields: ListFields;
  list: SerializedList;
} {
  const fields = collectFields(entries);
  return { fields, list: emitList(fields) };
}

type IdFields = Readonly<Record<ListField, Iterable<string>>>;

/** Merges one shard's canonical fields into a whole-list accumulator. */
function mergeFields(
  target: RawFields,
  source: IdFields,
  revokedBefore: Iterable<{ id: string; seconds: number }>
): void {
  for (const { id, seconds } of revokedBefore) {
    target.revokedBefore.set(id, Math.max(target.revokedBefore.get(id) ?? 0, seconds));
  }
  for (const field of LIST_FIELDS) {
    for (const id of source[field]) target.ids[field].add(id);
  }
}

/** Merges the canonical fields of shards into the canonical fields of their whole list. */
export function mergeListFields(shards: readonly ListFields[]): ListFields {
  const merged = emptyRawFields();
  for (const shard of shards) mergeFields(merged, shard, shard.revokedBefore);
  return canonicalFields(merged.revokedBefore, merged.ids);
}

/** The canonical list text of one set of fields: what `serializeList` writes, by hand. */
export function emitList(fields: ListFields): SerializedList {
  const members = fields.revokedBefore.map(
    ({ id, seconds }) => `${JSON.stringify(id)}:${String(seconds)}`
  );
  let text = `{"revoked_before":{${members.join(',')}}`;
  for (const field of LIST_FIELDS) {
    text += `,${JSON.stringify(field)}:${JSON.stringify(fields[field])}`;
  }
  text += '}';
  return {
    text,
    hash: createHash('sha256').update(text, 'utf8').digest('base64url'),
    bytes: Buffer.byteLength(text, 'utf8'),
  };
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
 * The whole list the serialized `shards` union to, byte for byte: every shard parsed, its
 * fields merged (a subject's seconds take the largest, each id array the sorted union), and
 * the result emitted in the same canonical form `serializeList` writes. A feed object keeps
 * only the shards of a replaced list and rebuilds its whole text from them on demand, so the
 * bytes — and therefore the hash a legacy verifier checks — are exactly the replaced list's.
 */
export function mergeSerializedShards(shards: readonly SerializedList[]): SerializedList {
  const merged = emptyRawFields();
  for (const shard of shards) {
    // Internal shard text is written by `emitList`, so parsing is enough to merge it exactly.
    const wire = JSON.parse(shard.text) as RevocationListWire;
    mergeFields(
      merged,
      wire,
      Object.entries(wire.revoked_before).map(([id, seconds]) => ({ id, seconds }))
    );
  }
  return emitList(canonicalFields(merged.revokedBefore, merged.ids));
}
