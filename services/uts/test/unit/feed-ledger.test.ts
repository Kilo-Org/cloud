import { createHash } from 'node:crypto';
import {
  FEED_HEAD_TYPE,
  FEED_SHARD_COUNT,
  FeedHeadPayloadSchema,
  feedKid,
  feedListHash,
  RevocationListWireSchema,
  type RevocationListWire,
} from '@kilocode/uts-contracts';
import {
  calculateJwkThumbprint,
  compactVerify,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
} from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as RevocationEntries from '../../src/revocation/entries';
import {
  FEED_BACKFILL_MAX_AGE_MS,
  FEED_BACKFILL_STALL_MS,
  FEED_EXPIRY_INTERVAL_MS,
  FEED_LIST_KEEP_MS,
  FEED_MAX_OLD_LIST_BYTES,
  FEED_RECENT_READ_MAX_GAP_MS,
  FEED_SIZE_REPORT_INTERVAL_MS,
  FeedLedger,
  type HeadSigner,
  type SignedHead,
} from '../../src/feed/ledger';
import {
  FEED_MAX_ENTRIES,
  mergeSerializedShards,
  serializeList,
  serializeShards,
  shardIndexOf,
  type FeedEntry,
  type SerializedList,
} from '../../src/revocation/entries';

const work = vi.hoisted(() => ({
  shardIndexOf: 0,
  serializeList: 0,
  serializeShards: 0,
  mergeSerializedShards: 0,
  canonicalizeEntries: 0,
  emitCanonicalList: 0,
  mergeCanonicalFields: 0,
}));

vi.mock('../../src/revocation/entries', async importOriginal => {
  const actual = await importOriginal<typeof RevocationEntries>();
  return {
    ...actual,
    shardIndexOf: (...args: Parameters<typeof actual.shardIndexOf>) => {
      work.shardIndexOf += 1;
      return actual.shardIndexOf(...args);
    },
    serializeList: (...args: Parameters<typeof actual.serializeList>) => {
      work.serializeList += 1;
      return actual.serializeList(...args);
    },
    serializeShards: (...args: Parameters<typeof actual.serializeShards>) => {
      work.serializeShards += 1;
      return actual.serializeShards(...args);
    },
    mergeSerializedShards: (...args: Parameters<typeof actual.mergeSerializedShards>) => {
      work.mergeSerializedShards += 1;
      return actual.mergeSerializedShards(...args);
    },
    canonicalizeEntries: (...args: Parameters<typeof actual.canonicalizeEntries>) => {
      work.canonicalizeEntries += 1;
      return actual.canonicalizeEntries(...args);
    },
    emitCanonicalList: (...args: Parameters<typeof actual.emitCanonicalList>) => {
      work.emitCanonicalList += 1;
      return actual.emitCanonicalList(...args);
    },
    mergeCanonicalFields: (...args: Parameters<typeof actual.mergeCanonicalFields>) => {
      work.mergeCanonicalFields += 1;
      return actual.mergeCanonicalFields(...args);
    },
  };
});

function resetWork(): void {
  work.shardIndexOf = 0;
  work.serializeList = 0;
  work.serializeShards = 0;
  work.mergeSerializedShards = 0;
  work.canonicalizeEntries = 0;
  work.emitCanonicalList = 0;
  work.mergeCanonicalFields = 0;
}

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

const grant = (id: string, expiresAt = T0 + 20 * MINUTE): FeedEntry => ({
  kind: 'grant',
  id,
  revokedBefore: null,
  revokedAt: T0,
  expiresAt,
});

let signer: HeadSigner;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  const kid = feedKid(
    0,
    await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: String(jwk.x) })
  );
  signer = { kid, signingKey: pair.privateKey };
  publicKey = pair.publicKey;
});

/** A ledger whose first backfill, started at `at`, found `entries` at feed revision `rev`. */
function backfilled(entries: readonly FeedEntry[] = [], at = T0, rev = 0): FeedLedger {
  const ledger = new FeedLedger();
  expect(ledger.startBackfill(at)).toEqual({ kind: 'all' });
  ledger.endBackfill(at, { entries, rev }, at);
  return ledger;
}

/** One good backfill started at `at` that found `entries` at feed revision `rev`. */
function backfill(
  ledger: FeedLedger,
  at: number,
  entries: readonly FeedEntry[] = [],
  rev = 0
): void {
  expect(ledger.startBackfill(at)).not.toBeNull();
  ledger.endBackfill(at, { entries, rev }, at);
}

async function signed(ledger: FeedLedger, now: number): Promise<SignedHead> {
  const answer = await ledger.head(signer, now);
  if (answer.status !== 'signed') throw new Error('head refused');
  return answer.head;
}

async function verified(compact: string) {
  const { payload } = await compactVerify(compact, publicKey);
  return FeedHeadPayloadSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
}

const sidsOf = (ledger: FeedLedger, head: SignedHead, now: number) =>
  RevocationListWireSchema.parse(JSON.parse(ledger.list(head.listHash, now)?.text ?? ''))
    .revoked_sids;

describe('vouching', () => {
  it('signs nothing before its first good backfill or after a failed one', async () => {
    const ledger = new FeedLedger();
    expect(await ledger.head(signer, T0)).toEqual({ status: 'refused' });
    ledger.startBackfill(T0);
    ledger.endBackfill(T0, null, T0);
    expect(ledger.vouches(T0)).toBe(false);
  });

  it('vouches for 30 seconds after the start of its last good backfill', () => {
    const ledger = backfilled();
    expect(ledger.vouches(T0 + FEED_BACKFILL_MAX_AGE_MS - 1)).toBe(true);
    expect(ledger.vouches(T0 + FEED_BACKFILL_MAX_AGE_MS)).toBe(false);
  });

  it('never moves the last good time back for a read that ends late', () => {
    const ledger = backfilled();
    const late = T0 + FEED_BACKFILL_STALL_MS;
    expect(ledger.startBackfill(late)).not.toBeNull();
    ledger.endBackfill(late, { entries: [], rev: 0 }, late);
    ledger.endBackfill(T0 + 1, { entries: [], rev: 0 }, late);
    expect(ledger.vouches(late + FEED_BACKFILL_MAX_AGE_MS - 1)).toBe(true);
  });

  it('refuses to sign while it holds more entries than the cap', async () => {
    const many = Array.from({ length: FEED_MAX_ENTRIES + 1 }, (_, index) => grant(`g-${index}`));
    const ledger = backfilled(many);
    expect(ledger.vouches(T0)).toBe(false);
    expect(await ledger.head(signer, T0)).toEqual({ status: 'refused' });
  });
});

describe('startBackfill', () => {
  it('admits one read at a time until it stalls', () => {
    const ledger = new FeedLedger();
    expect(ledger.startBackfill(T0)).toEqual({ kind: 'all' });
    expect(ledger.startBackfill(T0 + FEED_BACKFILL_STALL_MS - 1)).toBeNull();
    expect(ledger.startBackfill(T0 + FEED_BACKFILL_STALL_MS)).toEqual({ kind: 'all' });
  });

  it('reads feed_seq deltas after a recent good read, and everything after a long gap', () => {
    const ledger = backfilled([], T0, 12);
    const next = T0 + 5000;
    expect(ledger.startBackfill(next)).toEqual({ kind: 'since', afterSeq: 12 });
    ledger.endBackfill(next, null, next);
    const gap = T0 + FEED_RECENT_READ_MAX_GAP_MS;
    expect(ledger.startBackfill(gap)).toEqual({ kind: 'all' });
  });
});

describe('heads', () => {
  it('signs an EdDSA head of the feed type under the feed kid over the current list', async () => {
    const ledger = backfilled([grant('g-1')], T0 + 1500);
    const head = await signed(ledger, T0 + 4000);
    expect(decodeProtectedHeader(head.compact)).toEqual({
      alg: 'EdDSA',
      typ: FEED_HEAD_TYPE,
      kid: signer.kid,
    });
    expect(await verified(head.compact)).toEqual({
      iat: (T0 + 1000) / 1000,
      list_hash: head.listHash,
      rev: 0,
      shards: serializeShards([grant('g-1')], FEED_SHARD_COUNT).map(shard => shard.hash),
    });
    expect(head.shards).toEqual(
      serializeShards([grant('g-1')], FEED_SHARD_COUNT).map(shard => shard.hash)
    );
    const list = ledger.list(head.listHash, T0 + 4000);
    expect(await feedListHash(new Uint8Array(new TextEncoder().encode(list?.text)))).toBe(
      head.listHash
    );
  });

  it('dates a head by its last good backfill, not by when it is signed', async () => {
    const ledger = backfilled([], T0);
    const first = await signed(ledger, T0 + 20_000);
    expect(first.issuedAt).toBe(T0 / 1000);
    // Only a good backfill moves the date forward.
    backfill(ledger, T0 + 25_000);
    expect((await signed(ledger, T0 + 26_000)).issuedAt).toBe((T0 + 25_000) / 1000);
  });

  it('never signs another list under a date it already signed, and asks for the backfill that dates the new list', async () => {
    // A verifier that holds a head refuses a head of the same second over another list, so a
    // publish that changes the list keeps the held head until a backfill that started in a later
    // second dates a head for the new list.
    const ledger = backfilled([], T0 + 200);
    const first = await signed(ledger, T0 + 300);
    expect(ledger.backfillWantedAt(T0 + 300)).toBeNull();
    ledger.take([grant('g-1')], T0 + 400);
    expect(await signed(ledger, T0 + 400)).toEqual(first);
    expect(ledger.backfillWantedAt(T0 + 400)).toBe(T0 + 1000);
    backfill(ledger, T0 + 900);
    expect(await signed(ledger, T0 + 900)).toEqual(first);
    expect(ledger.backfillWantedAt(T0 + 900)).toBe(T0 + 1000);
    backfill(ledger, T0 + 1000);
    const next = await signed(ledger, T0 + 1000);
    expect(next.issuedAt).toBe(first.issuedAt + 1);
    expect(sidsOf(ledger, next, T0 + 1000)).toEqual(['g-1']);
    expect(ledger.backfillWantedAt(T0 + 1000)).toBeNull();
    // The held head's list stays readable while that head is served.
    expect(ledger.list(first.listHash, T0 + 1000)).not.toBeNull();
  });

  it('signs a changed list under the same date while no head of that date went out', async () => {
    const ledger = backfilled([], T0);
    ledger.take([grant('g-1')], T0 + 100);
    expect(ledger.backfillWantedAt(T0 + 100)).toBeNull();
    const head = await signed(ledger, T0 + 100);
    expect(head.issuedAt).toBe(T0 / 1000);
    expect(sidsOf(ledger, head, T0 + 100)).toEqual(['g-1']);
  });

  it('answers a repeated head after its good backfill with the held signature and no new backfill', async () => {
    const ledger = new FeedLedger();
    expect(ledger.startBackfill(T0)).toEqual({ kind: 'all' });
    ledger.endBackfill(T0, { entries: [grant('g-1')], rev: 0 }, T0);
    const first = await signed(ledger, T0);
    expect(ledger.backfillWantedAt(T0)).toBeNull();
    const second = await signed(ledger, T0 + 10_000);
    expect(second).toBe(first);
    expect(ledger.backfillWantedAt(T0 + 10_000)).toBeNull();
  });

  it('signs no second list under one date, even when the list changes while a head is signed', async () => {
    const ledger = backfilled();
    const signing = ledger.head(signer, T0);
    ledger.take([grant('g-1')], T0);
    const first = await signing;
    const next = await signed(ledger, T0 + 1);
    expect(first.status === 'signed' && first.head.listHash).toBe(next.listHash);
    expect(ledger.list(next.listHash, T0 + 1)).not.toBeNull();
  });

  it('lets no switch between objects drop an entry committed before the newer head', async () => {
    // Object A got the entry by publish; object B missed the publish. Every revocation committed
    // before a backfill starts is in what that backfill reads, so B's next good backfill carries
    // it, and B's head is dated by that backfill.
    const committedAt = T0 + 2000;
    const entry = { ...grant('missed'), revokedAt: committedAt };
    const a = backfilled([], T0);
    const b = backfilled([], T0);
    a.take([entry], committedAt);
    const headA = await signed(a, committedAt);
    const before = await signed(b, committedAt);
    // B's head without the entry is no newer than the commit: a verifier holding A's head keeps
    // the entry until B's iat passes the commit, and then B has it.
    expect(before.issuedAt * 1000).toBeLessThan(committedAt);
    expect(before.issuedAt).toBeLessThanOrEqual(headA.issuedAt);
    backfill(b, T0 + 5000, [entry]);
    const after = await signed(b, T0 + 5000);
    expect(after.issuedAt * 1000).toBeGreaterThanOrEqual(committedAt);
    expect(sidsOf(b, after, T0 + 5000)).toContain('missed');
  });
});

describe('feed revision', () => {
  it('signs the backfill rev into the head payload', async () => {
    const ledger = backfilled([grant('g-1')], T0, 10);
    const head = await signed(ledger, T0);
    expect(head.rev).toBe(10);
    expect((await verified(head.compact)).rev).toBe(10);
  });

  it('never regresses to a lower rev from a stale backfill', async () => {
    const ledger = backfilled([grant('g-1')], T0, 10);
    // A lagging replica answers a later backfill at rev 9: its entries merge, its rev does not.
    backfill(ledger, T0 + 5000, [], 9);
    const head = await signed(ledger, T0 + 5000);
    expect(head.rev).toBe(10);
    expect((await verified(head.compact)).rev).toBe(10);
    expect(sidsOf(ledger, head, T0 + 5000)).toEqual(['g-1']);
    // A genuinely newer rev still advances on the next claim.
    backfill(ledger, T0 + 10_000, [], 11);
    expect((await signed(ledger, T0 + 10_000)).rev).toBe(11);
  });
});

describe('lists', () => {
  it('takes live entries only and serves each list by its hash', async () => {
    const ledger = backfilled([grant('g-1'), grant('expired', T0)]);
    const head = await signed(ledger, T0);
    expect(sidsOf(ledger, head, T0)).toEqual(['g-1']);
    expect(ledger.list('not a hash', T0)).toBeNull();
    expect(ledger.list('A'.repeat(43), T0)).toBeNull();
  });

  it('drops the oldest kept lists first once their text passes 16 MB', async () => {
    // Each step adds about 2.3 MB of ids (45,000 entries in all, under the 50,000 cap), so the lists
    // are about 2.3, 4.5, 6.8, 9.1 and 11.3 MB. With the last one current, the 9.1 and 6.8 MB lists
    // fit under the bound beside it and the two oldest go.
    const big = (step: number) =>
      Array.from({ length: 9_000 }, (_, index) => grant(`${step}-${index}-${'x'.repeat(240)}`));
    const ledger = backfilled();
    const held: FeedEntry[] = [];
    const hashes: string[] = [];
    for (let step = 0; step < 5; step += 1) {
      const entries = big(step);
      held.push(...entries);
      ledger.take(entries, T0 + step);
      hashes.push(serializeList(held).hash);
    }
    const now = T0 + 10;
    expect(hashes.map(hash => ledger.list(hash, now) !== null)).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    const heldBytes = hashes
      .slice(2, 4)
      .reduce((total, hash) => total + (ledger.list(hash, now)?.text.length ?? 0), 0);
    expect(heldBytes).toBeLessThanOrEqual(FEED_MAX_OLD_LIST_BYTES);
  });

  it('keeps more than 64 small lists while they fit the byte bound', async () => {
    const ledger = backfilled();
    const held: FeedEntry[] = [];
    const hashes: string[] = [];
    // 100 changes in 10 seconds; each list is far under the byte bound.
    for (let step = 0; step < 100; step += 1) {
      const at = T0 + step * 100;
      const entry = grant(`many-${step}`);
      held.push(entry);
      ledger.take([entry], at);
      hashes.push(serializeList(held).hash);
    }
    const now = T0 + 10_000;
    expect(hashes.filter(hash => ledger.list(hash, now) !== null)).toHaveLength(100);
  });

  it('keeps every list for 30 seconds after it was replaced, at more than 4 changes per second', async () => {
    const ledger = backfilled();
    const held: FeedEntry[] = [];
    const hashes: string[] = [];
    // 40 changes in 4 seconds: 10 per second.
    for (let step = 0; step < 40; step += 1) {
      const at = T0 + step * 100;
      const entry = grant(`g-${step}`);
      held.push(entry);
      ledger.take([entry], at);
      hashes.push(serializeList(held).hash);
    }
    const now = T0 + 4000;
    for (const hash of hashes) expect(ledger.list(hash, now)).not.toBeNull();
    // Pick the earliest multi-shard whole-list hash (not equal to any single shard of any step).
    const allStepShards = new Set<string>();
    for (let step = 0; step < held.length; step++) {
      for (const shard of serializeShards(held.slice(0, step + 1), FEED_SHARD_COUNT)) {
        allStepShards.add(shard.hash);
      }
    }
    const replacedIdx = hashes.findIndex(hash => !allStepShards.has(hash));
    expect(replacedIdx).toBeGreaterThanOrEqual(0);
    const replaced = hashes[replacedIdx] ?? '';
    const replacedAt = T0 + (replacedIdx + 1) * 100;
    expect(ledger.list(replaced, replacedAt + FEED_LIST_KEEP_MS - 1)).not.toBeNull();
    expect(ledger.list(replaced, replacedAt + FEED_LIST_KEEP_MS)).toBeNull();
  });

  it('drops expired entries at most once a minute, so expiries do not churn the list', () => {
    const ledger = backfilled([grant('a', T0 + MINUTE), grant('b', T0 + MINUTE + 5000)]);
    expect(ledger.expire(T0 + MINUTE)).toBe(true);
    expect(ledger.expire(T0 + MINUTE + 5000)).toBe(false);
    expect(ledger.expire(T0 + MINUTE + FEED_EXPIRY_INTERVAL_MS)).toBe(true);
    expect(ledger.expire(T0 + 3 * MINUTE + FEED_EXPIRY_INTERVAL_MS)).toBe(false);
  });

  it('reports a change only when the list changes', () => {
    const ledger = backfilled([grant('g-1')]);
    expect(ledger.take([grant('g-1')], T0)).toBe(false);
    expect(ledger.take([grant('g-2')], T0)).toBe(true);
  });
});

describe('shards', () => {
  const subject = (id: string, revokedBefore = T0): FeedEntry => ({
    kind: 'subject',
    id,
    revokedBefore,
    revokedAt: T0,
    expiresAt: T0 + 20 * MINUTE,
  });
  const idEntry = (kind: 'grant' | 'pat' | 'kid' | 'blocked_account', id: string): FeedEntry => ({
    kind,
    id,
    revokedBefore: null,
    revokedAt: T0,
    expiresAt: T0 + 20 * MINUTE,
  });
  const entries: FeedEntry[] = [
    grant('g-1'),
    subject('user-1'),
    idEntry('pat', 'pat-1'),
    idEntry('kid', 'kid-1'),
    idEntry('blocked_account', 'acct-1'),
    {
      kind: 'unblocked_account',
      id: 'acct-free',
      revokedBefore: null,
      revokedAt: T0,
      expiresAt: T0 + 20 * MINUTE,
    },
  ];
  const wireOf = (shard: SerializedList): RevocationListWire =>
    RevocationListWireSchema.parse(JSON.parse(shard.text));
  /** The wire field one entry feeds, as `serializeList` maps it. */
  const fieldOf = (entry: FeedEntry): string => {
    if (entry.kind === 'subject') return 'revoked_before';
    if (entry.kind === 'pat') return 'revoked_pat_ids';
    if (entry.kind === 'kid') return 'revoked_kids';
    if (entry.kind === 'blocked_account') return 'blocked_accounts';
    return 'revoked_sids';
  };
  const idsIn = (wire: RevocationListWire, entry: FeedEntry): string[] => {
    const key = fieldOf(entry);
    if (key === 'revoked_before') return Object.keys(wire.revoked_before);
    if (key === 'revoked_pat_ids') return wire.revoked_pat_ids;
    if (key === 'revoked_kids') return wire.revoked_kids;
    if (key === 'blocked_accounts') return wire.blocked_accounts;
    return wire.revoked_sids;
  };

  it('assigns each entry deterministically to the shard its kind and id hash names', () => {
    const shards = serializeShards(entries, FEED_SHARD_COUNT);
    expect(shards).toHaveLength(FEED_SHARD_COUNT);
    expect(serializeShards(entries, FEED_SHARD_COUNT)).toEqual(shards);
    for (const shard of shards) expect(wireOf(shard)).toBeDefined();
    for (const entry of entries) {
      const digest = createHash('sha256').update(`${entry.kind}\u0000${entry.id}`, 'utf8').digest();
      const expected = (digest[0] ?? 0) >> 4;
      shards.forEach((shard, index) => {
        if (entry.kind === 'unblocked_account') return;
        const present = idsIn(wireOf(shard), entry).includes(entry.id);
        expect(present).toBe(index === expected);
      });
    }
  });

  it('unions the 16 shards to exactly the whole list', () => {
    const whole = serializeList(entries);
    const merged = mergeSerializedShards(serializeShards(entries, FEED_SHARD_COUNT));
    expect(wireOf(merged)).toEqual(wireOf(whole));
    expect(merged.hash).toBe(whole.hash);
    expect(merged.text).toBe(whole.text);
    const empty = serializeShards([], FEED_SHARD_COUNT);
    expect(new Set(empty.map(shard => shard.hash))).toEqual(new Set([serializeList([]).hash]));
    expect(mergeSerializedShards(empty).hash).toBe(serializeList([]).hash);
  });

  it('keeps every shard of a 50,000-entry list under the 512 KiB inline cap', () => {
    const many = Array.from({ length: FEED_MAX_ENTRIES }, (_, index) => grant(`g-${index}`));
    const shards = serializeShards(many, FEED_SHARD_COUNT);
    expect(shards).toHaveLength(FEED_SHARD_COUNT);
    for (const shard of shards) expect(shard.bytes).toBeLessThanOrEqual(512 * 1024);
    expect(mergeSerializedShards(shards).hash).toBe(serializeList(many).hash);
  });

  it('signs the 16 shard hashes beside list_hash and serves every shard by its hash', async () => {
    const ledger = backfilled(entries, T0, 7);
    const head = await signed(ledger, T0);
    const expected = serializeShards(entries, FEED_SHARD_COUNT);
    expect(head.shards).toEqual(expected.map(shard => shard.hash));
    expect((await verified(head.compact)).shards).toEqual([...head.shards]);
    for (const shard of expected) {
      const served = ledger.list(shard.hash, T0);
      expect(served?.text).toBe(shard.text);
      expect(
        served === null
          ? null
          : await feedListHash(new Uint8Array(new TextEncoder().encode(served.text)))
      ).toBe(shard.hash);
    }
    expect(ledger.list(head.listHash, T0)?.hash).toBe(head.listHash);
  });

  it('keeps the claimed head and its shards until a backfill dates the changed list', async () => {
    const ledger = backfilled([grant('g-1')], T0);
    const first = await signed(ledger, T0);
    ledger.take([grant('g-2')], T0 + 100);
    expect(await signed(ledger, T0 + 100)).toEqual(first);
    expect(ledger.backfillWantedAt(T0 + 100)).toBe(T0 + 1000);
    backfill(ledger, T0 + 1000);
    const next = await signed(ledger, T0 + 1000);
    expect(next.listHash).not.toBe(first.listHash);
    expect([...next.shards]).not.toEqual([...first.shards]);
    expect(ledger.list(first.listHash, T0 + 1000)?.hash).toBe(first.listHash);
  });

  it('serves a replaced list whole and by shard for 30 seconds, then neither', () => {
    // Entries expire at T0 + 50 so the T0 + 100 backfill drops them from both whole list and shards.
    const initial = [grant('g-1', T0 + 50), grant('g-2', T0 + 50), grant('g-3', T0 + 50)];
    const ledger = backfilled(initial, T0);
    const whole = serializeList(initial);
    const nonEmpty = serializeShards(initial, FEED_SHARD_COUNT).find(
      shard => shard.bytes > serializeList([]).bytes
    );
    if (nonEmpty === undefined) throw new Error('fixture has no non-empty shard');
    const replacedAt = T0 + 100_000;
    expect(ledger.expire(replacedAt)).toBe(true);
    expect(ledger.list(whole.hash, replacedAt)?.text).toBe(whole.text);
    expect(ledger.list(nonEmpty.hash, replacedAt)?.text).toBe(nonEmpty.text);
    expect(ledger.list(whole.hash, replacedAt + FEED_LIST_KEEP_MS)).toBeNull();
    expect(ledger.list(nonEmpty.hash, replacedAt + FEED_LIST_KEEP_MS)).toBeNull();
  });

  it('keeps retained old-list bytes bounded after a legacy whole-list read', () => {
    // One generation whose shards alone sit under the cap but whose shards plus its rebuilt
    // whole list exceed it: serving the whole list must evict it rather than double-count.
    const initial = Array.from({ length: 5_000 }, (_, index) =>
      grant(`g-${index}-${'x'.repeat(2_000)}`)
    );
    const ledger = backfilled(initial, T0);
    const whole = serializeList(initial);
    expect(whole.bytes).toBeGreaterThan(FEED_MAX_OLD_LIST_BYTES / 2);
    expect(whole.bytes).toBeLessThan(FEED_MAX_OLD_LIST_BYTES);
    const replacedAt = T0 + 100;
    ledger.take([grant('g-new')], replacedAt);
    expect(ledger.list(whole.hash, replacedAt)?.hash).toBe(whole.hash);
    // The rebuilt whole was cached and the cap re-enforced: the generation no longer retained.
    expect(ledger.list(whole.hash, replacedAt)).toBeNull();
  });
});

describe('incremental rebuilds', () => {
  const subjectEntry = (id: string, revokedBefore: number): FeedEntry => ({
    kind: 'subject',
    id,
    revokedBefore,
    revokedAt: T0,
    expiresAt: T0 + 20 * MINUTE,
  });

  it('re-canonicalizes only dirty shards and never re-parses shards or rebuilds the whole list redundantly', () => {
    const entries = Array.from({ length: 64 }, (_, index) => grant(`g-${index}`));
    const ledger = backfilled(entries, T0);
    resetWork();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      // Extending expiry changes the entry but not its canonical list fields.
      expect(ledger.take([grant('g-0', T0 + 30 * MINUTE)], T0 + 1)).toBe(false);
      expect(work.shardIndexOf).toBe(0);
      expect(work.canonicalizeEntries).toBe(1);
      expect(work.emitCanonicalList).toBe(1);
      expect(work.mergeCanonicalFields).toBe(0);
      expect(work.serializeList).toBe(0);
      expect(work.serializeShards).toBe(0);
      expect(work.mergeSerializedShards).toBe(0);
      expect(parse).not.toHaveBeenCalled();

      resetWork();
      const added = grant('brand-new');
      expect(ledger.take([added], T0 + 2)).toBe(true);
      expect(work.shardIndexOf).toBe(1);
      expect(work.canonicalizeEntries).toBe(1);
      expect(work.emitCanonicalList).toBe(2);
      expect(work.mergeCanonicalFields).toBe(1);
      expect(work.serializeList).toBe(0);
      expect(work.serializeShards).toBe(0);
      expect(work.mergeSerializedShards).toBe(0);
      expect(parse).not.toHaveBeenCalled();

      const all = [...entries, added];
      expect(ledger.list(serializeList(all).hash, T0 + 2)?.text).toBe(serializeList(all).text);
    } finally {
      parse.mockRestore();
    }
  });

  it('drops an expired entry without rehashing surviving entries', () => {
    const entries = Array.from({ length: 64 }, (_, index) => grant(`g-${index}`));
    const expiring = grant('soon', T0 + 61_000);
    const ledger = backfilled([...entries, expiring], T0);
    resetWork();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(ledger.expire(T0 + 61_000)).toBe(true);
      expect(work.shardIndexOf).toBe(0);
      expect(work.canonicalizeEntries).toBe(1);
      expect(work.emitCanonicalList).toBe(2);
      expect(work.mergeCanonicalFields).toBe(1);
      expect(work.serializeList).toBe(0);
      expect(work.serializeShards).toBe(0);
      expect(work.mergeSerializedShards).toBe(0);
      expect(parse).not.toHaveBeenCalled();
      expect(ledger.list(serializeList(entries).hash, T0 + 61_000)?.text).toBe(
        serializeList(entries).text
      );
    } finally {
      parse.mockRestore();
    }
  });

  it('ignores metadata-only updates including sub-second revokedBefore raises', async () => {
    const ledger = backfilled([subjectEntry('s-1', T0)], T0);
    const head = await signed(ledger, T0);
    resetWork();
    expect(ledger.take([subjectEntry('s-1', T0 + 500)], T0 + 1)).toBe(false);
    expect(work.shardIndexOf).toBe(0);
    expect(work.emitCanonicalList).toBe(1);
    expect(work.mergeCanonicalFields).toBe(0);
    expect(work.serializeShards).toBe(0);
    expect(work.mergeSerializedShards).toBe(0);
    expect(ledger.backfillWantedAt(T0 + 1)).toBeNull();
    expect(ledger.list(head.listHash, T0 + 1)?.text).toBe(
      serializeList([subjectEntry('s-1', T0)]).text
    );

    expect(ledger.take([subjectEntry('s-1', T0 + 1000)], T0 + 2)).toBe(true);
  });

  it('removes an unblocked blocked_account from both the list and its cached shard bucket', async () => {
    const blocked: FeedEntry = {
      kind: 'blocked_account',
      id: 'acct-1',
      revokedBefore: null,
      revokedAt: T0,
      expiresAt: T0 + 20 * MINUTE,
    };
    const ledger = backfilled([blocked], T0);
    expect(ledger.list(serializeList([blocked]).hash, T0)?.text).toBe(
      serializeList([blocked]).text
    );
    const unblocked: FeedEntry = {
      kind: 'unblocked_account',
      id: 'acct-1',
      revokedBefore: null,
      revokedAt: T0,
      expiresAt: T0 + 40 * MINUTE,
    };
    expect(ledger.take([unblocked], T0 + 1)).toBe(true);
    const empty = serializeList([]);
    expect(ledger.list(empty.hash, T0 + 1)?.text).toBe(empty.text);
    const head = await signed(ledger, T0 + 2000);
    expect(head.listHash).toBe(empty.hash);
    expect(head.shards).toEqual(serializeShards([], FEED_SHARD_COUNT).map(shard => shard.hash));
  });

  const crossShardPair = (): readonly [FeedEntry, FeedEntry] => {
    const kinds = [
      'grant',
      'session',
      'third_party_family',
      'sandbox_grant',
      'runtime_lease',
      'workflow_grant',
    ] as const;
    for (let i = 0; i < kinds.length; i += 1) {
      for (let j = i + 1; j < kinds.length; j += 1) {
        const leftKind = kinds[i];
        const rightKind = kinds[j];
        if (leftKind === undefined || rightKind === undefined) continue;
        const left: FeedEntry = {
          kind: leftKind,
          id: 'dup',
          revokedBefore: null,
          revokedAt: T0,
          expiresAt: T0 + 20 * MINUTE,
        };
        const right: FeedEntry = {
          kind: rightKind,
          id: 'dup',
          revokedBefore: null,
          revokedAt: T0,
          expiresAt: T0 + 20 * MINUTE,
        };
        if (shardIndexOf(left, FEED_SHARD_COUNT) !== shardIndexOf(right, FEED_SHARD_COUNT)) {
          return [left, right];
        }
      }
    }
    throw new Error('fixture found no cross-shard duplicate pair');
  };

  it('matches serializeList and serializeShards for cross-kind duplicate ids across shards', async () => {
    const entries = [...crossShardPair()];
    const ledger = backfilled(entries, T0);
    const head = await signed(ledger, T0);
    const whole = serializeList(entries);
    expect(ledger.list(head.listHash, T0)?.text).toBe(whole.text);
    expect(whole.text).toContain('"revoked_sids":["dup"]');
    expect(head.shards).toEqual(
      serializeShards(entries, FEED_SHARD_COUNT).map(shard => shard.hash)
    );
  });

  it('keeps the published generation and cached shards consistent across no-op duplicate changes', async () => {
    const [left, right] = crossShardPair();
    const expiringLeft = { ...left, expiresAt: T0 + 61_000 };
    const added = grant('g-new');
    const initial = serializeList([expiringLeft]);
    const publishedShards = serializeShards([expiringLeft], FEED_SHARD_COUNT).map(
      shard => shard.hash
    );
    const ledger = backfilled([expiringLeft], T0);

    // Adding the duplicate id in another shard changes that shard but not the whole list.
    expect(ledger.take([right], T0 + 1)).toBe(false);
    backfill(ledger, T0 + 1000);
    const beforeExpiry = await signed(ledger, T0 + 1000);
    expect(beforeExpiry.listHash).toBe(initial.hash);
    expect(beforeExpiry.shards).toEqual(publishedShards);
    expect(ledger.sizeReport(T0 + 1000)).toEqual({
      entries: 2,
      listBytes: initial.bytes,
      shardsChanged: 0,
    });

    // Expiring the first entry changes its shard again but leaves the whole list the same.
    expect(ledger.expire(T0 + 61_000)).toBe(false);
    expect(ledger.sizeReport(T0 + 61_000)).toEqual({
      entries: 1,
      listBytes: initial.bytes,
      shardsChanged: 0,
    });
    backfill(ledger, T0 + 62_000);
    const afterExpiry = await signed(ledger, T0 + 62_000);
    expect(afterExpiry.listHash).toBe(initial.hash);
    expect(afterExpiry.shards).toEqual(publishedShards);
    expect(ledger.list(initial.hash, T0 + 62_000)?.text).toBe(initial.text);

    // The live shard cache is still current: the next real change publishes shards of the
    // entries actually held, not the stale published generation.
    expect(ledger.take([added], T0 + 63_000)).toBe(true);
    backfill(ledger, T0 + 64_000);
    const head = await signed(ledger, T0 + 64_000);
    const expected = [right, added];
    expect(ledger.list(head.listHash, T0 + 64_000)?.text).toBe(serializeList(expected).text);
    expect(head.listHash).toBe(serializeList(expected).hash);
    expect(head.shards).toEqual(
      serializeShards(expected, FEED_SHARD_COUNT).map(shard => shard.hash)
    );
  });

  it('does not rotate retention on no-op shard changes under the old-list cap', async () => {
    const [left, right] = crossShardPair();
    const expiringLeft = { ...left, expiresAt: T0 + 20_000 };
    const baseEntries = Array.from({ length: 36_000 }, (_, index) =>
      grant(`base-${index}-${'x'.repeat(240)}`)
    );
    const base = [expiringLeft, ...baseEntries];
    const ledger = backfilled(base, T0);
    const baseShards = serializeShards(base, FEED_SHARD_COUNT);
    const baseBytes = baseShards.reduce((total, shard) => total + shard.bytes, 0);
    expect(baseBytes).toBeGreaterThan(FEED_MAX_OLD_LIST_BYTES / 2);
    expect(baseBytes).toBeLessThanOrEqual(FEED_MAX_OLD_LIST_BYTES);
    const extra = grant(`extra-${'y'.repeat(240)}`);
    const replacedShard = baseShards[shardIndexOf(extra, FEED_SHARD_COUNT)];
    if (replacedShard === undefined) throw new Error('fixture has no shard for the extra entry');

    // One real change retains the base generation under the cap.
    expect(ledger.take([extra], T0 + 1)).toBe(true);
    const listBytes = serializeList([...base, extra]).bytes;
    expect(ledger.sizeReport(T0 + 1)).toEqual({
      entries: base.length + 1,
      listBytes,
      shardsChanged: 1,
    });
    expect(ledger.list(replacedShard.hash, T0 + 1)?.text).toBe(replacedShard.text);

    // Neither no-op shard change may push a retained generation, evict the base list, or
    // count shard churn.
    expect(ledger.take([right], T0 + 2)).toBe(false);
    expect(ledger.expire(T0 + 20_000)).toBe(false);
    expect(ledger.list(replacedShard.hash, T0 + 20_000)?.text).toBe(replacedShard.text);
    expect(ledger.sizeReport(T0 + 60_001)).toEqual({
      entries: base.length + 1,
      listBytes,
      shardsChanged: 0,
    });

    // The next real change publishes shards reflecting every live entry.
    const after = grant(`after-${'z'.repeat(240)}`);
    expect(ledger.take([after], T0 + 62_000)).toBe(true);
    const current = [...baseEntries, extra, right, after];
    backfill(ledger, T0 + 63_000);
    const head = await signed(ledger, T0 + 63_000);
    expect(head.listHash).toBe(serializeList(current).hash);
    expect(head.shards).toEqual(
      serializeShards(current, FEED_SHARD_COUNT).map(shard => shard.hash)
    );
  });

  it('preserves UTF-16 ordering for integer-like and non-BMP subject ids', async () => {
    const ids = ['10', '2', '😀', '\uE000', 'a'];
    const entries = ids.map(id => subjectEntry(id, T0 + 1000));
    const ledger = backfilled(entries, T0);
    const head = await signed(ledger, T0);
    const whole = serializeList(entries);
    expect(ledger.list(head.listHash, T0)?.text).toBe(whole.text);
    expect(head.listHash).toBe(whole.hash);
    expect(head.shards).toEqual(
      serializeShards(entries, FEED_SHARD_COUNT).map(shard => shard.hash)
    );
    const sorted = [...ids].sort();
    const positions = sorted.map(id => whole.text.indexOf(`${JSON.stringify(id)}:`));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(whole.text.indexOf('"10":')).toBeLessThan(whole.text.indexOf('"2":'));
  });
});

describe('sizeReport', () => {
  it('reports nothing before the first good backfill', () => {
    const ledger = new FeedLedger();
    ledger.take([grant('g-1')], T0);
    expect(ledger.sizeReport(T0)).toBeNull();
  });

  it('reports the size once per interval with the shards replaced since the last report', () => {
    const first = [grant('g-1'), grant('g-2')];
    const ledger = backfilled(first);
    // The first backfill's load into the empty ledger is not churn.
    expect(ledger.sizeReport(T0)).toEqual({
      entries: 2,
      listBytes: serializeList(first).bytes,
      shardsChanged: 0,
    });

    // Three new entries in one rebuild, two of them in the same shard: the count is shards, not
    // rebuilds or entries.
    const added = [grant('g-3'), grant('g-8'), grant('g-4')];
    const all = [...first, ...added];
    const before = serializeShards(first);
    const changed = serializeShards(all).filter(
      (shard, index) => shard.hash !== before[index]?.hash
    ).length;
    expect(changed).toBe(2);
    backfill(ledger, T0 + 1_000, added);
    expect(ledger.sizeReport(T0 + FEED_SIZE_REPORT_INTERVAL_MS - 1)).toBeNull();
    expect(ledger.sizeReport(T0 + FEED_SIZE_REPORT_INTERVAL_MS)).toEqual({
      entries: 5,
      listBytes: serializeList(all).bytes,
      shardsChanged: changed,
    });
    expect(ledger.sizeReport(T0 + 2 * FEED_SIZE_REPORT_INTERVAL_MS)).toEqual({
      entries: 5,
      listBytes: serializeList(all).bytes,
      shardsChanged: 0,
    });
  });
});
