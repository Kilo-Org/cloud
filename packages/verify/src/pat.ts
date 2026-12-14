import { AudienceSchema, ScopeSchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  WaiterGate,
  abandoned,
  liveness,
  retryAfterSeconds,
  sleep,
  startOwned,
  type CallScope,
  type Liveness,
  type WaitUntil,
} from './flight';
import { withTimeoutSignal } from './timeout';

/** One encoder and one decoder for the isolate: both are stateless after construction. */
const PAT_TEXT_ENCODER = new TextEncoder();

/** In-instance and shared positive lifetime of a PAT lookup answer. */
export const PAT_POSITIVE_TTL_MS = 60_000;
/** In-instance and shared lifetime of a "no such PAT" or "no such bot key" answer. */
export const PAT_NEGATIVE_TTL_MS = 30_000;
/**
 * An expired positive entry serves stale this long past its expiry. One background lookup at a
 * time refreshes it; while none can run (the retry wait after a failed lookup, or the address is
 * over its limit), the entry still serves.
 */
export const PAT_MAX_STALE_MS = 10 * 60_000;
/**
 * At most this many uncached lookups per second per client address per instance, for PATs and
 * for bot keys each. An IPv6 address counts by its /64 prefix, which one client commonly holds
 * whole; an IPv4 address counts alone.
 */
export const PAT_LOOKUPS_PER_SECOND_PER_ADDRESS = 20;
/** A PAT or bot key lookup that has not answered by then counts as a failure. */
export const PAT_LOOKUP_TIMEOUT_MS = 5_000;
/**
 * At most this many lookups are pending at UTS per resolver and instance, whatever their
 * addresses. A request that would start one more gets 503 without a lookup.
 */
export const MAX_PENDING_LOOKUPS = 1_000;
/** A shared-cache read, its key provider included, that has not answered by then is a miss. */
export const PAT_SHARED_CACHE_TIMEOUT_MS = 1_000;
/** After a failed lookup, a new lookup for that hash waits this long, or longer when UTS says so. */
export const PAT_RETRY_MS = 2_000;
/** The longest retry time a UTS answer can set for one hash. */
const PAT_MAX_RETRY_MS = 60_000;
/**
 * Size bound of each instance cache and of the failure bookkeeping, oldest first. Found and
 * "no such credential" entries are held apart, each under this bound, so a flood of unknown
 * hashes never pushes out a positive entry.
 */
export const MAX_INSTANCE_ENTRIES = 10_000;
/** Hard size bound of the per-address window bookkeeping; the oldest window goes first. */
export const MAX_TRACKED_ADDRESSES = 10_000;

/**
 * What UTS holds for an active PAT (`expiresAt` in seconds). `scopes` and `ssoOrg` are optional
 * so readers accept both legacy single-scope answers and expanded multi-scope / SSO-proven answers.
 */
export const PatRecordSchema = z
  .strictObject({
    patId: z.string().min(1),
    subject: z.string().min(1),
    audience: AudienceSchema,
    scope: ScopeSchema,
    scopes: z.array(ScopeSchema).min(1).optional(),
    org: z.string().min(1).nullable(),
    ssoOrg: z.string().min(1).nullable().optional(),
    expiresAt: z.number().int().nonnegative(),
  })
  .refine(
    record =>
      record.scope.startsWith(`${record.audience}:`) &&
      (record.scopes === undefined || record.scopes.includes(record.scope)),
    { message: 'PAT scope must match audience and be included in scopes when scopes is present' }
  );
export type PatRecord = z.infer<typeof PatRecordSchema>;

/** Effective scopes carried by a PAT record, returning a fresh copy so callers cannot mutate cached entries. */
export function patRecordScopes(record: Pick<PatRecord, 'scope' | 'scopes'>): readonly string[] {
  return record.scopes === undefined ? [record.scope] : [...record.scopes];
}

/** A UTS lookup answer for a long-lived credential (a PAT or an org bot key) by its full hash. */
export type CredentialLookupResult<R> =
  | { status: 'found'; record: R }
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type PatLookupResult = CredentialLookupResult<PatRecord>;

/**
 * The UTS PAT lookup by full SHA-256 hash, lowercase hex (phase 3 implements the call).
 * `not_found` covers unknown, revoked and expired PATs alike. A rejection, a `rate_limited` or
 * `unavailable` answer, or no answer within `PAT_LOOKUP_TIMEOUT_MS` is a lookup failure: the
 * request gets 503, and the hash is not looked up again before the later of `PAT_RETRY_MS` and the
 * answer's retry time.
 */
export type PatLookup = (hash: string, signal: AbortSignal) => Promise<PatLookupResult>;

/**
 * A shared cache in the same data center or region: the Workers Cache API or the Vercel Runtime
 * Cache. Values are opaque strings the library writes and authenticates itself; `get` returns
 * null on a miss. Errors count as a miss (get) or are ignored (put).
 */
export type SharedPatCache = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
};

/** A key from the workload's own secrets bundle; `version` names it in each entry. */
export type PatCacheKey = { version: string; secret: string };

/** The current key signs; the current and the previous key verify, so rotation keeps the cache. */
export type PatCacheKeys = { current: PatCacheKey; previous?: PatCacheKey };

export type PatConfig = {
  lookup: PatLookup;
  /** The workload name; part of every shared-cache key and of the authenticated text. */
  workload: string;
  /**
   * The issuer whose PATs this resolver accepts (`iss`); part of the shared-cache address and
   * its HMAC-authenticated domain, so two deployments sharing a backend and key cannot reuse
   * each other's entries. Defaults keep direct callers on a stable domain.
   */
  issuer?: string;
  /** The deployment environment; part of the shared-cache address and authenticated domain. */
  environment?: string;
  sharedCache?: SharedPatCache;
  /**
   * Reads the shared-cache HMAC keys from the workload's bundle on each shared-cache read and
   * write (such as two `Secrets.get` calls), so a rotation reaches a running instance. A rejection
   * counts as a cache miss or a skipped write. Without it, and without `sharedCache`, the verifier
   * keeps only its per-instance entry, so a workload that holds no cache key signs nothing.
   */
  cacheKeys?: (ctx: { waitUntil: WaitUntil }) => Promise<PatCacheKeys>;
};

export type CredentialResolution<R> =
  | { status: 'found'; record: R }
  | { status: 'not_found' }
  /** This client address is over its uncached-lookup limit; UTS was not called. */
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable'; retryAfterSeconds: number };

/** A cached lookup answer, held in the instance or in the shared cache until `expiresAt`. */
export type CachedAnswer<R> =
  | { kind: 'found'; record: R; expiresAt: number }
  | { kind: 'not_found'; expiresAt: number };

type Entry<R> = CachedAnswer<R> & { attemptStartedAt: number };

/** A pending lookup; `answer` is set once it answers found or not found. */
type Attempt<R> = Liveness & { id: number; answer?: CredentialResolution<R> };
type Failure = { attemptId: number; retryAt: number };

const SharedEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    record: PatRecordSchema,
    expiresAt: z.number().int(),
  }),
  z.strictObject({ kind: z.literal('not_found'), expiresAt: z.number().int() }),
]);

const EnvelopeSchema = z.strictObject({
  v: z.literal(1),
  /** Version of the key that signed `e`. */
  k: z.string().min(1),
  /** The entry as JSON text, so the MAC covers exact bytes. */
  e: z.string(),
  /** HMAC-SHA-256 over `<cache key>\n<e>`, base64. */
  m: z.string(),
});

/** One request's side of a lookup: its client address, its `waitUntil`, its calls, and an optional per-request lookup override. */
export type PatRequest<R = PatRecord> = {
  clientAddress: string;
  waitUntil: WaitUntil;
  scope: CallScope;
  lookup?: (hash: string, signal: AbortSignal) => Promise<CredentialLookupResult<R>>;
};

export type CredentialResolver<R> = {
  /**
   * Starts the shared-cache read for `hash` when no held entry can answer the request, so the
   * caller can run it alongside the feed read; null when there is nothing to read. Never rejects.
   */
  prefetch(hash: string, request: PatRequest<R>): Promise<CachedAnswer<R> | null> | null;
  /** `shared`: the read `prefetch` started for this hash, used instead of a new one. */
  resolve(
    hash: string,
    request: PatRequest<R>,
    shared: Promise<CachedAnswer<R> | null> | null
  ): Promise<CredentialResolution<R>>;
  /** Drops the instance entry, for a PAT the feed revoked. */
  forget(hash: string): void;
  /** Pending lookups, failure records and tracked addresses; for tests of the size bounds. */
  sizes(): { pending: number; failures: number; addresses: number };
};

export type PatResolver = CredentialResolver<PatRecord>;

/** The authenticated shared cache of one resolver. */
type CredentialSharedCache<R> = {
  /** The shared entry for `hash`, or null on a miss. Never rejects. */
  read(hash: string, now: number, waitUntil: WaitUntil): Promise<CachedAnswer<R> | null>;
  /** Writes `entry` for `ttlMs`; a failed write is ignored. */
  write(hash: string, entry: CachedAnswer<R>, ttlMs: number, waitUntil: WaitUntil): Promise<void>;
};

export type CredentialResolverOptions<R> = {
  lookup: (hash: string, signal: AbortSignal) => Promise<CredentialLookupResult<R>>;
  /** Validates the record of a found answer; a throw counts as a failed lookup. */
  parse: (record: unknown) => R;
  /**
   * Whether a found record is kept and served from the cache. Without it every request asks UTS,
   * so a removal there counts at once; requests that overlap one lookup still share its answer.
   */
  cacheFound: boolean;
  shared: CredentialSharedCache<R> | null;
};

export function createPatResolver(config: PatConfig): PatResolver {
  return createCredentialResolver({
    lookup: config.lookup,
    parse: record => PatRecordSchema.parse(record),
    cacheFound: true,
    shared: patSharedCache(config),
  });
}

function patSharedCache(config: PatConfig): CredentialSharedCache<PatRecord> | null {
  const rawCache = config.sharedCache;
  const rawKeys = config.cacheKeys;
  if (rawCache === undefined || rawKeys === undefined) return null;
  const sharedCache = rawCache;
  const readKeys = rawKeys;
  /** Imported HMAC keys by version; a version whose secret changed is imported again. */
  const hmacKeys = new Map<string, { secret: string; key: CryptoKey }>();
  function sharedKey(hash: string): string {
    const segment = (value: string | undefined): string =>
      value === undefined || value === '' ? 'default' : encodeURIComponent(value);
    return `pat:${segment(config.issuer)}:${segment(config.environment)}:${config.workload}:${hash}`;
  }

  async function hmacKey(key: PatCacheKey): Promise<CryptoKey> {
    const held = hmacKeys.get(key.version);
    if (held !== undefined && held.secret === key.secret) return held.key;
    const imported = await crypto.subtle.importKey(
      'raw',
      PAT_TEXT_ENCODER.encode(key.secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
    hmacKeys.set(key.version, { secret: key.secret, key: imported });
    return imported;
  }

  /**
   * The bundle's keys, read fresh on each shared-cache access so a rotation or a retired key
   * takes effect at once; imported keys of versions it no longer lists are dropped on every read.
   * The resolved `CryptoKey`s stay cached in `hmacKeys`, keyed by secret material, so a steady
   * key is never re-imported.
   */
  async function currentKeys(waitUntil: WaitUntil): Promise<PatCacheKeys> {
    const keys = await readKeys({ waitUntil });
    for (const version of hmacKeys.keys()) {
      if (version !== keys.current.version && version !== keys.previous?.version) {
        hmacKeys.delete(version);
      }
    }
    return keys;
  }

  async function readEntry(
    hash: string,
    now: number,
    waitUntil: WaitUntil
  ): Promise<CachedAnswer<PatRecord> | null> {
    try {
      const key = sharedKey(hash);
      const text = await sharedCache.get(key);
      if (text === null) return null;
      const envelope = EnvelopeSchema.parse(JSON.parse(text));
      const macText = atob(envelope.m);
      const mac = new Uint8Array(macText.length);
      for (let i = 0; i < macText.length; i++) mac[i] = macText.charCodeAt(i);
      const signed = PAT_TEXT_ENCODER.encode(`${key}\n${envelope.e}`);
      const { current, previous } = await currentKeys(waitUntil);
      const signing =
        current.version === envelope.k
          ? current
          : previous !== undefined && previous.version === envelope.k
            ? previous
            : null;
      if (signing === null) return null;
      const valid = await crypto.subtle.verify('HMAC', await hmacKey(signing), mac, signed);
      if (!valid) return null;
      const entry = SharedEntrySchema.parse(JSON.parse(envelope.e));
      const maxTtl = entry.kind === 'found' ? PAT_POSITIVE_TTL_MS : PAT_NEGATIVE_TTL_MS;
      if (entry.expiresAt <= now || entry.expiresAt > now + maxTtl) return null;
      return entry;
    } catch {
      return null;
    }
  }

  return {
    /**
     * A read that has not answered within `PAT_SHARED_CACHE_TIMEOUT_MS` (a slow cache or key
     * provider) counts as a miss.
     */
    async read(hash, now, waitUntil) {
      const timedOut = Promise.withResolvers<null>();
      const timer = setTimeout(() => timedOut.resolve(null), PAT_SHARED_CACHE_TIMEOUT_MS);
      try {
        return await Promise.race([readEntry(hash, now, waitUntil), timedOut.promise]);
      } finally {
        clearTimeout(timer);
      }
    },
    async write(hash, entry, ttlMs, waitUntil) {
      try {
        const key = sharedKey(hash);
        const e = JSON.stringify(entry);
        const signing = (await currentKeys(waitUntil)).current;
        const mac = new Uint8Array(
          await crypto.subtle.sign(
            'HMAC',
            await hmacKey(signing),
            PAT_TEXT_ENCODER.encode(`${key}\n${e}`)
          )
        );
        const envelope = { v: 1, k: signing.version, e, m: btoa(String.fromCharCode(...mac)) };
        await sharedCache.put(key, JSON.stringify(envelope), Math.ceil(ttlMs / 1000));
      } catch {
        // A shared-cache write is an optimisation; the instance entry already holds the answer.
      }
    },
  };
}

/**
 * The admission bucket of a client address: an IPv4 address alone (also when written as an
 * IPv4-mapped IPv6 address), an IPv6 address by its /64 prefix.
 */
function addressBucket(address: string): string {
  const ip = address.toLowerCase().replace(/%.*$/, '');
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)?.[1];
  if (mapped !== undefined) return mapped;
  const halves = ip.split('::', 2).map(half => (half === '' ? [] : half.split(':')));
  const left = halves.at(0) ?? [];
  const right = halves.at(1) ?? [];
  const gap = halves.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0;
  const groups = [...left, ...Array.from({ length: gap }, () => '0'), ...right];
  return `${groups
    .slice(0, 4)
    .map(group => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/**
 * The instance side of a long-lived credential lookup: an instance cache, one pending lookup per
 * hash, a retry wait after a failed lookup, a per-address limit on uncached lookups and a bound on
 * pending lookups, with an optional authenticated shared cache.
 */
export function createCredentialResolver<R>(
  options: CredentialResolverOptions<R>
): CredentialResolver<R> {
  const positives = new Map<string, Entry<R>>();
  const negatives = new Map<string, Entry<R>>();
  const running = new Map<string, Attempt<R>>();
  const failures = new Map<string, Failure>();
  const windows = new Map<string, { startedAt: number; count: number }>();
  const waiters = new WaiterGate();
  let nextAttemptId = 1;

  function held(hash: string): Entry<R> | undefined {
    return positives.get(hash) ?? negatives.get(hash);
  }

  function store(hash: string, entry: Entry<R>): void {
    const current = held(hash);
    if (current !== undefined && current.attemptStartedAt > entry.attemptStartedAt) return;
    positives.delete(hash);
    negatives.delete(hash);
    const entries = entry.kind === 'found' ? positives : negatives;
    entries.set(hash, entry);
    while (entries.size > MAX_INSTANCE_ENTRIES) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
  }

  /**
   * Counts one uncached lookup for `address`'s bucket; false once it is over the per-second
   * limit. Windows are kept in start order, so expired ones are dropped from the front, and past
   * the bound the oldest live window goes too (that bucket then starts a new window).
   */
  function admit(address: string, now: number): boolean {
    const bucket = addressBucket(address);
    const window = windows.get(bucket);
    if (window !== undefined && now - window.startedAt < 1000) {
      if (window.count >= PAT_LOOKUPS_PER_SECOND_PER_ADDRESS) return false;
      window.count++;
      return true;
    }
    windows.delete(bucket);
    for (const [tracked, w] of windows) {
      if (now - w.startedAt < 1000 && windows.size < MAX_TRACKED_ADDRESSES) break;
      windows.delete(tracked);
    }
    windows.set(bucket, { startedAt: now, count: 1 });
    return true;
  }

  /**
   * Records a failed lookup. Records are kept in the order they were written, so past the bound
   * the oldest one goes: that hash may then be looked up before its retry time, within its
   * address's limit and the pending bound.
   */
  function fail(hash: string, done: Attempt<R>, at: number, hintSeconds: number): void {
    if (running.get(hash)?.id !== done.id) return;
    running.delete(hash);
    const hintMs = Number.isFinite(hintSeconds)
      ? Math.min(hintSeconds * 1000, PAT_MAX_RETRY_MS)
      : 0;
    failures.delete(hash);
    failures.set(hash, { attemptId: done.id, retryAt: at + Math.max(PAT_RETRY_MS, hintMs) });
    if (failures.size > MAX_INSTANCE_ENTRIES) {
      const oldest = failures.keys().next();
      if (oldest.done !== true) failures.delete(oldest.value);
    }
  }

  /**
   * Fails the pending lookups past their timeout, then says whether one more lookup fits under
   * `MAX_PENDING_LOOKUPS`. A request cancelled during its lookup never settles it; pending lookups
   * are kept in start order, so this walks only the timed-out front of the map.
   */
  function roomToStart(at: number): boolean {
    for (const [hash, pending] of running) {
      if (at < pending.startedAt + PAT_LOOKUP_TIMEOUT_MS) break;
      fail(hash, pending, pending.startedAt + PAT_LOOKUP_TIMEOUT_MS, 0);
    }
    return running.size < MAX_PENDING_LOOKUPS;
  }

  function start(hash: string, request: PatRequest<R>, at: number): Attempt<R> {
    const started: Attempt<R> = { ...liveness(request.scope, at), id: nextAttemptId++ };
    running.delete(hash);
    running.set(hash, started);
    startOwned(request.scope, started, PAT_LOOKUP_TIMEOUT_MS, async answered => {
      let result: CredentialLookupResult<R>;
      try {
        result = await withTimeoutSignal(PAT_LOOKUP_TIMEOUT_MS, signal =>
          (request.lookup ?? options.lookup)(hash, signal)
        );
        if (result.status === 'found') {
          result = { status: 'found', record: options.parse(result.record) };
        }
      } catch {
        result = { status: 'unavailable', retryAfterSeconds: 0 };
      }
      const now = Date.now();
      // An answer that arrives past its own deadline, or from an attempt a newer one superseded, is
      // too late to be a lookup result: it changes neither the cache nor the retry record. The next
      // request's sweep records the timeout, anchored at the deadline rather than at this answer.
      if (
        now - started.startedAt >= PAT_LOOKUP_TIMEOUT_MS ||
        running.get(hash)?.id !== started.id
      ) {
        answered();
        return;
      }
      if (result.status !== 'found' && result.status !== 'not_found') {
        const retryHint =
          result.status === 'rate_limited' || result.status === 'unavailable'
            ? result.retryAfterSeconds
            : 0;
        fail(hash, started, now, retryHint);
        answered();
        return;
      }
      if (running.get(hash)?.id === started.id) running.delete(hash);
      failures.delete(hash);
      started.answer = result;
      if (result.status === 'found') {
        if (!options.cacheFound) {
          answered();
          return;
        }
        const expiresAt = now + PAT_POSITIVE_TTL_MS;
        store(hash, {
          kind: 'found',
          record: result.record,
          expiresAt,
          attemptStartedAt: started.startedAt,
        });
        answered();
        await options.shared?.write(
          hash,
          { kind: 'found', record: result.record, expiresAt },
          PAT_POSITIVE_TTL_MS,
          request.waitUntil
        );
      } else {
        const expiresAt = now + PAT_NEGATIVE_TTL_MS;
        store(hash, { kind: 'not_found', expiresAt, attemptStartedAt: started.startedAt });
        answered();
        await options.shared?.write(
          hash,
          { kind: 'not_found', expiresAt },
          PAT_NEGATIVE_TTL_MS,
          request.waitUntil
        );
      }
    });
    return started;
  }

  function answer(entry: Entry<R>): CredentialResolution<R> {
    return entry.kind === 'found'
      ? { status: 'found', record: entry.record }
      : { status: 'not_found' };
  }

  async function resolve(
    hash: string,
    request: PatRequest<R>,
    prefetched: Promise<CachedAnswer<R> | null> | null
  ): Promise<CredentialResolution<R>> {
    try {
      return await resolveLoop(hash, request, prefetched);
    } finally {
      waiters.release(request.scope);
    }
  }

  async function resolveLoop(
    hash: string,
    request: PatRequest<R>,
    prefetched: Promise<CachedAnswer<R> | null> | null
  ): Promise<CredentialResolution<R>> {
    let sharedRead = prefetched;
    let sharedChecked = false;
    let awaited: Attempt<R> | null = null;
    for (;;) {
      const now = Date.now();
      const entry = held(hash);
      if (entry !== undefined && now < entry.expiresAt) return answer(entry);
      // The lookup this request waited on answered, also when its record is not kept.
      if (awaited?.answer !== undefined) return awaited.answer;

      const attempt = running.get(hash);
      if (attempt !== undefined && now >= attempt.startedAt + PAT_LOOKUP_TIMEOUT_MS) {
        fail(hash, attempt, attempt.startedAt + PAT_LOOKUP_TIMEOUT_MS, 0);
        continue;
      }
      if (attempt !== undefined && abandoned(attempt, request.scope, now)) {
        // Its request was cancelled, so it will never answer; this request may start its own,
        // within its address's limit.
        running.delete(hash);
        awaited = null;
        continue;
      }
      const failure = failures.get(hash);
      const backingOff = failure !== undefined && now < failure.retryAt;

      // Stale-while-revalidate: an expired positive entry serves up to 10 minutes past its expiry,
      // refreshed by at most one background lookup at a time. When a refresh is running or can
      // start now, serve immediately without waiting on the shared cache; when no refresh can
      // start (backing off, at capacity, or rate-limited), consult the shared cache once first so
      // a peer-written authenticated `not_found` still takes effect.
      if (entry?.kind === 'found' && now < entry.expiresAt + PAT_MAX_STALE_MS) {
        if (
          attempt === undefined &&
          !backingOff &&
          roomToStart(now) &&
          admit(request.clientAddress, now)
        ) {
          start(hash, request, now);
          return answer(entry);
        }
        if (sharedChecked || attempt !== undefined || options.shared === null) {
          return answer(entry);
        }
      }

      if (!sharedChecked && attempt === undefined) {
        sharedChecked = true;
        const read = sharedRead ?? options.shared?.read(hash, now, request.waitUntil) ?? null;
        sharedRead = null;
        const shared = await read;
        if (shared !== null) store(hash, { ...shared, attemptStartedAt: now });
        // Another request may have answered or started a lookup meanwhile: look again.
        continue;
      }

      if (attempt !== undefined) {
        awaited ??= attempt;
        const deadlineAt = attempt.startedAt + PAT_LOOKUP_TIMEOUT_MS;
        if (
          attempt.owner !== request.scope.id &&
          !waiters.acquire(request.scope, deadlineAt, now)
        ) {
          return { status: 'unavailable', retryAfterSeconds: 1 };
        }
        await sleep(request.scope, deadlineAt);
        continue;
      }
      if (failure !== undefined && (failure.attemptId === awaited?.id || backingOff)) {
        return {
          status: 'unavailable',
          retryAfterSeconds: retryAfterSeconds(failure.retryAt, now),
        };
      }
      // The isolate-wide bound first, so an address is not charged for a lookup that never starts.
      if (!roomToStart(now)) return { status: 'unavailable', retryAfterSeconds: 1 };
      if (!admit(request.clientAddress, now))
        return { status: 'rate_limited', retryAfterSeconds: 1 };
      awaited = start(hash, request, now);
    }
  }

  return {
    prefetch(hash, request) {
      const now = Date.now();
      const entry = held(hash);
      // A live entry answers at once, and an expired positive one keeps serving while it refreshes
      // (see `resolve`): neither waits on the shared cache, so neither starts a read.
      const staleServes =
        entry !== undefined &&
        now < entry.expiresAt + (entry.kind === 'found' ? PAT_MAX_STALE_MS : 0);
      if (options.shared === null || staleServes) return null;
      return options.shared.read(hash, now, request.waitUntil);
    },
    resolve,
    forget(hash) {
      positives.delete(hash);
      negatives.delete(hash);
    },
    sizes: () => ({ pending: running.size, failures: failures.size, addresses: windows.size }),
  };
}
