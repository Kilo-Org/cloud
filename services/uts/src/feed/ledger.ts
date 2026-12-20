import { FEED_SHARD_COUNT, FeedListHashSchema } from '@kilocode/uts-contracts';
import {
  canonicalizeEntries,
  emitCanonicalList,
  entryKey,
  FEED_MAX_ENTRIES,
  mergeCanonicalFields,
  mergeEntry,
  mergeSerializedShards,
  shardIndexOf,
  type CanonicalListFields,
  type FeedEntries,
  type FeedEntry,
  type SerializedList,
} from '../revocation/entries';
import type { FeedEntriesRead } from '../revocation/store';
import { signFeedHead } from './head';

/**
 * A backfill reads only `feed_seq` deltas while the last good read started less than this long
 * ago; after a restart or a longer outage it reads every entry still in the feed.
 */
export const FEED_RECENT_READ_MAX_GAP_MS = 15 * 60 * 1000;

/**
 * A feed object signs heads only while its last good backfill started less than this long ago.
 * A head's `iat` is that backfill's start, so verifiers already refuse a head this old (30 s); this
 * bound only stops an object from signing heads nobody can use.
 */
export const FEED_BACKFILL_MAX_AGE_MS = 30 * 1000;

/** A backfill that has not finished after this long no longer blocks the next one. */
export const FEED_BACKFILL_STALL_MS = 30 * 1000;

/**
 * A list stays readable by its hash for this long after it stopped being current, so a verifier
 * that fetched a head from a data centre's cache (up to 5 s) or from an object that has moved on
 * still gets its list, however fast the list changes.
 */
export const FEED_LIST_KEEP_MS = 30 * 1000;

/**
 * Memory bound of the old lists: at most this much list text in all, oldest dropped first. There
 * is no count bound: a list kept for its 30 seconds is one a verifier may still fetch by hash, and
 * small lists cost little. At the 50,000-entry cap one list is a few megabytes, so this bound
 * decides there; at the design's rates the list changes well under once per second and the bound
 * stays far away. A replaced list is kept as its shards (their text is the whole list's, shard by
 * shard, plus each shard's framing), so the bound counts shard bytes — and a rebuilt whole list
 * once one was served — which keeps the retained memory what it was before shards.
 */
export const FEED_MAX_OLD_LIST_BYTES = 16 * 1024 * 1024;

/**
 * Expired entries leave the list at most this often. An expired entry left in the list is
 * harmless, because the tokens it names are past their expiry, and each removal is a new list that
 * every data centre fetches again (design 3, "Revocation feed").
 */
export const FEED_EXPIRY_INTERVAL_MS = 60 * 1000;

/**
 * The feed object logs its size at most this often (`sizeReport`), so an alert fires well before
 * the entry cap stops every head, and the shard churn shows when sharding stops saving downloads.
 */
export const FEED_SIZE_REPORT_INTERVAL_MS = 60 * 1000;

/**
 * The size of the held list: its entries (counted as the cap counts them), its whole-list bytes,
 * and how many shard lists were replaced since the previous report.
 */
export type SizeReport = { entries: number; listBytes: number; shardsChanged: number };

/** The key a head is signed with: the feed object's current key. */
export type HeadSigner = { kid: string; signingKey: CryptoKey };

export type SignedHead = {
  compact: string;
  listHash: string;
  issuedAt: number;
  rev: number;
  /** The `FEED_SHARD_COUNT` shard list hashes the signed payload names beside `listHash`. */
  shards: readonly string[];
};

/** One good backfill: its entries and the sequence `rev` read with them (`0` when none yet issued). */
export type BackfillResult = { entries: readonly FeedEntry[]; rev: number };

/** `refused`: the object holds no fresh backfill, or more entries than the cap. */
export type HeadAnswer = { status: 'signed'; head: SignedHead } | { status: 'refused' };

type Backfill = { status: 'idle' } | { status: 'reading'; startedAt: number };

/**
 * One replaced list, kept by its shards: the whole list is rebuilt from them on demand
 * (`mergeSerializedShards`), so retaining a generation costs one list's text, not two.
 */
type OldList = {
  shards: readonly SerializedList[];
  listHash: string;
  replacedAt: number;
  whole?: SerializedList;
};

/** The retained bytes of one replaced generation: its shards, plus its whole list once rebuilt. */
function oldListBytes(old: OldList): number {
  return old.shards.reduce((total, shard) => total + shard.bytes, 0) + (old.whole?.bytes ?? 0);
}

/** Whether two shard sets name the same lists, hash by hash in shard order. */
function sameShards(a: readonly SerializedList[], b: readonly SerializedList[]): boolean {
  return a.length === b.length && a.every((shard, index) => shard.hash === b[index]?.hash);
}

/** The empty list's canonical fields: the starting point of every shard's cached fields. */
const EMPTY_FIELDS: CanonicalListFields = canonicalizeEntries([]);
const EMPTY_LIST: SerializedList = emitCanonicalList(EMPTY_FIELDS);
const EMPTY_SHARDS: readonly SerializedList[] = Array.from({ length: FEED_SHARD_COUNT }, () =>
  emitCanonicalList(EMPTY_FIELDS)
);

/**
 * The list the object vouches for under one head date (`iat`, whole seconds). Once a head of that
 * date has gone out, no other list is signed under it: a verifier that holds a head refuses one of
 * the same date over another list (`packages/verify`, `adopt`), so a second list would only be
 * refused until a later date. A list that changes under a claimed date waits for the next good
 * backfill that starts in a later second.
 */
type Claim = {
  issuedAt: number;
  list: SerializedList;
  shards: readonly SerializedList[];
  rev: number;
};

/**
 * One feed object's entries, lists and head, as plain data (design 5.6). The object holds no entry
 * in storage: the identity store is the record, and a new ledger signs no head before its first
 * good backfill.
 *
 * A head's `iat` is the start of the last good backfill, rounded down to whole seconds, not the
 * time it was signed: every revocation committed before `iat` is in the list it names, because
 * that backfill read every entry committed before it started. So `iat` advances only with a good
 * backfill, a verifier's head-age limit measures how current the list is, and a verifier that
 * moves to the other object's head (whose `iat` is not older) loses no entry committed before it.
 * Entries a publish adds after that point are in the list too. Under one date the object signs
 * one list only (`Claim`); a list that changes after a head of that date went out gets its head
 * from the next good backfill that starts in a later second.
 */
export class FeedLedger {
  readonly #entries: FeedEntries = new Map();
  /** Each shard's live entries, keyed as `#entries` keys them, for incremental shard rebuilds. */
  readonly #shardEntries: FeedEntries[] = Array.from(
    { length: FEED_SHARD_COUNT },
    (): FeedEntries => new Map()
  );
  /** Each live entry's shard, computed once when the entry first arrives. */
  readonly #entryShards: Map<string, number> = new Map();
  /** Each shard's cached canonical fields, paired with `#liveShards` by index. */
  #shardFields: CanonicalListFields[] = Array.from(
    { length: FEED_SHARD_COUNT },
    () => EMPTY_FIELDS
  );
  /** Each shard's live serialized list; current even when the whole hash did not change. */
  #liveShards: readonly SerializedList[] = EMPTY_SHARDS;
  /** The published generation: what `#list` hashes and the current head names. */
  #list: SerializedList = EMPTY_LIST;
  #shards: readonly SerializedList[] = EMPTY_SHARDS;
  #oldLists: OldList[] = [];
  #head: SignedHead | null = null;
  #claim: Claim | null = null;
  #backfill: Backfill = { status: 'idle' };
  /** When the last good backfill started; null until one succeeds. */
  #lastGoodBackfillAt: number | null = null;
  /** The highest feed revision a good backfill has read; never regresses. */
  #rev = 0;
  #lastExpiryAt = 0;
  #shardsChanged = 0;
  #lastSizeReportAt: number | null = null;

  /** Adds live entries; returns whether the list changed. */
  take(entries: readonly FeedEntry[], now: number): boolean {
    let changed = false;
    const dirty = new Set<number>();
    for (const entry of entries) {
      if (entry.expiresAt <= now) continue;
      if (!mergeEntry(this.#entries, entry)) continue;
      changed = true;
      this.#syncEntry(entryKey(entry), dirty);
      if (entry.kind === 'unblocked_account') {
        this.#syncEntry(entryKey({ kind: 'blocked_account', id: entry.id }), dirty);
      }
    }
    return changed && this.#rebuildShards(now, dirty);
  }

  /**
   * Drops expired entries, at most once per minute; returns whether the list changed. Old lists
   * past their keep time leave here too.
   */
  expire(now: number): boolean {
    this.#oldLists = this.#oldLists.filter(old => now - old.replacedAt < FEED_LIST_KEEP_MS);
    if (now - this.#lastExpiryAt < FEED_EXPIRY_INTERVAL_MS) return false;
    this.#lastExpiryAt = now;
    const dirty = new Set<number>();
    let dropped = false;
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt > now) continue;
      this.#entries.delete(key);
      const shard = this.#entryShards.get(key);
      if (shard !== undefined) {
        this.#entryShards.delete(key);
        this.#shardEntries[shard]?.delete(key);
        dirty.add(shard);
      }
      dropped = true;
    }
    return dropped && this.#rebuildShards(now, dirty);
  }

  /**
   * Whether this object may sign a head: its last good backfill started under 30 s ago, and it
   * holds no more entries than the cap (a list it cannot hold whole is never vouched for).
   */
  vouches(now: number): boolean {
    return (
      this.#lastGoodBackfillAt !== null &&
      now - this.#lastGoodBackfillAt < FEED_BACKFILL_MAX_AGE_MS &&
      this.#entries.size <= FEED_MAX_ENTRIES
    );
  }

  /**
   * Claims the next backfill, or null while another one runs and has not stalled: one admission
   * check before the read starts, so two alarms never read at once. The read is the `feed_seq`
   * delta after the last good `rev` while the last good one is recent enough, and every live entry
   * otherwise.
   */
  startBackfill(now: number): FeedEntriesRead | null {
    const running = this.#backfill;
    if (running.status === 'reading' && now - running.startedAt < FEED_BACKFILL_STALL_MS) {
      return null;
    }
    this.#backfill = { status: 'reading', startedAt: now };
    const last = this.#lastGoodBackfillAt;
    return last !== null && now - last < FEED_RECENT_READ_MAX_GAP_MS
      ? { kind: 'since', afterSeq: this.#rev }
      : { kind: 'all' };
  }

  /**
   * Ends the backfill that started at `startedAt`. A good one adds its entries and moves the last
   * good time forward, never back past a read that started later; entries only grow until they
   * expire, so a read that ends late merges harmlessly. A stalled read that ends after its
   * successor started leaves the successor's claim in place.
   */
  endBackfill(startedAt: number, result: BackfillResult | null, now: number): void {
    if (result !== null) {
      const first = this.#lastGoodBackfillAt === null;
      this.take(result.entries, now);
      if (result.rev > this.#rev) this.#rev = result.rev;
      if (this.#lastGoodBackfillAt === null || startedAt > this.#lastGoodBackfillAt) {
        this.#lastGoodBackfillAt = startedAt;
      }
      // The first good backfill loads the feed into an empty ledger: verifiers already hold
      // those shards, so the load is not churn.
      if (first) this.#shardsChanged = 0;
    }
    const current = this.#backfill;
    if (current.status === 'reading' && current.startedAt === startedAt) {
      this.#backfill = { status: 'idle' };
    }
  }

  /**
   * When a backfill should start so that the current list gets a head: the start of the second
   * after the claimed head date, when the list changed since a head of that date went out; null
   * when the current list has its head or none is claimed. The object moves its alarm to this time,
   * so a published entry reaches a head in about a second instead of at the next alarm run.
   */
  backfillWantedAt(now: number): number | null {
    const claim = this.#claim;
    if (
      claim === null ||
      (claim.list.hash === this.#list.hash &&
        claim.rev === this.#rev &&
        sameShards(claim.shards, this.#shards))
    ) {
      return null;
    }
    return Math.max(now, (claim.issuedAt + 1) * 1000);
  }

  /**
   * The list with this hash: the current whole list or one of its shards, the ones the held head
   * date vouches for, or one replaced in the last 30 seconds (whole, rebuilt from its retained
   * shards, or a shard). A shard hash and a whole-list hash name lists the same way, so a
   * verifier fetches either by the hash the signed head names, with no other route.
   */
  list(listHash: unknown, now: number): SerializedList | null {
    const hash = FeedListHashSchema.safeParse(listHash);
    if (!hash.success) return null;
    if (this.#list.hash === hash.data) return this.#list;
    const shard = this.#shards.find(held => held.hash === hash.data);
    if (shard !== undefined) return shard;
    if (this.#claim?.list.hash === hash.data) return this.#claim.list;
    const claimShard = this.#claim?.shards.find(held => held.hash === hash.data);
    if (claimShard !== undefined) return claimShard;
    for (const old of this.#oldLists) {
      if (now - old.replacedAt >= FEED_LIST_KEEP_MS) continue;
      if (old.listHash === hash.data) {
        old.whole ??= mergeSerializedShards(old.shards);
        const whole = old.whole;
        // Caching the rebuilt whole counts toward the bound: re-enforce it now, evicting the
        // oldest generations, so retained memory stays at most FEED_MAX_OLD_LIST_BYTES.
        this.#pruneOldLists();
        return whole;
      }
      const oldShard = old.shards.find(held => held.hash === hash.data);
      if (oldShard !== undefined) return oldShard;
    }
    return null;
  }

  /**
   * The head as of the last good backfill: for the list claimed under that backfill's date, which
   * the first head of the date claims before it is signed (one admission check before the await,
   * so two concurrent calls never sign two lists under one date). The held head is reused while it
   * names that list and date. A list that changed after the claim keeps the claimed head until a
   * backfill dates a new one (`backfillWantedAt`).
   */
  async head(signer: HeadSigner, now: number): Promise<HeadAnswer> {
    if (!this.vouches(now) || this.#lastGoodBackfillAt === null) return { status: 'refused' };
    const issuedAt = Math.floor(this.#lastGoodBackfillAt / 1000);
    if (this.#claim === null || this.#claim.issuedAt < issuedAt) {
      this.#claim = { issuedAt, list: this.#list, shards: this.#shards, rev: this.#rev };
    }
    const { list, shards, rev } = this.#claim;
    const shardHashes = shards.map(shard => shard.hash);
    const held = this.#head;
    if (
      held !== null &&
      held.listHash === list.hash &&
      held.issuedAt === issuedAt &&
      held.rev === rev &&
      held.shards.length === shardHashes.length &&
      held.shards.every((hash, index) => hash === shardHashes[index])
    ) {
      return { status: 'signed', head: held };
    }
    const compact = await signFeedHead(signer.signingKey, signer.kid, {
      iat: issuedAt,
      list_hash: list.hash,
      rev,
      shards: shardHashes,
    });
    const signed: SignedHead = { compact, listHash: list.hash, issuedAt, rev, shards: shardHashes };
    const latest = this.#head;
    if (latest === null || latest.issuedAt <= issuedAt) this.#head = signed;
    return { status: 'signed', head: signed };
  }

  /**
   * The size of the held list, at most once per `FEED_SIZE_REPORT_INTERVAL_MS`; null before the
   * first good backfill, when the empty ledger says nothing about the feed.
   */
  sizeReport(now: number): SizeReport | null {
    if (this.#lastGoodBackfillAt === null) return null;
    const last = this.#lastSizeReportAt;
    if (last !== null && now - last < FEED_SIZE_REPORT_INTERVAL_MS) return null;
    this.#lastSizeReportAt = now;
    const report = {
      entries: this.#entries.size,
      listBytes: this.#list.bytes,
      shardsChanged: this.#shardsChanged,
    };
    this.#shardsChanged = 0;
    return report;
  }

  /** Drops the oldest replaced generations until their retained bytes fit the memory bound. */
  #pruneOldLists(): void {
    let bytes = this.#oldLists.reduce((total, old) => total + oldListBytes(old), 0);
    while (bytes > FEED_MAX_OLD_LIST_BYTES && this.#oldLists.length > 0) {
      const dropped = this.#oldLists.pop();
      bytes -= dropped === undefined ? 0 : oldListBytes(dropped);
    }
  }

  /** Mirrors one entry key from `#entries` into its shard bucket and marks that shard dirty. */
  #syncEntry(key: string, dirty: Set<number>): void {
    const entry = this.#entries.get(key);
    const shard = this.#entryShards.get(key);
    if (entry === undefined) {
      if (shard === undefined) return;
      this.#entryShards.delete(key);
      this.#shardEntries[shard]?.delete(key);
      dirty.add(shard);
      return;
    }
    if (shard === undefined) {
      const index = shardIndexOf(entry, FEED_SHARD_COUNT);
      this.#entryShards.set(key, index);
      this.#shardEntries[index]?.set(key, entry);
      dirty.add(index);
      return;
    }
    this.#shardEntries[shard]?.set(key, entry);
    dirty.add(shard);
  }

  /**
   * Re-canonicalizes only `dirty` shards into the live cache, reuses every clean shard by
   * reference, and builds the whole list by merging the cached canonical fields of all shards.
   * Returns false when no live shard's hash changed or the whole hash stayed the same; only a
   * changed whole list publishes shards, rotates retained generations, and counts shard churn.
   */
  #rebuildShards(now: number, dirty: ReadonlySet<number>): boolean {
    if (dirty.size === 0) return false;
    const nextFields = this.#shardFields.slice();
    const liveShards = this.#liveShards.slice();
    let liveChanged = false;
    for (const index of dirty) {
      const fields = canonicalizeEntries(this.#shardEntries[index]?.values() ?? []);
      nextFields[index] = fields;
      const shard = emitCanonicalList(fields);
      if (shard.hash === this.#liveShards[index]?.hash) continue;
      liveShards[index] = shard;
      liveChanged = true;
    }
    this.#shardFields = nextFields;
    if (!liveChanged) return false;
    this.#liveShards = liveShards;
    const list = emitCanonicalList(mergeCanonicalFields(nextFields));
    if (list.hash === this.#list.hash) return false;
    const shardsChanged = liveShards.reduce(
      (total, shard, index) => total + (shard.hash === this.#shards[index]?.hash ? 0 : 1),
      0
    );
    const replaced: OldList = { shards: this.#shards, listHash: this.#list.hash, replacedAt: now };
    this.#oldLists = [replaced, ...this.#oldLists];
    this.#pruneOldLists();
    this.#list = list;
    this.#shardsChanged += shardsChanged;
    this.#shards = liveShards;
    return true;
  }
}
