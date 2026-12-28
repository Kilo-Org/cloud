import { createHash } from 'node:crypto';
import {
  FEED_HEAD_TYPE,
  FEED_MAX_FETCHED_HEAD_AGE_MS,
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
  type FeedEntry,
  type SerializedList,
} from '../../src/revocation/entries';
import { serializeShards } from '../revocation-support';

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
  signer = { kid, signingKey: pair.privateKey, alg: 'EdDSA' };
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

  it('stops vouching and signing when the emitted whole-second iat reaches the verifier limit', async () => {
    expect(FEED_BACKFILL_MAX_AGE_MS).toBe(FEED_MAX_FETCHED_HEAD_AGE_MS);
    const midSecond = T0 + 999;
    const ledger = backfilled([], midSecond);
    expect(ledger.vouches(T0 + FEED_MAX_FETCHED_HEAD_AGE_MS - 1)).toBe(true);
    expect(ledger.vouches(T0 + FEED_MAX_FETCHED_HEAD_AGE_MS)).toBe(false);
    expect(await ledger.head(signer, T0 + FEED_MAX_FETCHED_HEAD_AGE_MS)).toEqual({
      status: 'refused',
    });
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

  it('keeps the whole list and every shard in step when an unblock removes a block', async () => {
    const blocked = idEntry('blocked_account', 'acct-rm');
    const unblocked: FeedEntry = {
      kind: 'unblocked_account',
      id: 'acct-rm',
      revokedBefore: null,
      revokedAt: T0 + 1000,
      expiresAt: T0 + 20 * MINUTE,
    };
    const kept = grant('g-kept');
    const ledger = backfilled([blocked, kept], T0);
    expect(ledger.take([unblocked], T0 + 1000)).toBe(true);
    const expected = [unblocked, kept];
    const head = await signed(ledger, T0 + 1000);
    expect(head.listHash).toBe(serializeList(expected).hash);
    expect(ledger.list(head.listHash, T0 + 1000)?.text).toBe(serializeList(expected).text);
    const expectedShards = serializeShards(expected, FEED_SHARD_COUNT);
    expect(head.shards).toEqual(expectedShards.map(shard => shard.hash));
    for (const shard of expectedShards) {
      expect(ledger.list(shard.hash, T0 + 1000)?.text).toBe(shard.text);
    }
  });

  it('matches serializeList and serializeShards after duplicate ids across kinds and expiries', async () => {
    const duplicate: FeedEntry[] = [grant('same-id'), idEntry('pat', 'same-id')];
    const expiring = grant('short-lived', T0 + 1000);
    const ledger = backfilled([...duplicate, expiring], T0);
    expect(ledger.expire(T0 + 1000)).toBe(true);
    const head = await signed(ledger, T0 + 1000);
    expect(ledger.list(head.listHash, T0 + 1000)?.text).toBe(serializeList(duplicate).text);
    const expectedShards = serializeShards(duplicate, FEED_SHARD_COUNT);
    expect(head.shards).toEqual(expectedShards.map(shard => shard.hash));
    for (const shard of expectedShards) {
      expect(ledger.list(shard.hash, T0 + 1000)?.text).toBe(shard.text);
    }
  });

  it('rebuilds the list without reparsing shard JSON', () => {
    const ledger = backfilled(entries, T0);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(ledger.take([grant('g-new')], T0 + 1)).toBe(true);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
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
