import {
  Ed25519PublicJwkSchema,
  JWKS_PATH,
  MlDsa87PublicJwkSchema,
  parseIncompleteSignersHeader,
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_TOKEN_KID_PREFIX,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  WaiterGate,
  abandoned,
  backoffMs,
  liveness,
  retryAfterSeconds,
  sleep,
  startOwned,
  type CallScope,
  type Liveness,
} from './flight';
import { withTimeoutSignal } from './timeout';

export {
  UTS_FEED_KID_PREFIX,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PREFIX,
} from '@kilocode/sts-contracts';

/**
 * A key set lives 5 minutes (design 7): the UTS key set's `max-age=300`. STS answers its key set
 * with `no-store`; the verifier still keeps an STS set for 5 minutes. Both count from the read of
 * the set's newest keys: its fetch minus the response's `Age`.
 */
export const JWKS_TTL_MS = 5 * 60_000;
/** A request that finds the set older than 4 minutes (±20 %) starts a background refresh. */
export const JWKS_REFRESH_AFTER_MS = 4 * 60_000;
/**
 * The last good UTS set serves past its lifetime only while UTS is unreachable, up to 24 hours
 * after the read of its oldest keys (`Kilo-Key-Set-Oldest-Age`). An STS set never serves past its
 * lifetime, so an STS `kid` removal reaches every verifier within 5 minutes (design 7).
 */
export const JWKS_MAX_STALE_MS = 24 * 60 * 60_000;
/** An unknown `kid` refreshes the set at most once per 5 minutes. */
export const UNKNOWN_KID_REFRESH_INTERVAL_MS = 5 * 60_000;
/**
 * A key-set fetch that has not answered by then counts as a failure. It outlasts STS's own wait
 * for its key-set object (`TOKEN_KEY_SET_DEADLINE_MS` in services/sts, 6 s), so a slow STS answer
 * still lands before the verifier gives up on it.
 */
export const JWKS_FETCH_TIMEOUT_MS = 7_500;
/**
 * A request that holds a last good UTS set waits this long for the refresh of an expired set. An
 * issuer that has not answered by then counts as unreachable for that request, which then uses
 * the last good set; a request without one waits for the whole fetch timeout.
 */
export const JWKS_STALE_WAIT_MS = 1_000;
/** After a failed fetch, the next fetch waits this long. */
export const JWKS_RETRY_MS = 5_000;
/** While the held set still serves, each further failure doubles the retry wait, up to this. */
export const JWKS_MAX_RETRY_MS = 60_000;
/**
 * Each background-refresh point and each retry wait moves by up to this share of itself, either
 * way, at random, so verifiers do not refresh in lockstep (design 7).
 */
export const JWKS_JITTER = 0.2;
/** The UTS response header with the age of the set's oldest keys; `Age` carries the newest. */
export const KEY_SET_OLDEST_AGE_HEADER = UTS_JWKS_OLDEST_AGE_HEADER.toLowerCase() as Lowercase<
  typeof UTS_JWKS_OLDEST_AGE_HEADER
>;
/**
 * The UTS response header with when the set's oldest keys were read, in epoch seconds. Absolute,
 * so HTTP cache residence cannot make the oldest keys younger; optional while older feed
 * responses without it are still in flight.
 */
export const KEY_SET_OLDEST_READ_AT_HEADER =
  UTS_JWKS_OLDEST_READ_AT_HEADER.toLowerCase() as Lowercase<typeof UTS_JWKS_OLDEST_READ_AT_HEADER>;
/**
 * The UTS response header naming the signers whose keys the set does not carry from its read,
 * comma separated. A `kid` of one is unavailable (503), never unknown (401).
 */
export const KEY_SET_INCOMPLETE_SIGNERS_HEADER =
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER.toLowerCase() as Lowercase<
    typeof UTS_JWKS_INCOMPLETE_SIGNERS_HEADER
  >;

/**
 * An HTTP key-set body past this many decoded bytes is refused before JSON parsing, and a key
 * set past this many entries is refused before any key is classified or imported.
 */
export const JWKS_MAX_BODY_BYTES = 1024 * 1024;
export const JWKS_MAX_KEYS = 1024;

/**
 * The ages of a UTS key set when the feed Worker answered, in whole seconds (design 5.7, Q55):
 * `newest` since its newest signer keys were read (the `Age` header), `oldest` since its oldest
 * ones were (`Kilo-Key-Set-Oldest-Age`), `0 <= newest <= oldest`.
 */
export type KeySetAges = { newest: number; oldest: number };

const KeySetAgesSchema = z
  .object({ newest: z.int().min(0), oldest: z.int().min(0) })
  .refine(ages => ages.oldest >= ages.newest);

/** `value` as valid key-set ages, or null. */
export function parseKeySetAges(value: unknown): KeySetAges | null {
  const parsed = KeySetAgesSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Fetches an issuer's key set: the parsed JSON body and the response's ages in whole seconds,
 * null when absent: `age` (the `Age` header) and `oldestAge` (`Kilo-Key-Set-Oldest-Age`). Any
 * rejection is a fetch failure. The cache validates all three, so a source never needs to. A UTS
 * set needs both ages, `age <= oldestAge`; an STS set counts a missing `age` as 0 (STS sends
 * none, but a proxy may add one) and ignores `oldestAge`. Invalid ages are a failed refresh.
 */
export type JwksSource = (signal: AbortSignal) => Promise<{
  body: unknown;
  age: number | null;
  oldestAge: number | null;
  /**
   * When the set's oldest keys were read, in epoch seconds (`Kilo-Key-Set-Oldest-Read-At`).
   * Absent or null from a source that cannot name it; the 24-hour limit then counts from
   * `oldestAge` alone.
   */
  oldestReadAtSeconds?: number | null;
  /**
   * The signers whose keys this set carries no fresh answer for, from the UTS response header.
   * Absent or null from a source that cannot name them. A `kid` of one is unavailable, not
   * unknown.
   */
  incompleteSigners?: readonly number[] | null;
}>;

/**
 * The subset of `fetch` a key-set source uses; a Worker service binding's `fetch` fits it. It must
 * honour `redirect: 'manual'`: answer a redirect as the 3xx (or opaque-redirect) response itself.
 */
export type FetchLike = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string>; redirect: 'manual' }
) => Promise<Response>;

/** The default sources of this isolate, by the global `fetch` they were made under, then URL. */
const defaultSources = new WeakMap<typeof fetch, Map<string, JwksSource>>();

/**
 * The default source: `GET <issuer>/.well-known/jwks.json` over HTTPS (or through `fetcher`, such
 * as a service binding). It never follows a redirect, so the key set comes only from the issuer's
 * origin: a 3xx, an opaque redirect, or a response that followed one anyway is a failure, like any
 * other non-200 answer, a body that is not JSON, or an `Age` or `Kilo-Key-Set-Oldest-Age` header
 * that is not whole non-negative seconds. Its detail names only the status. No HTTP cache sits in
 * between (design 5.7).
 *
 * Without `fetcher`, every call for one issuer URL in this isolate returns the same source while
 * the global `fetch` stays the same function, so verifiers built from it share one key-set cache.
 * A replaced global `fetch` (a test stub) starts a fresh source; a given `fetcher` always gets its
 * own source.
 */
export function httpJwksSource(issuer: string, fetcher?: FetchLike): JwksSource {
  const url = `${issuer.replace(/\/+$/, '')}${JWKS_PATH}`;
  if (fetcher !== undefined) return fetchJwksSource(url, fetcher);
  let byUrl = defaultSources.get(fetch);
  if (byUrl === undefined) {
    byUrl = new Map();
    defaultSources.set(fetch, byUrl);
  }
  let source = byUrl.get(url);
  if (source === undefined) {
    source = fetchJwksSource(url, (target, init) => fetch(target, init));
    byUrl.set(url, source);
  }
  return source;
}

function fetchJwksSource(url: string, fetcher: FetchLike): JwksSource {
  return async signal => {
    const response = await fetcher(url, {
      signal,
      headers: { accept: 'application/json' },
      redirect: 'manual',
    });
    // Workers types list no 'opaqueredirect' type, but a browser-like fetch answers one.
    const type: string = response.type;
    if (response.status !== 200 || response.redirected || type === 'opaqueredirect') {
      await response.body?.cancel();
      throw new KeySetStatusError(response.status);
    }
    const body: unknown = await readBoundedJwksJson(response);
    const age = headerSeconds(response.headers, 'age');
    const oldestReadAtSeconds = headerSeconds(response.headers, KEY_SET_OLDEST_READ_AT_HEADER);
    let oldestAge = headerSeconds(response.headers, KEY_SET_OLDEST_AGE_HEADER);
    // A response served by an HTTP cache keeps its origin-time oldest age while `Age` grows
    // with residence, which would extend a removed key past its 24-hour tombstone. With no
    // absolute read time, bound it conservatively: residence is at most the whole `Age`,
    // however the two ages compare. With one, a cached response can still arrive with an
    // oldest age below its (residence-grown) `Age`; raise it to `Age` so the ages stay
    // ordered and the absolute bound in the cache does the real work.
    if (age !== null && age > 0 && oldestAge !== null) {
      oldestAge = oldestReadAtSeconds === null ? oldestAge + age : Math.max(oldestAge, age);
    }
    return {
      body,
      age,
      oldestAge,
      oldestReadAtSeconds,
      incompleteSigners: headerSigners(response.headers),
    };
  };
}

/**
 * A key-set answer other than a plain 200; the status is all it carries. Its `name` stays `Error`,
 * so the refusal reads as before and only `instanceof` tells the class apart.
 */
class KeySetStatusError extends Error {
  constructor(readonly status: number) {
    super(`key set answered HTTP ${status}`);
  }
}

/** A key-set answer whose body or headers the verifier refuses; its `name` stays `Error` too. */
class KeySetMalformedError extends Error {}

/**
 * Why a key-set fetch failed, for the warning log: the class and, for a non-200 answer, the
 * status. Never a message, header, body or URL. `malformed` covers a body, header or key set the
 * verifier refuses; `network` every other fetch failure.
 */
type KeySetFailure = {
  failure: 'timeout' | 'http_status' | 'malformed' | 'network';
  status: number | null;
};

function keySetFailure(error: unknown, answered: boolean): KeySetFailure {
  if (error instanceof KeySetStatusError) return { failure: 'http_status', status: error.status };
  const name = error instanceof Error || error instanceof DOMException ? error.name : null;
  if (name === 'TimeoutError' || name === 'AbortError') return { failure: 'timeout', status: null };
  // A body the source could not parse, or a set it answered that does not import or age.
  if (answered || error instanceof KeySetMalformedError || error instanceof SyntaxError) {
    return { failure: 'malformed', status: null };
  }
  return { failure: 'network', status: null };
}

/** Streams a key-set body under `JWKS_MAX_BODY_BYTES`, cancelling the reader past the bound. */
async function readBoundedJwksJson(response: Response): Promise<unknown> {
  if (response.body === null) throw new SyntaxError('key set body is empty');
  const reader = response.body.getReader();
  const slabs: { bytes: Uint8Array<ArrayBuffer>; used: number }[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > JWKS_MAX_BODY_BYTES) {
        throw new KeySetMalformedError('key set body exceeds the byte bound');
      }
      let offset = 0;
      while (offset < value.byteLength) {
        let slab = slabs[slabs.length - 1];
        if (slab === undefined || slab.used === slab.bytes.byteLength) {
          slab = { bytes: new Uint8Array(Math.min(64 * 1024, JWKS_MAX_BODY_BYTES)), used: 0 };
          slabs.push(slab);
        }
        const count = Math.min(slab.bytes.byteLength - slab.used, value.byteLength - offset);
        slab.bytes.set(value.subarray(offset, offset + count), slab.used);
        slab.used += count;
        offset += count;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const slab of slabs) {
    bytes.set(slab.bytes.subarray(0, slab.used), offset);
    offset += slab.used;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/** An HTTP delta-seconds header (RFC 9111): null when absent; any other form fails the fetch. */
function headerSeconds(headers: Headers, name: string): number | null {
  const value = headers.get(name);
  if (value === null) return null;
  if (!/^[0-9]+$/.test(value)) {
    throw new KeySetMalformedError(`key set answered a malformed ${name} header`);
  }
  return Number(value);
}

/** The signer indices a UTS response header names: sorted, unique, null when absent. */
function headerSigners(headers: Headers): number[] | null {
  try {
    return parseIncompleteSignersHeader(headers);
  } catch {
    throw new KeySetMalformedError(
      `key set answered a malformed ${KEY_SET_INCOMPLETE_SIGNERS_HEADER} header`
    );
  }
}

const JwksDocumentSchema = z.object({ keys: z.array(z.unknown()) });

/** Whose key set: STS publishes token keys only; UTS publishes token keys and feed keys. */
export type KeySetKind = 'sts' | 'uts';

/** Exact public material (`x` for OKP, `pub` for AKP) is required for reuse even when a kid is unchanged. */
export type ImportedKey = { material: string; key: CryptoKey };

/**
 * The keys of a held set, one entry per `<namespace>:<kid>`: a refresh of the same key under the
 * same public material reuses its `CryptoKey` instead of importing it again.
 */
export type KeyReuse = ReadonlyMap<string, ImportedKey>;

/** The keys of one key-set body, by `kid`. */
export type ImportedKeys = {
  tokenKeys: ReadonlyMap<string, CryptoKey>;
  /** Published keys this runtime cannot import are unavailable, not unknown. */
  unsupportedKids: ReadonlySet<string>;
  /** UTS revocation-feed keys; always empty for STS. */
  feedKeys: ReadonlyMap<string, CryptoKey>;
  /** The same keys with their source material, which a later refresh can reuse. */
  reuse: KeyReuse;
};

const VerificationKeySchema = z.discriminatedUnion('kty', [
  Ed25519PublicJwkSchema,
  MlDsa87PublicJwkSchema.loose().extend({
    use: z.literal('sig').optional(),
    priv: z.never().optional(),
  }),
]);

/** The two `kid` namespaces of a key set: their keys never stand in for one another. */
const TOKEN_NAMESPACE = 'token';
const FEED_NAMESPACE = 'feed';

/**
 * The verification keys of a key-set body, split by `kid` prefix: a `UTS_FEED_KID_PREFIX` key is a feed
 * key in a UTS set and skipped in an STS set; a UTS token key must carry `UTS_TOKEN_KID_PREFIX`.
 * Entries of another type and UTS entries under neither prefix are skipped; a duplicate `kid`
 * refuses the set.
 *
 * `reuse` holds the keys of the set this fetch replaces, keyed as `ImportedKeys.reuse` is: a key
 * whose `(namespace, kid, public material)` matches verbatim keeps its `CryptoKey`, so a refresh that changes a
 * few keys imports only those. Every entry is validated and classified before any import, and the
 * new maps are installed only once every supported key was imported.
 */
export async function importKeySet(
  body: unknown,
  kind: KeySetKind,
  reuse?: KeyReuse
): Promise<ImportedKeys> {
  const document = JwksDocumentSchema.parse(body);
  if (document.keys.length > JWKS_MAX_KEYS) {
    throw new Error(`key set lists ${document.keys.length} keys, over the ${JWKS_MAX_KEYS} bound`);
  }
  const classified: { namespace: string; jwk: z.infer<typeof VerificationKeySchema> }[] = [];
  const seen = new Set<string>();
  for (const entry of document.keys) {
    const parsed = VerificationKeySchema.safeParse(entry);
    if (!parsed.success) continue;
    const { kid } = parsed.data;
    if (seen.has(kid)) throw new Error(`key set lists kid ${kid} twice`);
    seen.add(kid);
    const isFeedKey = kid.startsWith(UTS_FEED_KID_PREFIX);
    const namespace = isFeedKey
      ? kind === 'uts'
        ? FEED_NAMESPACE
        : null
      : kind === 'sts' || kid.startsWith(UTS_TOKEN_KID_PREFIX)
        ? TOKEN_NAMESPACE
        : null;
    if (namespace === null) continue;
    classified.push({ namespace, jwk: parsed.data });
  }
  const unsupportedKids = new Set<string>();
  const imported = await Promise.all(
    classified.map(async ({ namespace, jwk }) => {
      const { kid } = jwk;
      const material = jwk.kty === 'OKP' ? jwk.x : jwk.pub;
      const held = reuse?.get(`${namespace}:${kid}`);
      if (held?.material === material) return { namespace, kid, material, key: held.key };
      const publicKey =
        jwk.kty === 'OKP'
          ? { kty: jwk.kty, crv: jwk.crv, x: jwk.x }
          : { kty: jwk.kty, alg: jwk.alg, pub: jwk.pub };
      const algorithm = jwk.kty === 'OKP' ? jwk.crv : jwk.alg;
      try {
        const key = await crypto.subtle.importKey('jwk', publicKey, algorithm, false, ['verify']);
        return { namespace, kid, material, key };
      } catch (error) {
        // Older runtimes must still verify EdDSA during a mixed-key rollout.
        if (
          jwk.kty === 'AKP' &&
          error instanceof DOMException &&
          error.name === 'NotSupportedError'
        ) {
          unsupportedKids.add(kid);
          return null;
        }
        throw error;
      }
    })
  );
  const tokenKeys = new Map<string, CryptoKey>();
  const feedKeys = new Map<string, CryptoKey>();
  const keys = new Map<string, ImportedKey>();
  for (const entry of imported) {
    if (entry === null) continue;
    const { namespace, kid, material, key } = entry;
    (namespace === FEED_NAMESPACE ? feedKeys : tokenKeys).set(kid, key);
    keys.set(`${namespace}:${kid}`, { material, key });
  }
  // A UTS set with no token key or no feed key is a degraded answer: taking it would overwrite a
  // working cached set with one that verifies no token or no feed head, so the fetch fails and the
  // last good set keeps serving.
  if (kind === 'uts' && (tokenKeys.size === 0 || feedKeys.size === 0)) {
    throw new Error('UTS key set is incomplete');
  }
  if (kind === 'sts' && tokenKeys.size === 0 && unsupportedKids.size > 0) {
    throw new Error('STS key set has no supported token key');
  }
  return { tokenKeys, feedKeys, unsupportedKids, reuse: keys };
}

export type KeyLookup =
  | { status: 'key'; key: CryptoKey }
  | { status: 'unknown_kid' }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type KeySetReady =
  | { status: 'ready' }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type KeySetCache = {
  /** Resolves a token key in this issuer's set, refreshing per design 7; `scope` collects the calls it starts. */
  key(kid: string, scope: CallScope): Promise<KeyLookup>;
  /** Makes sure a usable set is held, refreshing per design 7 like `key` does for a known `kid`. */
  ready(scope: CallScope): Promise<KeySetReady>;
  /** A feed key of the held set, while that set is within its 24-hour bound. No I/O. */
  feedKey(kid: string, now: number): CryptoKey | null;
  /** Whether no set is held. */
  cold(): boolean;
  /**
   * Takes a UTS set loaded elsewhere (the bootstrap), with the ages it was answered with and when
   * its call started, unless the held set has newer keys or this one no longer serves at `now`.
   * `incompleteSigners` names the signers that answer carried no fresh keys for.
   */
  install(
    keys: ImportedKeys,
    keyAges: KeySetAges,
    fetchedAt: number,
    now: number,
    incompleteSigners?: readonly number[] | null
  ): void;
  /** Starts a fetch when cold, idle and outside the retry wait, without waiting for it. */
  prefetch(scope: CallScope): void;
};

/** One loaded set; every time is on this instance's clock, in ms. */
type KeySet = ImportedKeys & {
  /** When its newest keys were read: the 5-minute lifetime counts from it. */
  newestReadAt: number;
  /** When a request starts a background refresh: 4 minutes after `newestReadAt`, ±20 %. */
  refreshAt: number;
  /** When it stops serving: 24 hours after the read of its oldest keys (UTS), its expiry (STS). */
  servesUntil: number;
  /** Between two sets with the same `newestReadAt`, the later load wins. */
  loadId: number;
  /** The signers whose keys this set carries no fresh answer for; empty when complete. */
  incompleteSigners: ReadonlySet<number>;
};
type Attempt = Liveness & { id: number };
/** The refresh state: one fetch at a time, then the retry wait after a failed one. */
type Refresh =
  | { state: 'idle' }
  | { state: 'fetching'; attempt: Attempt; failuresBefore: number }
  | {
      state: 'failed';
      attempt: { id: number; startedAt: number };
      retryAt: number;
      consecutive: number;
    };

/** `ms` moved by up to ±`JWKS_JITTER` of itself, at random. */
function jittered(ms: number): number {
  return ms + Math.round(ms * JWKS_JITTER * (2 * Math.random() - 1));
}

/**
 * One issuer's key set, shared by every request in the isolate. State is plain data (see
 * `flight.ts`); concurrent refreshes merge into one fetch.
 */
export function createKeySetCache(source: JwksSource, kind: KeySetKind): KeySetCache {
  /** Bounds requests polling another request's fetch; excess answers retryable unavailability. */
  const waiters = new WaiterGate();
  let set: KeySet | null = null;
  let refresh: Refresh = { state: 'idle' };
  /**
   * The last unknown-kid refresh: at most one per interval, and `confirmed` once a key-set read
   * lands after it. Until then the key is not absent, only unreadable: a failed refresh must
   * answer retryable failure, never a refused token.
   */
  let unknownKid: { attemptedAt: number; confirmed: boolean } | null = null;
  /** Numbers fetches and installs in the order they start. */
  let nextLoadId = 1;

  /**
   * A set as of `fetchedAt`, the start of its call, so the time a call takes never makes keys
   * look younger. An STS set ignores `ages.oldest`.
   */
  function load(
    keys: ImportedKeys,
    ages: KeySetAges,
    fetchedAt: number,
    loadId: number,
    incompleteSigners: readonly number[] | null | undefined,
    oldestReadAtMs?: number | null
  ): KeySet {
    const newestReadAt = fetchedAt - ages.newest * 1000;
    const fromAge = fetchedAt - ages.oldest * 1000;
    // An absolute oldest read time cannot be made younger by cache residence or a slow call;
    // a value ahead of this clock (feed clock skew) is bounded by the age-derived read time.
    const oldestReadAt =
      oldestReadAtMs !== undefined &&
      oldestReadAtMs !== null &&
      Number.isFinite(oldestReadAtMs) &&
      oldestReadAtMs > 0
        ? Math.min(oldestReadAtMs, fromAge)
        : fromAge;
    return {
      ...keys,
      newestReadAt,
      refreshAt: newestReadAt + jittered(JWKS_REFRESH_AFTER_MS),
      servesUntil: kind === 'uts' ? oldestReadAt + JWKS_MAX_STALE_MS : newestReadAt + JWKS_TTL_MS,
      loadId,
      incompleteSigners: new Set(incompleteSigners ?? []),
    };
  }

  /**
   * Holds `loaded` unless it no longer serves, or the held set still serves and has newer keys
   * (the same newest read: the later load wins).
   */
  function hold(loaded: KeySet, now: number): boolean {
    if (now >= loaded.servesUntil) return false;
    if (
      set !== null &&
      now < set.servesUntil &&
      (loaded.newestReadAt < set.newestReadAt ||
        (loaded.newestReadAt === set.newestReadAt && loaded.loadId < set.loadId))
    ) {
      return false;
    }
    set = loaded;
    return true;
  }

  /** A set past its refresh point when it arrives brings no newer keys (design 7). */
  const fresh = (loaded: KeySet, now: number): boolean =>
    now < loaded.refreshAt && now < loaded.servesUntil;

  /**
   * Records `done` as failed: past its timeout, answered with an error or a stale set, or dropped
   * because its request was cancelled. The retry wait doubles per consecutive failure, up to
   * `JWKS_MAX_RETRY_MS`, while a last good set serves and, for UTS, also once a held set passed its
   * 24-hour limit, so an outage longer than 24 hours keeps the 60 s cadence; the count resets only
   * after a success. A cold cache, and an expired STS set, keep `JWKS_RETRY_MS`. Both get jitter.
   */
  function fail(done: Attempt, at: number): void {
    if (refresh.state !== 'fetching' || refresh.attempt.id !== done.id) return;
    const consecutive = refresh.failuresBefore + 1;
    const backsOff = set !== null && (kind === 'uts' || at < set.servesUntil);
    const wait = backsOff
      ? backoffMs(JWKS_RETRY_MS, JWKS_MAX_RETRY_MS, consecutive)
      : JWKS_RETRY_MS;
    refresh = {
      state: 'failed',
      attempt: { id: done.id, startedAt: done.startedAt },
      retryAt: at + jittered(wait),
      consecutive,
    };
  }

  /**
   * Applies the answer of `done`. A stale set still becomes the last good set when it has the
   * newest keys and still serves, but the refresh counts as failed. A late answer changes the
   * refresh state only while that state is still about `done`.
   */
  function answered(done: Attempt, loaded: KeySet, now: number): void {
    hold(loaded, now);
    if (!fresh(loaded, now)) {
      fail(done, now);
      return;
    }
    // A successful key-set read after the unknown kid confirms the held set lacks it.
    if (unknownKid !== null) unknownKid = { ...unknownKid, confirmed: true };
    if (refresh.state !== 'idle' && refresh.attempt.id === done.id) refresh = { state: 'idle' };
  }

  function start(scope: CallScope, at: number): Attempt {
    const started: Attempt = { ...liveness(scope, at), id: nextLoadId++ };
    refresh = {
      state: 'fetching',
      attempt: started,
      failuresBefore: refresh.state === 'failed' ? refresh.consecutive : 0,
    };
    startOwned(scope, started, JWKS_FETCH_TIMEOUT_MS, async answer => {
      let answeredSet = false;
      try {
        const { body, age, oldestAge, oldestReadAtSeconds, incompleteSigners } =
          await withTimeoutSignal(JWKS_FETCH_TIMEOUT_MS, signal => source(signal));
        answeredSet = true;
        // Importing reuses the keys of the held set: an unchanged key keeps its `CryptoKey`.
        const keys = await importKeySet(body, kind, set?.reuse);
        // STS sends no `Age`, but a proxy in between may add one; it never sends the oldest age.
        // A source that names the absolute oldest read may still carry a cache-grown `Age`
        // above its oldest age: order the ages first, then let the absolute bound apply.
        const orderedOldest =
          oldestReadAtSeconds !== undefined &&
          oldestReadAtSeconds !== null &&
          age !== null &&
          oldestAge !== null
            ? Math.max(oldestAge, age)
            : oldestAge;
        const ages = parseKeySetAges(
          kind === 'uts'
            ? { newest: age, oldest: orderedOldest }
            : { newest: age ?? 0, oldest: age ?? 0 }
        );
        if (ages === null) throw new Error('key set without valid ages');
        answered(
          started,
          load(
            keys,
            ages,
            started.startedAt,
            started.id,
            incompleteSigners,
            oldestReadAtSeconds === undefined || oldestReadAtSeconds === null
              ? null
              : oldestReadAtSeconds * 1000
          ),
          Date.now()
        );
      } catch (error) {
        fail(started, Date.now());
        // A lookup past the timeout may have failed this attempt first; a later one replaces it.
        if (refresh.state === 'failed' && refresh.attempt.id === started.id) {
          warnFailedFetch(keySetFailure(error, answeredSet), refresh.consecutive);
        }
      }
      answer();
    });
    return started;
  }

  /**
   * Logs a failed fetch at the 1st, 2nd, 4th, 8th... consecutive failure, so an outage logs a
   * few lines per isolate however long it lasts, and a recovery restarts the count.
   */
  function warnFailedFetch({ failure, status }: KeySetFailure, consecutive: number): void {
    if ((consecutive & (consecutive - 1)) !== 0) return;
    console.warn('verify: key set fetch failed', { kind, failure, status, consecutive });
  }

  /**
   * Whether a failed fetch's retry wait holds the next one back. The 24-hour limit of a UTS set is
   * a refresh point: the first lookup past it refreshes at once, even inside the retry wait of a
   * fetch that started before it, and refuses only if that refresh fails too.
   */
  function backingOff(now: number): boolean {
    if (refresh.state !== 'failed' || now >= refresh.retryAt) return false;
    return !(
      kind === 'uts' &&
      set !== null &&
      now >= set.servesUntil &&
      refresh.attempt.startedAt < set.servesUntil
    );
  }

  function unavailable(
    now: number,
    earliestRefreshAt?: number
  ): { status: 'unavailable'; retryAfterSeconds: number } {
    const backoffAt = refresh.state === 'failed' ? refresh.retryAt : now;
    const retryAt =
      earliestRefreshAt === undefined ? backoffAt : Math.max(backoffAt, earliestRefreshAt);
    return {
      status: 'unavailable',
      retryAfterSeconds: retryAfterSeconds(retryAt, now),
    };
  }

  /**
   * Whether `kid` names a signer this set carries no fresh keys for: its key is missing because
   * its signer object failed, so the answer is retryable (503), never an absent key (401).
   */
  function incompleteKid(kid: string): boolean {
    const signer = signerOfTokenKid(kid);
    return set !== null && signer !== null && set.incompleteSigners.has(signer);
  }

  /** `kid` null: the caller needs a usable set, not a token key (the feed path). */
  async function lookup(kid: string | null, scope: CallScope): Promise<KeyLookup | KeySetReady> {
    try {
      return await lookupLoop(kid, scope);
    } finally {
      waiters.release(scope);
    }
  }

  async function lookupLoop(
    kid: string | null,
    scope: CallScope
  ): Promise<KeyLookup | KeySetReady> {
    /** The refresh this lookup started or joined. */
    let refreshFor: number | null = null;
    for (;;) {
      const now = Date.now();
      let attempt = refresh.state === 'fetching' ? refresh.attempt : null;
      if (
        attempt !== null &&
        (now >= attempt.startedAt + JWKS_FETCH_TIMEOUT_MS || abandoned(attempt, scope, now))
      ) {
        // Past its timeout, or its request was cancelled and it will never answer: a failed
        // fetch. A cancelled unknown-kid refresh still counts against that limit.
        fail(attempt, Math.min(now, attempt.startedAt + JWKS_FETCH_TIMEOUT_MS));
        continue;
      }
      const waiting = backingOff(now);
      /** What the held set answers for this lookup, while it still serves. */
      let held: { status: 'ready' } | { status: 'key'; key: CryptoKey } | undefined;
      if (set !== null && now < set.servesUntil) {
        const key = kid === null ? undefined : set.tokenKeys.get(kid);
        if (kid === null) held = { status: 'ready' };
        else if (key !== undefined) held = { status: 'key', key };
      }

      if (set === null || now >= set.newestReadAt + JWKS_TTL_MS || now >= set.servesUntil) {
        // Cold, expired, or past the 24-hour limit: refresh synchronously. With a last good set
        // that answers this lookup, wait at most JWKS_STALE_WAIT_MS; after that, or once the
        // refresh failed, the issuer is unreachable and the last good set serves.
        if (attempt !== null) {
          refreshFor ??= attempt.id;
          const until =
            attempt.startedAt + (held === undefined ? JWKS_FETCH_TIMEOUT_MS : JWKS_STALE_WAIT_MS);
          if (held !== undefined && now >= until) return held;
          if (attempt.owner !== scope.id && !waiters.acquire(scope, until, now)) {
            return unavailable(now);
          }
          await sleep(scope, until);
          continue;
        }
        if (!waiting) {
          refreshFor ??= start(scope, now).id;
          continue;
        }
        return held ?? unavailable(now);
      }

      // A due set refreshes in the background; a lookup that needs the new keys joins it instead
      // of starting a second fetch or answering before it lands.
      if (now >= set.refreshAt && attempt === null && !waiting) attempt = start(scope, now);
      if (held !== undefined) return held;
      if (kid !== null && set.unsupportedKids.has(kid)) return unavailable(now);

      // Unknown kid on a fresh set: one refresh, at most once per interval. The key is absent
      // (401) only after a successful key-set read since the unknown kid; a failed refresh
      // keeps answering the retryable failure through its cooldown instead.
      if (attempt !== null) {
        refreshFor ??= attempt.id;
        const deadlineAt = attempt.startedAt + JWKS_FETCH_TIMEOUT_MS;
        if (attempt.owner !== scope.id && !waiters.acquire(scope, deadlineAt, now)) {
          return unavailable(now);
        }
        await sleep(scope, deadlineAt);
        continue;
      }
      const unknownKidNextRefreshAt =
        unknownKid === null
          ? undefined
          : Math.min(set.refreshAt, unknownKid.attemptedAt + UNKNOWN_KID_REFRESH_INTERVAL_MS);
      if (refreshFor !== null) {
        return refresh.state === 'failed' && refresh.attempt.id === refreshFor
          ? unavailable(now, unknownKidNextRefreshAt)
          : kid !== null && incompleteKid(kid)
            ? unavailable(now, unknownKidNextRefreshAt)
            : { status: 'unknown_kid' };
      }
      if (unknownKid !== null && now - unknownKid.attemptedAt < UNKNOWN_KID_REFRESH_INTERVAL_MS) {
        if (unknownKid.confirmed) {
          return waiting && now >= set.refreshAt
            ? unavailable(now)
            : kid !== null && incompleteKid(kid)
              ? unavailable(now)
              : { status: 'unknown_kid' };
        }
        // Keep the unknown-kid anti-DoS interval intact; advertise the earliest time a scheduled
        // or cooldown-cleared refresh can run rather than clamping Retry-After to 1 s.
        return unavailable(now, unknownKidNextRefreshAt);
      }
      if (waiting) return unavailable(now);
      unknownKid = { attemptedAt: now, confirmed: false };
      refreshFor = start(scope, now).id;
    }
  }

  return {
    async key(kid, scope) {
      const found = await lookup(kid, scope);
      if (found.status === 'ready') throw new Error('unreachable: a kid lookup answers a key');
      return found;
    },
    async ready(scope) {
      const found = await lookup(null, scope);
      if (found.status === 'unavailable' || found.status === 'ready') return found;
      throw new Error('unreachable: a set lookup answers ready or unavailable');
    },
    feedKey(kid, now) {
      if (set === null || now >= set.servesUntil) return null;
      return set.feedKeys.get(kid) ?? null;
    },
    cold: () => set === null,
    install(keys, keyAges, fetchedAt, now, incompleteSigners) {
      const loaded = load(keys, keyAges, fetchedAt, nextLoadId++, incompleteSigners);
      if (hold(loaded, now) && fresh(loaded, now)) {
        if (unknownKid !== null) unknownKid = { ...unknownKid, confirmed: true };
        if (refresh.state === 'failed') refresh = { state: 'idle' };
      }
    },
    prefetch(scope) {
      const now = Date.now();
      if (set === null && refresh.state !== 'fetching' && !backingOff(now)) start(scope, now);
    },
  };
}
