import {
  signerOfOidcKid,
  UTS_SIGNER_KEYS_HOLD_MS,
  UtsOidcKidSchema,
  type SignerKeysAnswer,
} from '@kilocode/uts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { readConfig, type Env, type UtsConfig } from '../env';
import {
  evictKid,
  heldKindEntriesToStore,
  newSignerKeysCache,
  readSignerObjects,
  readStoredFeedKeys,
  readStoredSignerKeys,
  signerKeysAnswer,
  storedSignerEntries,
  withoutKids,
  withoutOidcKeys,
  withStoredOidcKeys,
  type HeldSignerKeys,
  type SignerKeysCache,
} from '../signer-keys';
import { dataCenter } from './data-center';
import { UTS_KEY_SET_DO_CLASS, keySetRpcIdentity, verifyDoRpcAuth } from './rpc-auth';
import { keySetShardOfObjectId } from './stubs';

/** KV storage key of the shard's held signer keys (public keys only). */
const HELD_KEYS_KEY = 'held-keys';
/**
 * KV storage key of the shard's held feed keys, in the same format. They live beside the signer
 * array rather than inside it, so the `held-keys` entry keeps the exact shape every earlier
 * release reads and a rollback of the mint Worker restores its held signer keys.
 */
const HELD_FEED_KEYS_KEY = 'held-feed-keys';
/**
 * KV storage key prefix of each signer's held `ES384` OIDC keys, beside its `held-keys` entry for
 * the same rollback reason. Every entry holds one signer's few keys, far under the value limit.
 */
const HELD_OIDC_KEYS_KEY = 'held-oidc-keys';
/** KV storage key of the evicted OIDC kids, each with the time its eviction ends. */
const EVICTED_OIDC_KIDS_KEY = 'evicted-oidc-kids';
const EvictedOidcKidsSchema = z.array(
  z.strictObject({ kid: UtsOidcKidSchema, until: z.number().int().positive() })
);

/**
 * A refused shard (wrong name or jurisdiction) answers every call with `misconfigured`: a deploy
 * error that no retry fixes.
 */
export type KeySetShardResult =
  | { status: 'ok'; answer: SignerKeysAnswer }
  | { status: 'misconfigured'; reason: string };

export type EvictOidcKidResult =
  | { status: 'evicted' }
  | { status: 'refused'; reason: 'unauthorized' | 'invalid_kid' }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason: string };

type Phase =
  | {
      status: 'serving';
      shard: number;
      cache: SignerKeysCache;
      /**
       * Each evicted OIDC kid with the time its eviction ends: 24 hours after it, the longest a
       * feed Worker isolate holds keys it read before. The answer names them, so an isolate drops
       * them too, and they never return from a signer read that was in flight at the eviction.
       */
      evicted: Map<string, number>;
      logged: boolean;
    }
  | { status: 'refused'; reason: string };

/** The storage entries of every signer's held keys, token and OIDC keys apart. */
function heldSignerRecords(
  signers: ReadonlyArray<HeldSignerKeys | null>
): Record<string, HeldSignerKeys | null> {
  const records: Record<string, HeldSignerKeys | null> = {};
  for (const [index, entry] of signers.entries()) {
    const { token, oidc } = storedSignerEntries(entry);
    records[`${HELD_KEYS_KEY}:${index}`] = token;
    records[`${HELD_OIDC_KEYS_KEY}:${index}`] = oidc;
  }
  return records;
}

/**
 * One of the 8 key-set shards (design 5.7), named `<environment>:keyset:<0-7>`, in the `eu`
 * jurisdiction with the western-Europe hint. Each `SignerKeys` isolate asks one shard, drawn
 * from the active cohort of 2 (`KEY_SET_ACTIVE_SHARD_COUNT`), so the 16 signer objects and the
 * 2 feed objects normally see at most 2 reads per 5 seconds, whatever the number of feed
 * isolates (design 3); a failed call first moves an isolate to the peer cohort shard, and only
 * a peer failure spills it to shards 2-7, which the hourly cron keeps warm in rotation. The
 * shard keeps the 5-second combined copy in memory and every object's held keys in memory and in
 * its storage, the signers under `held-keys` (their OIDC keys under `held-oidc-keys`) and the feed
 * objects under `held-feed-keys`: a restarted shard, which a deploy or an eviction causes, still
 * answers a failing object's last good keys until 24 hours after the read they came from, so a
 * cold feed isolate never builds a key set without them. Workers RPC exposes every public method
 * of the class, so the only public members are the RPC methods `signerKeys`, which returns public
 * keys, and `evictOidcKid`, which changes what the shard holds and so checks its caller.
 */
export class UtsKeySetDO extends DurableObject<Env> {
  readonly #config: UtsConfig;
  readonly #phase: Phase;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    const id = keySetShardOfObjectId(this.#config, ctx.id);
    if (id.status === 'refused') {
      console.error(JSON.stringify({ event: 'uts.key_set_shard.refused', reason: id.reason }));
      this.#phase = id;
      return;
    }
    const cache = newSignerKeysCache();
    const evicted = new Map<string, number>();
    this.#phase = {
      status: 'serving',
      shard: id.index,
      cache,
      evicted,
      logged: false,
    };
    // A load that throws (a storage failure) resets the object, and the next call loads again; the
    // catch only keeps that rejection from surfacing as unhandled.
    ctx
      .blockConcurrencyWhile(async () => {
        const slotKeys = Array.from(
          { length: cache.held.signers.length },
          (_, index) => `${HELD_KEYS_KEY}:${index}`
        );
        const oidcSlotKeys = slotKeys.map((_, index) => `${HELD_OIDC_KEYS_KEY}:${index}`);
        const [slotMap, oidcSlotMap, legacySigners, storedFeeds, storedEvicted] =
          await Promise.all([
            ctx.storage.get(slotKeys),
            ctx.storage.get(oidcSlotKeys),
            ctx.storage.get(HELD_KEYS_KEY),
            ctx.storage.get(HELD_FEED_KEYS_KEY),
            ctx.storage.get(EVICTED_OIDC_KIDS_KEY),
          ]);
        for (const { kid, until } of EvictedOidcKidsSchema.safeParse(storedEvicted).data ?? []) {
          evicted.set(kid, until);
        }
        const storedSigners =
          slotMap.size > 0 ? slotKeys.map(key => slotMap.get(key) ?? null) : legacySigners;
        // Each kind loads and baselines independently, at its persisted keys' earliest read
        // time, never now, so this instance does not rewrite identical unchanged records; a
        // read that refreshes a read time still stores. One kind's invalid or absent blob
        // never discards the other kind.
        if (storedSigners !== undefined) {
          const tokenKeys = readStoredSignerKeys(storedSigners);
          if (tokenKeys !== null) {
            const parsed = withStoredOidcKeys(
              tokenKeys,
              oidcSlotKeys.map(key => oidcSlotMap.get(key))
            );
            cache.held.signers = parsed;
            const persisted = parsed.flatMap(entry => (entry === null ? [] : [entry.readAt]));
            if (persisted.length > 0) {
              cache.stored.signers = {
                entries: parsed,
                at: Math.min(...persisted),
                baseline: true,
              };
            }
          } else {
            // Only public keys a later store replaces; the shard starts without them.
            console.error(JSON.stringify({ event: 'uts.key_set_shard.stored_keys_invalid' }));
          }
        }
        if (storedFeeds !== undefined) {
          const parsed = readStoredFeedKeys(storedFeeds);
          if (parsed !== null) {
            cache.held.feeds = parsed;
            const persisted = parsed.flatMap(entry => (entry === null ? [] : [entry.readAt]));
            if (persisted.length > 0) {
              cache.stored.feeds = {
                entries: parsed,
                at: Math.min(...persisted),
                baseline: true,
              };
            }
          } else {
            console.error(JSON.stringify({ event: 'uts.key_set_shard.stored_feed_keys_invalid' }));
          }
        }
      })
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({ event: 'uts.key_set_shard.load_failed', error: String(error) })
        );
      });
  }

  /**
   * Every signer's and both feed objects' keys: the shard's copy while under 5 seconds old, else
   * a new read. The signers' `ES384` OIDC keys go only to a caller that sets `oidcAlgs`: an isolate
   * of an earlier release asks without it during a deploy, and its schema refuses them.
   */
  async signerKeys(options?: { oidcAlgs?: boolean }): Promise<KeySetShardResult> {
    const phase = this.#phase;
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    if (!phase.logged) {
      phase.logged = true;
      this.ctx.waitUntil(this.#logStarted(phase.shard));
    }
    // Awaited above: `signerKeysAnswer` polls/awaits the fresh read, so `cache.held` is current
    // before the off-path store below runs.
    const answer = await signerKeysAnswer(phase.cache, async startedAt =>
      withoutKids(
        await readSignerObjects(this.env, this.#config, startedAt, this.ctx),
        phase.evicted
      )
    );
    // Off the response path; `#storeHeld` sets its dedup mark before its first await, so
    // concurrent calls still write the same held keys at most once.
    this.ctx.waitUntil(this.#storeHeld(phase.cache).catch(() => undefined));
    if (options?.oidcAlgs === true) {
      const now = Date.now();
      const evictedOidcKids = [...phase.evicted].flatMap(([kid, until]) =>
        until > now ? [kid] : []
      );
      return {
        status: 'ok',
        answer: evictedOidcKids.length === 0 ? answer : { ...answer, evictedOidcKids },
      };
    }
    return { status: 'ok', answer: { ...answer, signers: answer.signers.map(withoutOidcKeys) } };
  }

  /**
   * Drops one removed `ES384` OIDC `kid` from this shard's copy, held keys and storage, so a later
   * signer failure or shard restart cannot publish it again, and names it in every answer for 24
   * hours, so a feed Worker isolate drops it from its own keys too. Relying parties never read the
   * revocation feed, so the key set is their only recall. The emergency key removal
   * (src/keys/revoke-kid.ts) is the one caller. A repeat stores the same keys again, so a retry
   * after a lost answer is safe.
   */
  async evictOidcKid(kid: string, auth?: string): Promise<EvictOidcKidResult> {
    const phase = this.#phase;
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    const gate = await verifyDoRpcAuth(
      this.env,
      this.#config,
      this.ctx,
      {
        class: UTS_KEY_SET_DO_CLASS,
        method: 'evictOidcKid',
        object: keySetRpcIdentity(this.#config, phase.shard),
      },
      auth
    );
    if (gate.mode === 'refused') return { status: 'refused', reason: 'unauthorized' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    if (signerOfOidcKid(kid) === null) return { status: 'refused', reason: 'invalid_kid' };
    const { cache } = phase;
    const now = Date.now();
    for (const [earlier, until] of phase.evicted) {
      if (until <= now) phase.evicted.delete(earlier);
    }
    phase.evicted.set(kid, now + UTS_SIGNER_KEYS_HOLD_MS);
    evictKid(cache, kid);
    await this.ctx.storage.put({
      [EVICTED_OIDC_KIDS_KEY]: [...phase.evicted].map(([evictedKid, until]) => ({
        kid: evictedKid,
        until,
      })),
      // A shard that holds nothing also loaded nothing usable from storage.
      ...(cache.held.signers.some(entry => entry !== null)
        ? heldSignerRecords(cache.held.signers)
        : {}),
    });
    return { status: 'evicted' };
  }

  /**
   * Stores each kind's held keys independently under its own entry — signers under `held-keys`,
   * feeds under `held-feed-keys` — when `heldKindEntriesToStore` says that kind changed: kids
   * changed, a missing or baseline mark, or an aged mark with advanced read times. An all-null
   * array and an entry-identical copy aged alone are never stored. The stored mark is set before
   * the write, so concurrent calls do not write the same keys again; a failed write puts the
   * earlier mark back unless a newer write replaced it, and the answer still goes out.
   */
  async #storeHeld(cache: SignerKeysCache): Promise<void> {
    const now = Date.now();
    const signersToWrite = heldKindEntriesToStore(cache.stored.signers, cache.held.signers, now);
    const feedsToWrite = heldKindEntriesToStore(cache.stored.feeds, cache.held.feeds, now);
    if (!signersToWrite && !feedsToWrite) return;
    const previousSigners = cache.stored.signers;
    const previousFeeds = cache.stored.feeds;
    const signersMark = signersToWrite ? { entries: cache.held.signers, at: now } : null;
    const feedsMark = feedsToWrite ? { entries: cache.held.feeds, at: now } : null;
    if (signersMark !== null) cache.stored.signers = signersMark;
    if (feedsMark !== null) cache.stored.feeds = feedsMark;
    try {
      // Each kind writes only when its own keys or read times changed since its stored mark:
      // a signer rotation must not rewrite the feed entry or advance its mark, and a feed
      // refresh must not rewrite the signer entry. Key names, value shapes and the
      // signer-first write order are exact.
      const writes: Promise<void>[] = [];
      if (signersToWrite) {
        writes.push(this.ctx.storage.put(heldSignerRecords(cache.held.signers)));
      }
      if (feedsToWrite) writes.push(this.ctx.storage.put(HELD_FEED_KEYS_KEY, cache.held.feeds));
      await Promise.all(writes);
    } catch (error) {
      if (signersMark !== null && cache.stored.signers === signersMark) {
        cache.stored.signers = previousSigners;
      }
      if (feedsMark !== null && cache.stored.feeds === feedsMark) {
        cache.stored.feeds = previousFeeds;
      }
      console.error(
        JSON.stringify({ event: 'uts.key_set_shard.store_failed', error: String(error) })
      );
    }
  }

  /** Records where this shard runs, once per start (design 5.7 proof run). */
  async #logStarted(shard: number): Promise<void> {
    console.log(
      JSON.stringify({
        event: 'uts.key_set_shard.started',
        shard,
        jurisdiction: this.#config.jurisdiction,
        colo: this.#config.jurisdiction === 'none' ? null : await dataCenter(),
      })
    );
  }
}
