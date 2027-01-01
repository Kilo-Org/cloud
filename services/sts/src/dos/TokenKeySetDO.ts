import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { ACCESS_TOKEN_ALGORITHM, TOKEN_SIGNER_DEADLINE_MS } from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { CompactSign, compactVerify, importJWK, importPKCS8 } from 'jose';
import { z } from 'zod';
import { AlarmTracker } from '../audit/log';
import {
  JWKS_SNAPSHOT_CACHE_MS,
  TOKEN_JWKS_CACHE_MS,
  TOKEN_KEY_SET_REFRESH_AHEAD_MS,
  TOKEN_KEY_SET_RETRY_MS,
  TOKEN_SIGNER_SHARDS,
} from '../constants';
import {
  JwksSnapshotKeyVersionSchema,
  KidSchema,
  readConfig,
  type Env,
  type StsConfig,
} from '../env';
import {
  importJwksSnapshotPin,
  parseJwksSnapshotPins,
  signJwksSnapshot,
  snapshotAlgorithmOf,
} from '../jwks-snapshot';
import { callWithDeadline, deadlineFailureReason } from '../rpc';
import { PublicTokenJwkSchema, type TokenJwk } from '../tokens/key-ring';
import { doCapabilityRefused, mintDoCapability } from './capability-auth';
import { AlarmRuns } from './common';
import { getTokenKeySetId, getTokenSignerStub, tokenSignerObjectName } from './stubs';
import type { TokenJwks } from './TokenSignerDO';

/** KV storage key prefix of the stored documents: one per revoked-kid list (see `documentName`). */
export const DOCUMENT_PREFIX = 'token-key-set:';
export const SNAPSHOT_KEY_PREFIX = 'snapshot-signing-key:';
/**
 * KV storage key prefix of the persisted signed JWKS snapshot. Separate from
 * `DOCUMENT_PREFIX` so an older constructor never parses it as a key-set document.
 */
export const JWKS_SNAPSHOT_PREFIX = 'jwks-snapshot:';
const JWKS_SNAPSHOT_STORAGE_KEY = `${JWKS_SNAPSHOT_PREFIX}current`;

/** The signed public snapshot as persisted: a cold object reuses it while `cacheUntil` is fresh. */
const PersistedJwksSnapshotSchema = z.strictObject({
  jws: z.string().min(1),
  /** The issuer embedded in the signed snapshot. */
  issuer: z.string().min(1),
  /** The snapshot signing-key version the JWS was signed under. */
  keyVersion: z.string().min(1),
  /** Sorted, deduplicated effective excluded kids (caller list unioned with DO config). */
  excludedKids: z.string(),
  /** The `builtAt` of the key-set document the snapshot was signed from. */
  builtAt: z.number().int(),
  /** Reuse bound in ms: the earlier of the snapshot cache period and the document's expiry. */
  cacheUntil: z.number().int(),
});
type PersistedJwksSnapshot = z.infer<typeof PersistedJwksSnapshotSchema>;

/**
 * Documents kept, one per revoked-kid list, newest first: a rollout of a new list mixes two lists
 * for a while, and each keeps its own document instead of rebuilding on every alternating read.
 */
const KEPT_LISTS = 2;

const KeySetDocumentSchema = z.strictObject({
  keys: z.array(PublicTokenJwkSchema).max(TOKEN_SIGNER_SHARDS * 16),
  /** The revoked-kid list (comma-joined) the shards were read under. */
  revokedKids: z.string(),
  /** When the shard reads started, on this object's clock (ms): the document is that old. */
  builtAt: z.number().int(),
  /** A shard changed its ring after this document was built: it serves only if a rebuild fails. */
  stale: z.boolean(),
  /** A read was served since the build, so the alarm refreshes it ahead; stored so it survives. */
  read: z.boolean(),
  /** Store order across all lists (higher is more recent): which lists are kept, after a restart. */
  stored: z.number().int(),
  /**
   * While background rebuilds of this list fail or come back stale: the alarm retries them until
   * `until` (the expiry of the document that first needed one), and no alarm refresh of the list
   * runs before `next`. Stored, so an eviction keeps the background backoff; foreground reads
   * throttle rebuilds only in memory via `#foregroundRetryAt`. Null: none.
   */
  retry: z.strictObject({ until: z.number().int(), next: z.number().int() }).nullable(),
});
type KeySetDocument = z.infer<typeof KeySetDocumentSchema>;

const RevokedKidsSchema = z.array(KidSchema);
const ShardSchema = z
  .int()
  .min(0)
  .max(TOKEN_SIGNER_SHARDS - 1);

export type TokenKeySetRead =
  /**
   * Every shard's next, current and retired-in-grace public keys, read at `builtAt` (ms). A
   * `stale` set is the best this object has (a shard changed after it answered, or a rebuild
   * failed): it is still inside its period, but no isolate may keep it.
   */
  | { status: 'ok'; keys: TokenJwk[]; builtAt: number; stale: boolean }
  /** No document fresh enough, and a shard did not answer a rebuild. */
  | { status: 'unavailable' };

const TEXT_ENCODER = new TextEncoder();

/** The storage key of the document built under `revokedKids`: a list can be longer than a key. */
export async function documentName(revokedKids: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(revokedKids));
  return `${DOCUMENT_PREFIX}${bytesToBase64url(new Uint8Array(digest))}`;
}

/** When the alarm rebuilds a document reads still use, ahead of its expiry. */
function refreshAt(document: KeySetDocument): number {
  return document.builtAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS;
}

/**
 * The environment's service-token key set as ONE document per revoked-kid list (design 5.7), so a
 * cold STS isolate reads the set with one object call instead of one per token signer shard. It
 * holds public keys only: the shards' `getJwks` answers, copied field by field through a closed
 * schema.
 *
 * A document is built by reading every shard (each shard applies its due ring changes before it
 * answers), and serves while all of these hold:
 * - it was built under the revoked-kid list the caller passes (an emergency removal changes that
 *   list, so the first read under the new list builds its own document); the documents of the
 *   latest `KEPT_LISTS` lists are kept, so a rollout that mixes two lists rebuilds neither;
 * - it is younger than `TOKEN_JWKS_CACHE_MS`, counted from the shard reads (`builtAt`), which the
 *   isolate copy counts from too, so the two layers never add up past one period;
 * - no shard changed its ring since it answered the build: a shard calls `invalidate` after every
 *   change (publication, activation, removal, emergency removal), and its `getJwks` waits for that
 *   call before it answers; `invalidate` marks every document stale and rebuilds them in the alarm.
 *
 * A read that finds no serving document rebuilds it and waits; when the result is stale (that
 * rebuild failed and a stale document within its period is all there is, or a shard changed after
 * it answered), it answers marked `stale`, and the isolate uses it for that request only. While
 * reads arrive, the alarm rebuilds each document `TOKEN_KEY_SET_REFRESH_AHEAD_MS` before it
 * expires, so reads do not wait for the shards; an idle document is left to expire. Documents are
 * stored with their read mark, so a restarted object answers and refreshes from storage.
 * Concurrent reads of one list share one rebuild (an object's requests share its context).
 */
export class TokenKeySetDO extends DurableObject<Env> {
  readonly #alarm: AlarmTracker;
  readonly #config: StsConfig;
  /** The kept documents by revoked-kid list. */
  readonly #documents = new Map<string, KeySetDocument>();
  /**
   * Each kept list's storage key, so trimming and a read mark never resolve a digest: selection,
   * eviction and the write order stay synchronous, with no window for a store to land between.
   */
  readonly #storageKeys = new Map<string, string>();
  readonly #rebuilds = new Map<string, Promise<KeySetDocument | null>>();
  readonly #foregroundRetryAt = new Map<string, number>();
  #snapshotKey: { version: string; key: CryptoKey } | null = null;
  #snapshot: {
    issuer: string;
    version: string;
    excludedKids: string;
    jws: string;
    /** Reuse bound in ms; no copy is served past it. */
    expiresAt: number;
    /** The `builtAt` of the document the snapshot was signed from. */
    builtAt: number;
  } | null = null;
  /** In-flight snapshot builds by `version|revokedKids|invalidationGeneration`, like `#rebuilds`. */
  readonly #snapshotBuilds = new Map<
    string,
    Promise<{ jws: string | null; cacheUntil?: number }>
  >();
  /**
   * `invalidate` calls per shard. A build notes each shard's count when that shard answers; a
   * count that moved by the end means the shard changed after its answer, so the build is stale.
   */
  readonly #changes: number[] = Array.from({ length: TOKEN_SIGNER_SHARDS }, () => 0);
  /** The highest store order this instance gave or loaded. */
  #lastStored = 0;
  /** `invalidate` calls: a read that overlaps one answers stale, whatever its document says. */
  #invalidations = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#alarm = new AlarmTracker(ctx.storage);
    const config = readConfig(env);
    // Addressed by a name that is not this environment's key set: every call fails.
    if (!ctx.id.equals(getTokenKeySetId(env, config))) {
      throw new Error('token key set addressed by an unknown name');
    }
    this.#config = config;
    // Synchronous KV reads directly in the constructor (no `blockConcurrencyWhile` round trip):
    // the documents and last signed snapshot are the cold-start working set.
    const documents: KeySetDocument[] = [];
    for (const [name, value] of ctx.storage.kv.list({ prefix: DOCUMENT_PREFIX })) {
      const parsed = KeySetDocumentSchema.safeParse(value);
      if (parsed.success) {
        documents.push(parsed.data);
        this.#storageKeys.set(parsed.data.revokedKids, name);
      }
    }
    // Storage lists by key (a hash); the map's order is store order, which trimming relies on.
    for (const document of documents.sort((a, b) => a.stored - b.stored)) {
      this.#documents.set(document.revokedKids, document);
      this.#lastStored = Math.max(this.#lastStored, document.stored);
    }
    // The last signed snapshot survives a restart: it is signed public keys only, and
    // `signSnapshot` still bounds it by `cacheUntil` and the document it was signed from.
    const persisted = PersistedJwksSnapshotSchema.safeParse(
      ctx.storage.kv.get(JWKS_SNAPSHOT_STORAGE_KEY)
    );
    if (persisted.success) {
      this.#snapshot = {
        issuer: persisted.data.issuer,
        version: persisted.data.keyVersion,
        excludedKids: persisted.data.excludedKids,
        jws: persisted.data.jws,
        expiresAt: persisted.data.cacheUntil,
        builtAt: persisted.data.builtAt,
      };
    }
  }

  async read(revokedKidsInput: readonly string[], capability?: string): Promise<TokenKeySetRead> {
    if (
      await doCapabilityRefused(
        this.env,
        'TokenKeySetDO',
        'read',
        this.#config.environment,
        capability
      )
    ) {
      return { status: 'unavailable' };
    }
    return await this.#read(revokedKidsInput);
  }

  async #read(revokedKidsInput: readonly string[]): Promise<TokenKeySetRead> {
    const callerRevokedKids = RevokedKidsSchema.parse(revokedKidsInput);
    const revokedKids = callerRevokedKids.join(',');
    let document = this.#documents.get(revokedKids);
    const now = Date.now();
    if (!this.#serves(document, now, false)) {
      if ((this.#foregroundRetryAt.get(revokedKids) ?? 0) > now) {
        if (!this.#serves(document, now, true)) return { status: 'unavailable' };
      } else {
        // A failed rebuild falls back to a stale document still inside its period.
        const rebuilt = await this.#rebuildOnce(revokedKids);
        if (rebuilt === null) {
          this.#foregroundRetryAt.set(revokedKids, Date.now() + TOKEN_KEY_SET_RETRY_MS);
        } else {
          this.#foregroundRetryAt.delete(revokedKids);
        }
        document = rebuilt ?? document;
        if (!this.#serves(document, Date.now(), true)) return { status: 'unavailable' };
      }
    } else {
      this.#foregroundRetryAt.delete(revokedKids);
    }
    // Capture after any rebuild so cold shard notifications inside getJwks() do not taint a fresh
    // document, while any invalidation overlapping the read-mark store still forces stale: true.
    const invalidations = this.#invalidations;
    // Only a document this object still keeps gets its read mark and refresh: a rebuild this read
    // joined may have finished after a newer list pushed its own list out.
    if (!document.stale && this.#documents.get(revokedKids) === document) {
      if (!document.read) {
        // Stored, so an eviction before the refresh alarm does not lose it; the exact document is
        // passed, so the mark never writes back a list a newer revision or a trim replaced.
        document = await this.#store({ ...document, read: true }, document);
      }
      await this.#alarm.scheduleAt(this.#nextRefresh(document));
    }
    // An older isolate can ask for its old list during rollout; never return a key this object
    // already knows is revoked, even when reusing the persisted document for that caller list.
    const keys: TokenJwk[] = [];
    for (const key of document.keys) {
      if (
        !callerRevokedKids.includes(key.kid) &&
        !this.#config.revokedTokenKids.includes(key.kid)
      ) {
        keys.push({ ...key });
      }
    }
    return {
      status: 'ok',
      keys,
      builtAt: document.builtAt,
      // The live copy, and never `false` for a read that overlapped an invalidation, however the
      // store it waited on raced it.
      stale:
        this.#invalidations !== invalidations ||
        (this.#documents.get(revokedKids) ?? document).stale,
    };
  }

  async signSnapshot(
    versionInput: unknown,
    revokedKids: readonly string[],
    capability?: string
  ): Promise<{ jws: string | null; cacheUntil?: number }> {
    if (
      await doCapabilityRefused(
        this.env,
        'TokenKeySetDO',
        'signSnapshot',
        this.#config.environment,
        capability
      )
    ) {
      return { jws: null };
    }
    const parsedVersion = JwksSnapshotKeyVersionSchema.safeParse(versionInput);
    if (!parsedVersion.success) return { jws: null };
    const version = parsedVersion.data;
    const issuedAt = Date.now();
    const revokedKidsList = RevokedKidsSchema.parse(revokedKids);
    const revoked = revokedKidsList.join(',');
    // Bind reuse to both caller-supplied and DO-configured revocations plus issuer, so a
    // mixed-version rollout where an older edge isolate omits a newly revoked kid never
    // receives a pre-revocation persisted snapshot.
    const excludedKids = [...new Set([...revokedKidsList, ...this.#config.revokedTokenKids])]
      .sort()
      .join(',');
    const cached = this.#snapshot;
    if (
      cached?.issuer === this.#config.issuer &&
      cached.version === version &&
      cached.excludedKids === excludedKids &&
      cached.expiresAt > issuedAt
    ) {
      // A persisted snapshot (loaded on cold start) is reused only while the document it
      // was signed from is still the held one: a rebuild stores a newer `builtAt` (and
      // clears the snapshot), and an invalidation marks the document stale (and clears
      // it too), so either one falling away here means a fresh build must sign.
      const document = this.#documents.get(revoked);
      if (
        document !== undefined &&
        document.builtAt === cached.builtAt &&
        !document.stale &&
        document.builtAt + TOKEN_JWKS_CACHE_MS > issuedAt
      ) {
        return { jws: cached.jws, cacheUntil: cached.expiresAt };
      }
      this.#clearSnapshot();
    }
    // Coalesce concurrent builds for one `(signingVersion, revokedKids, invalidationGeneration)`:
    // a burst shares one key load, key-set read and signature instead of signing per request,
    // exactly like `#rebuildOnce` coalesces rebuilds. An invalidation bumps the generation, so a
    // caller after it never joins a build started before it (`invalidate` also clears `#snapshot`).
    const generation = this.#invalidations;
    const buildKey = `${version}\0${revoked}\0${generation}`;
    const pending = this.#snapshotBuilds.get(buildKey);
    if (pending !== undefined) return await pending;
    const promise = this.#signSnapshot(version, revokedKidsList, revoked, issuedAt);
    this.#snapshotBuilds.set(buildKey, promise);
    try {
      return await promise;
    } finally {
      if (this.#snapshotBuilds.get(buildKey) === promise) this.#snapshotBuilds.delete(buildKey);
    }
  }

  /** One snapshot build, shared by the concurrent callers `#snapshotBuilds` joined to it. */
  async #signSnapshot(
    version: string,
    revokedKids: readonly string[],
    revoked: string,
    issuedAt: number
  ): Promise<{ jws: string | null; cacheUntil?: number }> {
    const key = await this.#loadSnapshotKey(version);
    if (key === null) return { jws: null };
    // Through the public `read` (with a freshly minted self-capability), not `#read`:
    // internal callers and test spies observe the one key-set read a build performs.
    const keySet = await this.read(
      revokedKids,
      await mintDoCapability(this.env, 'TokenKeySetDO', 'read', this.#config.environment)
    );
    if (
      keySet.status !== 'ok' ||
      keySet.stale ||
      keySet.builtAt + TOKEN_JWKS_CACHE_MS <= Date.now()
    ) {
      return { jws: null };
    }
    // Capture after `read()` so cold-shard notifications inside `getJwks()` during a first build
    // do not prevent caching the freshly built snapshot (same fence `read()` uses above).
    const postReadInvalidations = this.#invalidations;
    const excluded = new Set([...revokedKids, ...this.#config.revokedTokenKids]);
    const jws = await signJwksSnapshot({
      issuer: this.#config.issuer,
      keyVersion: version,
      issuedAt,
      keys: keySet.keys.filter(jwk => !excluded.has(jwk.kid)),
      signingKey: key,
    });
    const document = this.#documents.get(revoked);
    if (
      jws !== null &&
      this.#invalidations === postReadInvalidations &&
      document?.builtAt === keySet.builtAt &&
      !document.stale
    ) {
      const cacheUntil = Math.min(
        issuedAt + JWKS_SNAPSHOT_CACHE_MS,
        keySet.builtAt + TOKEN_JWKS_CACHE_MS
      );
      const excludedKids = [...excluded].sort().join(',');
      this.#snapshot = {
        issuer: this.#config.issuer,
        version,
        excludedKids,
        jws,
        expiresAt: cacheUntil,
        builtAt: keySet.builtAt,
      };
      // Persist beside the memory copy so a cold object re-signs nothing: bound to issuer,
      // signing version, effective excluded kids, document `builtAt`, and `cacheUntil`.
      const persisted: PersistedJwksSnapshot = {
        jws,
        issuer: this.#config.issuer,
        keyVersion: version,
        excludedKids,
        builtAt: keySet.builtAt,
        cacheUntil,
      };
      this.ctx.storage.kv.put(JWKS_SNAPSHOT_STORAGE_KEY, persisted);
      return { jws, cacheUntil };
    }
    return { jws };
  }

  /** Forgets the signed snapshot in memory and storage: the next caller signs a fresh one. */
  #clearSnapshot(): void {
    this.#snapshot = null;
    this.ctx.storage.kv.delete(JWKS_SNAPSHOT_STORAGE_KEY);
  }

  /**
   * Imports a snapshot signing key from PEM PKCS#8 (Ed25519) or a JSON JWK (Ed25519 OKP or
   * ML-DSA-87 AKP).
   */
  async #importSnapshotPrivateKey(raw: string): Promise<CryptoKey | null> {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      const parsed = z
        .discriminatedUnion('kty', [
          z.object({
            kty: z.literal('AKP'),
            alg: z.literal('ML-DSA-87'),
            pub: z.string().min(1),
            priv: z.string().min(1),
          }),
          z.object({
            kty: z.literal('OKP'),
            crv: z.literal('Ed25519'),
            alg: z.literal('EdDSA').optional(),
            x: z.string().min(1),
            d: z.string().min(1),
          }),
        ])
        .safeParse(JSON.parse(trimmed));
      if (!parsed.success) return null;
      const alg = parsed.data.kty === 'AKP' ? 'ML-DSA-87' : ACCESS_TOKEN_ALGORITHM;
      const imported = await importJWK(parsed.data, alg, { extractable: false });
      return imported instanceof CryptoKey ? imported : null;
    }
    // PEM PKCS#8 for Ed25519 (ML-DSA-87 uses seed-only AKP JWK, 3,549 bytes < 5,120-byte limit).
    const imported = await importPKCS8(trimmed, ACCESS_TOKEN_ALGORITHM);
    return imported instanceof CryptoKey ? imported : null;
  }

  /**
   * The signing key of `version`: the copy this object persisted on first use, else the bootstrap
   * secret of the configured version, which is stored only after its signature verifies against a
   * matching-algorithm pin in `JWKS_SNAPSHOT_PUBLIC_KEY` or `JWKS_SNAPSHOT_PUBLIC_KEY_NEXT`. The
   * object never generates one: the snapshot verifier pins that public key, so a replacement key
   * would sign a snapshot no verifier accepts. A restarted object therefore signs from storage,
   * and the bootstrap secret only seeds a fresh object.
   */
  async #loadSnapshotKey(version: string): Promise<CryptoKey | null> {
    if (this.#snapshotKey?.version === version) return this.#snapshotKey.key;
    const name = `${SNAPSHOT_KEY_PREFIX}${version}`;
    const stored = this.ctx.storage.kv.get<string>(name);
    const material =
      stored ??
      (version === this.#config.jwksSnapshotKeyVersion
        ? this.env.JWKS_SNAPSHOT_SIGNING_KEY_PKCS8
        : undefined);
    if (!material) return null;
    let key: CryptoKey;
    try {
      const imported = await this.#importSnapshotPrivateKey(material);
      if (imported === null) return null;
      const alg = snapshotAlgorithmOf(imported);
      if (alg === null) return null;
      key = imported;
      if (stored === undefined) {
        const rawPins = this.#config.jwksSnapshotPublicKey;
        if (rawPins === undefined) return null;
        const pins = parseJwksSnapshotPins(rawPins, this.#config.jwksSnapshotPublicKeyNext);
        if (pins === null) return null;
        const matchingPins = pins.filter(pin => pin.alg === alg);
        if (matchingPins.length === 0) return null;
        const proof = await new CompactSign(new TextEncoder().encode(version))
          .setProtectedHeader({ alg })
          .sign(key);
        let verified = false;
        for (const pin of matchingPins) {
          try {
            const publicKey = await importJwksSnapshotPin(pin);
            await compactVerify(proof, publicKey, { algorithms: [alg] });
            verified = true;
            break;
          } catch {
            continue;
          }
        }
        if (!verified) return null;
      }
    } catch {
      return null;
    }
    if (stored === undefined) this.ctx.storage.kv.put(name, material);
    this.#snapshotKey = { version, key };
    return key;
  }

  /** Shard `shard` changed its ring: every document stops serving; the alarm rebuilds them now. */
  async invalidate(
    shardInput: number,
    capability?: string
  ): Promise<{ ok: true } | { ok: false; reason: 'capability_refused' }> {
    if (
      await doCapabilityRefused(
        this.env,
        'TokenKeySetDO',
        'invalidate',
        this.#config.environment,
        capability
      )
    ) {
      return { ok: false, reason: 'capability_refused' };
    }
    const shard = ShardSchema.parse(shardInput);
    this.#clearSnapshot();
    this.#changes[shard] += 1;
    this.#invalidations += 1;
    // Mark every held document stale BEFORE the first await, so no read served meanwhile answers
    // from the old key set; a change starts a new run of retries for every list.
    const marked: KeySetDocument[] = [];
    for (const previous of [...this.#documents.values()]) {
      // A revision number taken now wins over any store already in flight for the old copy.
      this.#lastStored += 1;
      const next = { ...previous, stale: true, retry: null, stored: this.#lastStored };
      this.#documents.set(previous.revokedKids, next);
      marked.push(next);
    }
    // Unconditional: an overlapping invalidation or a concurrent rebuild may have replaced the
    // map copy, and `#update` writes only a document the map still holds with this revision. It
    // also keeps every list's place in store order and never resurrects an evicted list.
    for (const next of marked) await this.#update(next);
    // A previous attempt may have marked the lists stale before it set the alarm.
    if (this.#documents.size > 0) await this.#alarm.scheduleAt(Date.now());
    return { ok: true };
  }

  readonly #alarmRuns = new AlarmRuns();
  /** Alarm calls, including those that joined an active run. */
  #wakeups = 0;

  alarm(): Promise<void> {
    this.#wakeups += 1;
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  /**
   * One pass over the documents, and another while an alarm joined during the last one: its
   * wake-up is spent, and it can be for a document that pass skipped (an `invalidate` replaced
   * it) or already left for a retry.
   */
  async #runAlarm(): Promise<void> {
    let handled: number;
    do {
      handled = this.#wakeups;
      this.#alarm.clear();
      for (const document of [...this.#documents.values()]) await this.#refresh(document);
    } while (this.#wakeups !== handled);
  }

  /** The alarm's work for one document: refresh ahead, rebuild a stale one, retry for a while. */
  async #refresh(document: KeySetDocument): Promise<void> {
    // An earlier step of this alarm replaced or deleted the list: leave it alone.
    if (this.#documents.get(document.revokedKids) !== document) return;
    const now = Date.now();
    // Nothing a read may still use: the next read rebuilds.
    if (now >= document.builtAt + TOKEN_JWKS_CACHE_MS) return;
    // The run of retries ended at `until`, even if a stale rebuild since gave the document a later
    // build time: no more background rebuilds until a change note clears `retry`; reads rebuild.
    if (document.retry !== null && now >= document.retry.until) return;
    if (!document.stale) {
      // An idle document is left to expire.
      if (!document.read) return;
      if (now < this.#nextRefresh(document)) {
        await this.#alarm.scheduleAt(this.#nextRefresh(document));
        return;
      }
    } else if (now < (document.retry?.next ?? now)) {
      await this.#alarm.scheduleAt(document.retry?.next ?? now);
      return;
    }
    const { revokedKids } = document;
    const rebuilt = await this.#rebuildOnce(revokedKids, true);
    if (rebuilt !== null && !rebuilt.stale) return;
    // The list's document now (a stale rebuild replaced it); gone if a newer list pushed it out.
    const current = this.#documents.get(revokedKids);
    if (current === undefined) return;
    const until = document.retry?.until ?? document.builtAt + TOKEN_JWKS_CACHE_MS;
    const retryAt = Date.now() + TOKEN_KEY_SET_RETRY_MS;
    // Given up (retryAt past until): no background refresh of this list before the document
    // expires; a later change note starts a new run of retries, and a read rebuilds once expired.
    const next = retryAt < until ? retryAt : until;
    await this.#update({ ...current, retry: { until, next } });
    if (retryAt < until) await this.#alarm.scheduleAt(retryAt);
  }

  /** The earliest time a refresh of `document` may run: ahead of its expiry, after any backoff. */
  #nextRefresh(document: KeySetDocument): number {
    return Math.max(refreshAt(document), document.retry?.next ?? 0);
  }

  /**
   * Whether `document` answers a read at `now`: inside its period, and not stale unless
   * `allowStale` (a failed rebuild's fallback). The caller looked it up by its list.
   */
  #serves(
    document: KeySetDocument | undefined,
    now: number,
    allowStale: boolean
  ): document is KeySetDocument {
    return (
      document !== undefined &&
      now < document.builtAt + TOKEN_JWKS_CACHE_MS &&
      (allowStale || !document.stale)
    );
  }

  /**
   * One rebuild per list at a time; concurrent reads of that list wait for the same one. With
   * `keptOnly` (the alarm's rebuilds), a list deleted meanwhile is not stored again.
   */
  async #rebuildOnce(revokedKids: string, keptOnly = false): Promise<KeySetDocument | null> {
    const pending = this.#rebuilds.get(revokedKids);
    if (pending !== undefined) return await pending;
    const promise = this.#build(revokedKids, keptOnly);
    this.#rebuilds.set(revokedKids, promise);
    try {
      return await promise;
    } finally {
      if (this.#rebuilds.get(revokedKids) === promise) this.#rebuilds.delete(revokedKids);
    }
  }

  /**
   * Reads every shard, in parallel and bounded like a mint, and stores the document only when all
   * of them answered. Returns null when one did not. A shard that changed after it answered makes
   * the document stale; it still answers the reads waiting on it, marked so, and the next read
   * (or the alarm that shard's `invalidate` set) rebuilds it.
   */
  async #build(revokedKids: string, keptOnly: boolean): Promise<KeySetDocument | null> {
    const builtAt = Date.now();
    const answers = await Promise.all(
      Array.from({ length: TOKEN_SIGNER_SHARDS }, async (_, shard) => {
        const outcome = await callWithDeadline(
          async (): Promise<TokenJwks> =>
            await getTokenSignerStub(this.env, this.#config, shard).getJwks(
              await mintDoCapability(
                this.env,
                'TokenSignerDO',
                'getJwks',
                tokenSignerObjectName(this.#config, shard)
              )
            ),
          TOKEN_SIGNER_DEADLINE_MS
        );
        // TokenSignerDO.getJwks() awaits any in-flight invalidate(shard) before returning its keys,
        // so sampling here captures changes already reflected in `outcome` while still catching
        // later invalidations that arrive while waiting on the other shards.
        return { outcome, changes: this.#changes[shard] };
      })
    );
    const keys: TokenJwk[] = [];
    let stale = false;
    for (const [shard, { outcome, changes }] of answers.entries()) {
      if (outcome.status !== 'answered') {
        console.warn('sts: token key set could not be built', {
          outcome: outcome.status,
          reason: deadlineFailureReason(outcome),
        });
        return null;
      }
      // Only the public fields are copied, each checked by the closed schema; a malformed key
      // fails the build like a shard that did not answer.
      for (const key of outcome.value.keys) {
        const parsed = PublicTokenJwkSchema.safeParse(
          key.kty === 'AKP'
            ? { kty: key.kty, pub: key.pub, kid: key.kid, alg: key.alg, use: key.use }
            : { kty: key.kty, crv: key.crv, x: key.x, kid: key.kid, alg: key.alg, use: key.use }
        );
        if (!parsed.success) {
          console.warn('sts: token key set could not be built', { outcome: 'malformed_key' });
          return null;
        }
        keys.push(parsed.data);
      }
      if (this.#changes[shard] !== changes) stale = true;
    }
    const document: KeySetDocument = {
      keys,
      revokedKids,
      builtAt,
      stale,
      read: false,
      stored: 0,
      retry: null,
    };
    // A concurrent build of this list may have stored a newer document meanwhile; keep that one.
    const held = this.#documents.get(revokedKids);
    // Kept lists only: a list the read of a newer one pushed out must not push that one out.
    if (keptOnly && held === undefined) return document;
    if (held !== undefined && held.builtAt > builtAt) return document;
    const kept = await this.#store(document);
    // A rebuild replaces the document under every signed snapshot: forget the persisted
    // and memory copies now, so no caller serves keys signed from the previous document.
    // A snapshot build already in flight re-checks `builtAt` before it caches, so it
    // cannot resurrect the copy this clear removes.
    this.#clearSnapshot();
    await this.#keepLatestLists();
    return kept;
  }

  /**
   * Stores `document` as the most recently stored list and returns the kept copy; the map keeps
   * documents in store order, and `stored` records it for a restart. With `expected` (a read's
   * mark), the write happens only while the map still holds that exact document: a list a trim
   * evicted, or a newer revision replaced, while the digest was awaited is never written back.
   */
  async #store(document: KeySetDocument, expected?: KeySetDocument): Promise<KeySetDocument> {
    const { revokedKids } = document;
    // An invalidation that lands while the digest is awaited (a cold build holds no map entry
    // for it to mark) must still keep this document out of a clean state.
    const invalidationsBefore = this.#invalidations;
    // The revision this store becomes, taken before the digest is awaited: a store that started
    // later holds a higher number and wins, whichever write reaches the map first.
    this.#lastStored += 1;
    const stored = this.#lastStored;
    const name = await documentName(revokedKids);
    const invalidated = !document.stale && this.#invalidations !== invalidationsBefore;
    const current = this.#documents.get(revokedKids);
    if (expected !== undefined && current !== expected) return current ?? document;
    // A newer revision (an invalidation mark, a later store) already landed: keep its copy.
    if (current !== undefined && current.stored > stored) return current;
    const kept = { ...document, stale: document.stale || invalidated, stored };
    this.#documents.delete(revokedKids);
    this.#documents.set(revokedKids, kept);
    this.#storageKeys.set(revokedKids, name);
    // No await between the revision check and this write: a newer revision enqueues its own
    // write after it, and the synchronous KV applies them in that order.
    this.ctx.storage.kv.put(name, kept);
    // A change note may have found no document to mark; the alarm rebuilds this one now.
    if (invalidated) await this.#alarm.scheduleAt(Date.now());
    return kept;
  }

  /** Rewrites a kept document in place: its store order (and so its place in the map) stays. */
  async #update(document: KeySetDocument): Promise<void> {
    const name = await documentName(document.revokedKids);
    // A build or invalidation stored a newer revision meanwhile: its copy wins.
    if (this.#documents.get(document.revokedKids)?.stored !== document.stored) return;
    this.#documents.set(document.revokedKids, document);
    this.ctx.storage.kv.put(name, document);
  }

  /**
   * Deletes the documents of all but the `KEPT_LISTS` most recently stored lists, oldest first,
   * until at most that many remain. Every kept list's storage key is cached, so the selection, the
   * count check, the map removal and the delete call run in one synchronous pass: no store or
   * change note can land between them and be written back under a key this trim just deleted.
   */
  async #keepLatestLists(): Promise<void> {
    while (this.#documents.size > KEPT_LISTS) {
      let oldest: KeySetDocument | undefined;
      for (const candidate of this.#documents.values()) {
        if (oldest === undefined || candidate.stored < oldest.stored) oldest = candidate;
      }
      if (oldest === undefined) break;
      const { revokedKids } = oldest;
      this.#documents.delete(revokedKids);
      const name = this.#storageKeys.get(revokedKids);
      this.#storageKeys.delete(revokedKids);
      // Synchronous: the delete lands before any later store can write the same key.
      if (name !== undefined) this.ctx.storage.kv.delete(name);
    }
  }
}
