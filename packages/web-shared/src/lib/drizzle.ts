import { AsyncLocalStorage } from 'node:async_hooks';
import { getEnvVariable, requireEnv } from '@kilocode/web-shared/lib/dotenvx';
import {
  KNOWN_READ_REPLICA_NAMES,
  readReplicaInventory,
  readReplicaSlots,
  readReplicaUrlFromSecrets,
  type ReadReplicaSlot,
} from '@kilocode/web-shared/lib/read-replicas';
import {
  readServerSecret,
  serverSecretFromSts,
  serverSecretReadInstalled,
} from '@kilocode/web-shared/lib/server-secret';
import { createDrizzleClient, logPoolError, pg, type DrizzleClient } from '@kilocode/db/client';
import {
  computeDatabaseUrl,
  DatabaseTlsPolicyError,
  getDatabaseClientConfig,
  postgresConnectionTarget,
  selectedPostgresUrlVariable,
} from '@kilocode/db';
import * as schema from '@kilocode/db/schema';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql as drizzleSql } from 'drizzle-orm';
import { attachDatabasePool } from '@vercel/functions';
import { parseIPv6 } from '@kilocode/web-shared/lib/cloudflare-ip';
import { firstForwardedHop } from '@kilocode/web-shared/lib/http/forwarded-hop';
export const Client = pg.Client;
export const Pool = pg.Pool;
const { VERCEL_REGION, NODE_ENV } = process.env;

// Shared through globalThis so jest.resetModules() / jest.isolateModules() cannot lose
// dirty-database tracking or lazy worker-DB setup: a dropped module copy leaves them intact.
const DB_TOUCHED = Symbol.for('kilocode.test.dbTouched');
const DB_PREPARE_HOOK = Symbol.for('kilocode.test.dbPrepareHook');
const INTERNAL_PG_STORAGE = Symbol.for('kilocode.test.internalPgStorage');
const PG_TOUCH_TRACKED = Symbol.for('kilocode.test.pgTouchTracked');

type GlobalStore = {
  [DB_TOUCHED]?: boolean;
  [DB_PREPARE_HOOK]?: () => Promise<void>;
  [INTERNAL_PG_STORAGE]?: AsyncLocalStorage<boolean>;
};

function getInternalPgStorage(): AsyncLocalStorage<boolean> {
  const store = globalThis as unknown as GlobalStore;
  if (!store[INTERNAL_PG_STORAGE]) {
    store[INTERNAL_PG_STORAGE] = new AsyncLocalStorage<boolean>();
  }
  return store[INTERNAL_PG_STORAGE];
}

/** Marks that this process ran a real Postgres query or opened a connection. */
export function markDbTouched(): void {
  (globalThis as unknown as GlobalStore)[DB_TOUCHED] = true;
}

/** Whether any real Postgres query or connection ran since the last reset. */
export function wasDbTouched(): boolean {
  return (globalThis as unknown as GlobalStore)[DB_TOUCHED] === true;
}

/** Clears the lazy DB-touch flag, so a unit-only test file can skip database cleanup. */
export function resetDbTouched(): void {
  (globalThis as unknown as GlobalStore)[DB_TOUCHED] = false;
}

/** Registers (or clears) a one-time lazy setup hook run before the first real Postgres call. */
export function registerLazyDbSetup(prepare: (() => Promise<void>) | undefined): void {
  (globalThis as unknown as GlobalStore)[DB_PREPARE_HOOK] = prepare;
}

/** Runs internal test-setup Postgres work without triggering touch tracking or lazy setup recursion. */
export function runAsInternalPgSetup<T>(fn: () => Promise<T>): Promise<T> {
  return getInternalPgStorage().run(true, fn);
}

// Every real query goes through a Pool or Client prototype, whether it comes from drizzle,
// a transaction, raw SQL, or a directly constructed pg client. Wrapping the prototypes marks
// every database use without false negatives and runs any registered lazy worker-DB setup
// before the first real Postgres connection.
type TouchedPgPrototype = {
  query: (this: object, ...args: unknown[]) => unknown;
  connect: (this: object, ...args: unknown[]) => unknown;
};

function isSubmittable(arg: unknown): boolean {
  return (
    typeof arg === 'object' && arg !== null && 'submit' in arg && typeof arg.submit === 'function'
  );
}

function wrapPgMethod(
  original: (this: object, ...args: unknown[]) => unknown
): (this: object, ...args: unknown[]) => unknown {
  return function (this: object, ...args: unknown[]) {
    if (getInternalPgStorage().getStore() === true) {
      return Reflect.apply(original, this, args);
    }
    const prepare = (globalThis as unknown as GlobalStore)[DB_PREPARE_HOOK];
    if (!prepare || isSubmittable(args[0])) {
      markDbTouched();
      return Reflect.apply(original, this, args);
    }
    const lastArg = args.length > 0 ? args[args.length - 1] : undefined;
    if (typeof lastArg === 'function') {
      const callback = lastArg as (error: unknown) => void;
      void prepare().then(
        () => {
          markDbTouched();
          Reflect.apply(original, this, args);
        },
        error => callback(error)
      );
      return undefined;
    }
    return prepare().then(() => {
      markDbTouched();
      return Reflect.apply(original, this, args);
    });
  };
}

function trackPgTouches(prototype: object): void {
  const tracked = prototype as unknown as { [key: symbol]: boolean | undefined };
  if (tracked[PG_TOUCH_TRACKED]) return;
  tracked[PG_TOUCH_TRACKED] = true;
  const target = prototype as unknown as TouchedPgPrototype;
  target.query = wrapPgMethod(target.query);
  target.connect = wrapPgMethod(target.connect);
}

trackPgTouches(pg.Pool.prototype);
trackPgTouches(pg.Client.prototype);

// Environment validation. A missing required variable fails at module load through
// `requireEnv`, and a malformed one fails through `requireIntegerEnv`, so every
// required-variable failure in this module happens at load with one `Error` and an
// explicit message naming the variable.
const POSTGRES_CONNECT_TIMEOUT = requireIntegerEnv(
  'POSTGRES_CONNECT_TIMEOUT',
  process.env.POSTGRES_CONNECT_TIMEOUT
);

// Opt-in debug logging prints parameterized SQL, never bound account or credential values.
const queryLogger =
  process.env.DEBUG_QUERY_LOGGING === 'true'
    ? { logQuery: (query: string) => console.log('Query:', query) }
    : false;

/** A required environment variable parsed once into the integer the module uses. */
export function requireIntegerEnv(name: string, value: string | undefined): number {
  const trimmed = requireEnv(name, value).trim();
  if (!/^[0-9]+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw new Error(
      `Invalid required environment variable ${name}: expected a non-negative integer number of milliseconds, received ${JSON.stringify(value)}`
    );
  }
  return Number(trimmed);
}

const IS_SCRIPT = process.env.IS_SCRIPT === 'true';

/**
 * Where the pools get their connection URLs. Scripts and processes outside a Vercel deployment
 * keep their eager environment pools, chosen at load as before. A deployed function's pools are
 * only shells at load: a Next bundle may load this module before `instrumentation.ts` runs
 * `register()`, so which names that read enrolls is unknowable at load and the source of each
 * URL is selected on first use instead (`primaryUrlOnFirstUse`, `readReplicaUrlFromSecrets`).
 * A database name the installed read does not enroll keeps its environment value; only an
 * enrolled name is read from STS. Collecting route modules during a build therefore needs no
 * DB credentials.
 */
const POSTGRES_URL_VARIABLE = selectedPostgresUrlVariable();
const environmentUrl = IS_SCRIPT || process.env.VERCEL !== '1' ? environmentPostgresUrl() : null;

function environmentPostgresUrl(): string {
  // Base url + test worker suffix (shared). It selects POSTGRES_URL_PRODUCTION or
  // POSTGRES_URL for the current mode and throws when that variable is unset, so
  // it owns the connection-URL contract; no pool below is built before it runs.
  const postgresUrl = computeDatabaseUrl();
  if (!IS_SCRIPT) return postgresUrl;
  // For scripts, we use a different connection string to avoid conflicts with the main app
  return requireEnv('POSTGRES_SCRIPT_URL', getEnvVariable('POSTGRES_SCRIPT_URL'));
}

const appName = IS_SCRIPT ? 'kilocode-script' : 'kilocode-web';

/**
 * The host the pools below connect to: the `POSTGRES_SCRIPT_URL` host when `IS_SCRIPT` is set,
 * the app's host otherwise. This is the same parse the pool uses, so the host is lowercase, and a
 * caller that names the target without handling the URL or its credentials cannot disagree with
 * the connection that is actually used.
 *
 * Only scripts and local tools call this, and they build their pools from the environment.
 * On the lazy path the environment host is still the answer while the installed read does
 * not enroll the database name; once it does, the URL is read on first use, so there is no
 * host to name synchronously and this throws instead.
 */
export function primaryDatabaseHost(): string {
  if (environmentUrl !== null) {
    return postgresConnectionTarget(environmentUrl).host;
  }
  if (serverSecretReadInstalled() && !serverSecretFromSts(POSTGRES_URL_VARIABLE)) {
    return postgresConnectionTarget(computeDatabaseUrl()).host;
  }
  throw new Error('primaryDatabaseHost() is unavailable when database URLs come from STS');
}

/**
 * Whether a region is on the US side. The root AGENTS.md section "Vercel Function Regions" is
 * the source of truth: functions run only in `fra1` and `sfo1`, and any other observed region is
 * a proxy or edge hop rather than the function, so only the SFO prefix can match.
 */
export function isUSRegion(region = VERCEL_REGION): boolean {
  if (!region) return false;
  return region.startsWith('sfo');
}

/**
 * The replicas `readDb` may read from, never empty: connection URLs on the environment path,
 * replica slots whose URL is read on first use on the STS path. `readDb` picks one per request
 * with `selectReplicaIndex`; a single entry needs no choice.
 */
function selectReplicas<T>({
  primary,
  nodeEnv,
  vercelRegion,
  usReplica,
  euReplicas,
}: {
  primary: T;
  nodeEnv: string | undefined;
  vercelRegion: string | undefined;
  usReplica: T | undefined;
  euReplicas: T[];
}): T[] {
  if (nodeEnv === 'development') return [primary];
  if (isUSRegion(vercelRegion)) return [usReplica || primary];
  if (euReplicas.length === 0) return [primary];
  return euReplicas;
}

export function selectReplicaUrls({
  primaryUrl,
  nodeEnv,
  vercelRegion,
  usReplicaUrl,
  euReplicaUrls,
}: {
  primaryUrl: string;
  nodeEnv: string | undefined;
  vercelRegion: string | undefined;
  usReplicaUrl: string | undefined;
  euReplicaUrls: string[];
}): string[] {
  return selectReplicas({
    primary: primaryUrl,
    nodeEnv,
    vercelRegion,
    usReplica: usReplicaUrl,
    euReplicas: euReplicaUrls,
  });
}

/**
 * The part of a client address that picks its replica: the /64 prefix of an IPv6 address,
 * which privacy extensions keep while rotating the rest, otherwise the address itself. An
 * IPv4-mapped address keys as its IPv4 address in every spelling; its /64 prefix is 0 for every
 * client.
 */
export function replicaAffinityKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const parsed = parseIPv6(dottedTailToHex(ip));
  if (parsed === null) return ip;
  if (parsed >> BigInt(32) === BigInt(0xffff)) {
    const v4 = Number(parsed & BigInt(0xffffffff));
    return [v4 >>> 24, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255].join('.');
  }
  return (parsed >> BigInt(64)).toString(16);
}

/** Rewrites an IPv6 address's dotted IPv4 tail as two hex groups, which `parseIPv6` accepts. */
function dottedTailToHex(ip: string): string {
  const tail = /:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!tail) return ip;
  const octets = tail.slice(1).map(Number);
  if (octets.some(octet => octet > 255)) return ip;
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  const groups = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  return `${ip.slice(0, tail.index)}:${groups}`;
}

/**
 * Which of `count` replicas serves a request. Replicas lag independently, so a user whose reads
 * alternate between them can see a row appear and then vanish. Hashing the client address sends
 * one address to the same replica from every instance; without an address, `fallbackIndex` (the
 * instance's own random pick) keeps at least each instance consistent.
 */
export function selectReplicaIndex(
  ip: string | null,
  count: number,
  fallbackIndex: number
): number {
  if (count <= 1) return 0;
  if (ip === null) return fallbackIndex;
  // FNV-1a: deterministic across instances, unlike Math.random.
  let hash = 0x811c9dc5;
  for (const char of replicaAffinityKey(ip)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  // FNV-1a's odd multiplier never changes the low bit, so `% 2` alone would only see the
  // parity of odd characters. The murmur3 finalizer mixes the high bits down.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return (hash >>> 0) % count;
}

const SYMBOL_FOR_REQ_CONTEXT = Symbol.for('@vercel/request-context');

/**
 * The current request's headers from the Vercel request context, or undefined outside a request
 * and outside Vercel. `readDb` picks a replica synchronously and Next's `headers()` is async.
 * `@vercel/functions` reads the same symbol in `getContext`, which it does not export, as do
 * Vercel's firewall and flags packages.
 */
function vercelRequestHeaders(): Record<string, string> | undefined {
  const fromSymbol: typeof globalThis & {
    [SYMBOL_FOR_REQ_CONTEXT]?: { get?: () => { headers?: Record<string, string> } | undefined };
  } = globalThis;
  return fromSymbol[SYMBOL_FOR_REQ_CONTEXT]?.get?.()?.headers;
}

/**
 * The client address in request headers. Same headers, in the same order, as
 * `callerAddressOrNull` in `apps/web`.
 */
function requestIp(headers: Record<string, string>): string | null {
  return (
    firstForwardedHop(headers['x-vercel-forwarded-for']) ?? firstForwardedHop(headers['x-real-ip'])
  );
}

function warnUnknownDisabledReplicas(unknownDisabled: string[]): void {
  if (unknownDisabled.length === 0) return;
  console.warn(
    `POSTGRES_REPLICAS_DISABLED names unknown replicas: ${JSON.stringify(unknownDisabled)}; ` +
      `valid names: ${KNOWN_READ_REPLICA_NAMES.join(', ')}`
  );
}

function warnSkippedReplica(name: string, error: unknown): void {
  // Parse errors can contain credentials. Only the fixed TLS policy message is safe to log.
  const reason = error instanceof DatabaseTlsPolicyError ? error.message : 'its URL is invalid';
  console.warn(`Skipping read replica ${name}: ${reason}`);
}

/**
 * Get the read replica URLs based on deployment region, on the environment path.
 * - US deployments use the US replica (POSTGRES_REPLICA_US_URL) for lower latency
 * - EU deployments use every enabled EU replica to split read traffic, picking one per request
 *   by client address
 * - Replicas listed in POSTGRES_REPLICAS_DISABLED are skipped (see read-replicas.ts)
 * - Replicas whose URL does not parse are skipped, so one bad optional URL cannot stop the
 *   module from loading now that every EU replica gets a pool
 * - Falls back to primary if no enabled replica is configured for the region
 */
function getReplicaUrls(primaryUrl: string): string[] {
  const inventory = readReplicaInventory();
  warnUnknownDisabledReplicas(inventory.unknownDisabled);
  const enabled = inventory.enabled.filter(replica => {
    try {
      getDatabaseClientConfig(replica.url);
      return true;
    } catch (error) {
      warnSkippedReplica(replica.name, error);
      return false;
    }
  });
  return selectReplicas({
    primary: primaryUrl,
    nodeEnv: NODE_ENV,
    vercelRegion: VERCEL_REGION,
    usReplica: enabled.find(replica => replica.side === 'us')?.url,
    euReplicas: enabled.filter(replica => replica.side === 'eu').map(replica => replica.url),
  });
}

// 48h of production pool metrics show most instances use 2-5 connections with zero
// waiting, but the aggregate across ~2,200 concurrent Vercel instances exhausts
// Supabase's ~500 connection limit (466 idle connections observed from kilocode-backend).
// Revisit after the microdollar_usage query performance work lands.
const max = 10;

const idleTimeoutMillis = 5_000;

const sharedPoolConfig: Partial<pg.PoolConfig> = {
  max,
  connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT,
  idleTimeoutMillis,
};

type PoolKind = 'primary' | 'replica' | 'tagged-writer' | 'checkout-lock' | 'seat-update-lock';

// A total table over every pool kind, so adding a new kind fails to compile
// until someone decides whether its death should end the instance.
const EXIT_ON_POOL_ERROR: Record<PoolKind, boolean> = {
  primary: true,
  replica: false,
  'tagged-writer': false,
  'checkout-lock': false,
  'seat-update-lock': false,
};

// Primary pool - writes go here; script runs (IS_SCRIPT) connect to POSTGRES_SCRIPT_URL
const primaryPoolConfig = { ...sharedPoolConfig, application_name: appName };

// pg pools open connections on demand. Queued Enkrypt and Exa share two dedicated
// connections per runtime, preserving their existing combined two-write ceiling.
// Co-location raises the primary connection envelope from 10 to 12 (plus replicas);
// N runtimes may add up to 2N connections. This does not isolate PostgreSQL row locks.
const taggedWriterPoolConfig = {
  ...sharedPoolConfig,
  max: 2,
  application_name: `${appName}-tagged-writer`,
};

// Replica pools - US replica in US regions; in EU regions one pool per configured
// EU replica, with the primary only as fallback. Each pool keeps the full `max`,
// because a request reads from one replica only and needs the capacity it had
// before.
const replicaPoolConfig = { ...sharedPoolConfig, application_name: `${appName}-replica` };

// Session-level advisory locks held across the Stripe calls of a checkout would otherwise
// occupy primary-pool connections: slow checkouts could exhaust the pool before their own
// queries and commit transactions ran. This auxiliary pool keeps those connections off the
// primary pool; it opens connections only while a checkout runs and closes idle ones.
// Checkout is a low-concurrency path, so the pool is capped at two connections like the
// tagged-writer pool: the aggregate across ~2,200 Vercel instances must stay within
// Supabase's ~500 connection ceiling, and additional concurrent checkouts queue for a
// connection (up to `POSTGRES_CONNECT_TIMEOUT`) instead of multiplying that envelope.
const checkoutLockPoolConfig = {
  ...sharedPoolConfig,
  max: 2,
  application_name: `${appName}-checkout-lock`,
};

// Session-level advisory locks held across the Stripe calls of an organization seat update
// would otherwise occupy primary-pool connections. Like the checkout lock pool, this auxiliary
// pool keeps those connections off the primary pool, opens them only while a seat update runs,
// and caps at two connections so seat updates stay within the same connection envelope.
const seatUpdateLockPoolConfig = {
  ...sharedPoolConfig,
  max: 2,
  application_name: `${appName}-seat-update-lock`,
};

/**
 * Whether an idle-client pool error should terminate the process. Pure and
 * exported so it can be unit-tested without a database, like `selectReplicaUrls`
 * above and `classifyReplicaRow` in replication-health.ts.
 *
 * A dead *primary* pool means the process cannot serve traffic, so it exits and
 * lets the platform replace the instance.
 *
 * A dead *replica* pool does not, so its listener only logs and then calls this
 * predicate, which answers false. The replica is a read-path optimisation and
 * `selectReplicaUrls` already treats a missing replica as "use the primary".
 * Exiting here escalated a replica-only outage into whole-instance
 * termination: when both EU replicas refused connections on 2026-08-12 this
 * handler fired 107 times in under an hour, killing instances whose primary was
 * healthy the entire time and taking writes and primary reads down with them.
 * Reads aimed at a broken replica now fail per-request instead.
 *
 * A dead *tagged-writer* pool does not either. That auxiliary pool carries the
 * queued Enkrypt and Exa usage recording, a bounded two-connection write path
 * separate from the LLM pool. A dead tagged pool fails those recordings per
 * request while the instance keeps serving everything else, so terminating the
 * whole instance would repeat the replica escalation described above: a
 * write-only blip becomes a whole-instance outage.
 *
 * A dead *checkout-lock* pool does not either. Checkouts fail per request while the
 * primary pool and the rest of the instance keep serving traffic.
 *
 * A dead *seat-update-lock* pool does not either. Seat updates fail per request while the
 * primary pool and the rest of the instance keep serving traffic.
 *
 * In test mode nothing exits: `pool.end()` during cleanup emits idle-client
 * errors, and a listener must stay attached so Node does not treat the emit as
 * an unhandled throw.
 */
export function shouldExitOnPoolError(poolKind: PoolKind, nodeEnv = process.env.NODE_ENV): boolean {
  if (nodeEnv === 'test') return false;
  return EXIT_ON_POOL_ERROR[poolKind];
}

// The idle-client error listener of each pool kind, attached to every pool once it exists.
const POOL_ERROR_LISTENERS: Record<PoolKind, (error: Error) => void> = {
  primary: error => {
    logPoolError('primary', error);
    if (shouldExitOnPoolError('primary')) {
      process.exit(-1);
    }
  },
  replica: error => {
    logPoolError('replica', error);
    if (shouldExitOnPoolError('replica')) {
      process.exit(-1);
    }
  },
  'tagged-writer': error => {
    logPoolError('tagged-writer', error);
    if (shouldExitOnPoolError('tagged-writer')) {
      process.exit(-1);
    }
  },
  'checkout-lock': error => {
    logPoolError('checkout-lock', error);
    if (shouldExitOnPoolError('checkout-lock')) {
      process.exit(-1);
    }
  },
  'seat-update-lock': error => {
    logPoolError('seat-update-lock', error);
    if (shouldExitOnPoolError('seat-update-lock')) {
      process.exit(-1);
    }
  },
};

/** The connections this module exports, built from the environment or read from STS. */
type Databases = {
  pool: pg.Pool;
  taggedWriterPool: pg.Pool;
  checkoutLockPool: pg.Pool;
  seatUpdateLockPool: pg.Pool;
  db: DrizzleClient['db'];
  taggedWriterDb: DrizzleClient['db'];
  readDb: DrizzleClient['db'];
  usesSeparateReplica: boolean;
  primaryWriteHost: () => Promise<string>;
  /** The pools that exist now, each once, for `closeAllDrizzleConnections`. */
  openPools: () => pg.Pool[];
};

/**
 * The eager pools, from the environment at module load: a missing POSTGRES_URL has already
 * failed in `computeDatabaseUrl`.
 */
function environmentDatabases(postgresUrl: string): Databases {
  const primary = createDrizzleClient({
    connectionString: postgresUrl,
    poolConfig: primaryPoolConfig,
    logger: queryLogger,
    onPoolError: POOL_ERROR_LISTENERS.primary,
  });
  const taggedWriter = createDrizzleClient({
    connectionString: postgresUrl,
    poolConfig: taggedWriterPoolConfig,
    logger: queryLogger,
    onPoolError: POOL_ERROR_LISTENERS['tagged-writer'],
  });
  const checkoutLock = createDrizzleClient({
    connectionString: postgresUrl,
    poolConfig: checkoutLockPoolConfig,
    logger: queryLogger,
    onPoolError: POOL_ERROR_LISTENERS['checkout-lock'],
  });
  const seatUpdateLock = createDrizzleClient({
    connectionString: postgresUrl,
    poolConfig: seatUpdateLockPoolConfig,
    logger: queryLogger,
    onPoolError: POOL_ERROR_LISTENERS['seat-update-lock'],
  });

  const replicaUrls = getReplicaUrls(postgresUrl);
  const usesSeparateReplica = replicaUrls[0] !== postgresUrl;
  const replicas = usesSeparateReplica
    ? replicaUrls.map(connectionString =>
        createDrizzleClient({
          connectionString,
          poolConfig: replicaPoolConfig,
          logger: queryLogger,
          onPoolError: POOL_ERROR_LISTENERS.replica,
        })
      )
    : [primary];
  const replicaPools = usesSeparateReplica ? replicas.map(replica => replica.pool) : [];
  const pools = [
    primary.pool,
    taggedWriter.pool,
    checkoutLock.pool,
    seatUpdateLock.pool,
    ...replicaPools,
  ];

  // Attach pools to ensure idle connections close before suspension
  // Skip in test environment as it interferes with Jest's cleanup
  if (process.env.NODE_ENV !== 'test') {
    for (const databasePool of pools) {
      attachDatabasePool(databasePool);
    }
  }
  return {
    pool: primary.pool,
    taggedWriterPool: taggedWriter.pool,
    checkoutLockPool: checkoutLock.pool,
    seatUpdateLockPool: seatUpdateLock.pool,
    db: primary.db,
    taggedWriterDb: taggedWriter.db,
    readDb: createReadDb(replicas.map(replica => replica.db)),
    usesSeparateReplica,
    primaryWriteHost: async () => postgresConnectionTarget(postgresUrl).host,
    openPools: () => pools,
  };
}

/** A pool that exists once its connection URL has been read, and the database over it. */
type LazyDatabase = {
  pool: pg.Pool;
  db: DrizzleClient['db'];
  /** The real pool, built on the first call. */
  ready: () => Promise<pg.Pool>;
  /** The real pool, or null before it is built. */
  built: () => pg.Pool | null;
};

/**
 * A `pg.Pool` stand-in whose real pool `build` creates on first use. drizzle-orm's
 * node-postgres session calls only `query` and `connect` (promise forms) on its client and
 * detects a pool, which a transaction checks one connection out of, with `instanceof Pool`. The
 * stand-in is a proxy of an idle pool that is never used to connect, so it passes that check,
 * and that idle pool answers the synchronous reads (`options`, the gauges) until the real pool
 * exists; from then on every read goes to the real pool. The first use assigns the shared build
 * before any read starts, so concurrent cold requests share it; a failed build is forgotten so
 * the next use retries, and the built pool serves the process from then on with no further
 * secret read.
 */
function lazyDatabase(
  poolConfig: Partial<pg.PoolConfig>,
  build: () => Promise<pg.Pool>
): LazyDatabase {
  const idle = new pg.Pool(poolConfig);
  // The stand-in is never used to connect, but a pool must always carry a listener so an
  // emitted `error` event can never become an uncaught exception.
  idle.on('error', error => logPoolError('database', error));
  // A database credential change requires a redeploy, just as it does with environment pools.
  let built: pg.Pool | null = null;
  let building: Promise<pg.Pool> | null = null;
  const ready = (): Promise<pg.Pool> => {
    if (built) return Promise.resolve(built);
    // `Promise.resolve().then` keeps `build` behind the `building` assignment: no read starts
    // before the guard every concurrent caller shares exists.
    building ??= Promise.resolve()
      .then(build)
      .then(
        opened => {
          built = opened;
          building = null;
          return opened;
        },
        (error: unknown) => {
          building = null;
          throw error;
        }
      );
    return building;
  };
  // Hot path once built: go straight to the real pool without a `ready()` promise.
  const query = (...args: unknown[]): Promise<unknown> => {
    if (built) {
      return Reflect.apply(
        Reflect.get(built, 'query') as (...a: unknown[]) => Promise<unknown>,
        built,
        args
      );
    }
    return ready().then(target =>
      Reflect.apply(Reflect.get(target, 'query') as (...a: unknown[]) => unknown, target, args)
    );
  };
  const connect = (): Promise<pg.PoolClient> =>
    built ? built.connect() : ready().then(target => target.connect());
  const end = async (): Promise<void> => {
    await built?.end();
  };
  const pool = new Proxy(idle, {
    get(target, property) {
      if (property === 'query') return query;
      if (property === 'connect') return connect;
      if (property === 'end') return end;
      const source = built ?? target;
      const value: unknown = Reflect.get(source, property, source);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      return method.bind(source);
    },
  });
  const db = drizzle(pool, { schema, logger: queryLogger });
  return { pool, db, ready, built: () => built };
}

/** A real pool for `url`, with the listeners the environment pools get. */
function openPool(kind: PoolKind, url: string, poolConfig: Partial<pg.PoolConfig>): pg.Pool {
  let client: DrizzleClient;
  try {
    client = createDrizzleClient({
      connectionString: url,
      poolConfig,
      logger: queryLogger,
      onPoolError: POOL_ERROR_LISTENERS[kind],
    });
  } catch (error) {
    if (error instanceof DatabaseTlsPolicyError) throw error;
    // The parse error can carry the URL, which holds the password, so only the pool kind is named.
    throw new Error(`The ${kind} database URL is invalid`);
  }
  if (process.env.NODE_ENV !== 'test') {
    attachDatabasePool(client.pool);
  }
  return client.pool;
}

/**
 * The primary URL, selected on first use when the instrumentation's read is in place. A name
 * the read does not enroll keeps the environment value, whatever the selector says; an
 * enrolled name is read from STS and a failed read rejects instead of returning the
 * environment value. With no read installed, enrollment is unknowable, so this fails closed
 * — except at build time, which installs nothing by design (it has no request identity to
 * read with) and keeps the environment value in a process that never serves a request.
 */
async function primaryUrlOnFirstUse(): Promise<string> {
  if (!serverSecretReadInstalled()) {
    if (process.env.NEXT_PHASE === 'phase-production-build') return computeDatabaseUrl();
    throw new Error(
      'The server secret read is not installed, so the database URL source cannot be selected'
    );
  }
  const url = await readServerSecret(POSTGRES_URL_VARIABLE);
  return computeDatabaseUrl(url);
}

async function replicaPoolFromSecrets(
  slot: ReadReplicaSlot,
  primary: LazyDatabase
): Promise<pg.Pool> {
  // Only an unconfigured environment value can fall back to the primary. A missing enrolled
  // name rejects instead of directing a read to a pool with a different credential.
  const url = await readReplicaUrlFromSecrets(slot);
  if (!url) return primary.ready();
  try {
    return openPool('replica', url, replicaPoolConfig);
  } catch (error) {
    warnSkippedReplica(slot.name, error);
    return primary.ready();
  }
}

/**
 * One EU slot's resolution. `failed` keeps the read error so a selected missing slot reports
 * it rather than reaching the primary; a later use retries a failed slot.
 */
type EuReplicaSlotState =
  | { status: 'unresolved' }
  | { status: 'replica'; pool: pg.Pool }
  | { status: 'unconfigured' }
  | { status: 'failed'; error: unknown };

/**
 * The EU replica slots, resolved together on first use so every slot's share of the per-request
 * affinity lands on a usable EU replica: a slot whose URL is unset, disabled or invalid reuses
 * another usable slot's pool, matching the environment path, where such a slot never enters
 * the list at all. The primary serves only when the whole eligible set is genuinely
 * unconfigured; if any eligible slot's read failed, that error is returned instead. One
 * admission per process creates each pool once, and the first read assigns the guard before
 * any read starts, so concurrent cold requests share it.
 */
function euReplicaGroup(
  slots: readonly ReadReplicaSlot[],
  primary: LazyDatabase
): { poolFor: (index: number) => Promise<pg.Pool> } {
  const states: EuReplicaSlotState[] = slots.map(() => ({ status: 'unresolved' }));
  let pending: Promise<void> | null = null;

  const settle = async (index: number): Promise<void> => {
    const slot = slots[index];
    if (!slot) return;
    try {
      const url = await readReplicaUrlFromSecrets(slot);
      if (!url) {
        states[index] = { status: 'unconfigured' };
        return;
      }
      let replicaPool: pg.Pool;
      try {
        replicaPool = openPool('replica', url, replicaPoolConfig);
      } catch (error) {
        warnSkippedReplica(slot.name, error);
        states[index] = { status: 'unconfigured' };
        return;
      }
      states[index] = { status: 'replica', pool: replicaPool };
    } catch (error) {
      states[index] = { status: 'failed', error };
    }
  };

  const ready = (): Promise<void> => {
    const pendingSlots = slots
      .map((_slot, index) => index)
      .filter(index => {
        const state = states[index];
        return state?.status === 'unresolved' || state?.status === 'failed';
      });
    if (pendingSlots.length === 0) return Promise.resolve();
    // `Promise.resolve().then` keeps the reads behind the `pending` assignment: no read starts
    // before the guard every concurrent caller shares exists.
    pending ??= Promise.resolve()
      .then(() => Promise.all(pendingSlots.map(index => settle(index))))
      .then(
        () => {
          pending = null;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        }
      );
    return pending;
  };

  return {
    poolFor: async (index: number): Promise<pg.Pool> => {
      await ready();
      const state = states[index];
      if (state?.status === 'replica') return state.pool;
      if (state?.status === 'failed') throw state.error;

      // A selected slot with no URL of its own reuses a usable sibling.
      const usable = states.find(
        (candidate): candidate is { status: 'replica'; pool: pg.Pool } =>
          candidate.status === 'replica'
      );
      if (usable) return usable.pool;
      // No usable sibling: a failed read is never "unconfigured", so report it, not the primary.
      const failure = states.find(
        (candidate): candidate is { status: 'failed'; error: unknown } =>
          candidate.status === 'failed'
      );
      if (failure) throw failure.error;
      // Every eligible slot is genuinely unconfigured: read from the primary, as before.
      return primary.ready();
    },
  };
}

/**
 * The lazy pools for a deployed app. Nothing is read at load: each pool selects its URL on the
 * first query that needs it, inside a request, where an enrolled name can be read with the
 * function's identity and an unenrolled one still answers from the environment. The region,
 * NODE_ENV and POSTGRES_REPLICAS_DISABLED are not secrets, so the replica slots are chosen here
 * as the environment path chooses its replica URLs, and a disabled or out-of-region replica's
 * URL is never read. EU slots resolve together (`euReplicaGroup`).
 */
function secretDatabases(): Databases {
  // The primary, tagged-writer, checkout-lock and seat-update-lock pools share one URL
  // selection; a failed one is forgotten.
  let primaryUrl: Promise<string> | null = null;
  const sharedPrimaryUrl = (): Promise<string> => {
    primaryUrl ??= primaryUrlOnFirstUse().then(
      url => url,
      (error: unknown) => {
        primaryUrl = null;
        throw error;
      }
    );
    return primaryUrl;
  };
  const primary = lazyDatabase(primaryPoolConfig, async () =>
    openPool('primary', await sharedPrimaryUrl(), primaryPoolConfig)
  );
  const taggedWriter = lazyDatabase(taggedWriterPoolConfig, async () =>
    openPool('tagged-writer', await sharedPrimaryUrl(), taggedWriterPoolConfig)
  );
  const checkoutLock = lazyDatabase(checkoutLockPoolConfig, async () =>
    openPool('checkout-lock', await sharedPrimaryUrl(), checkoutLockPoolConfig)
  );
  const seatUpdateLock = lazyDatabase(seatUpdateLockPoolConfig, async () =>
    openPool('seat-update-lock', await sharedPrimaryUrl(), seatUpdateLockPoolConfig)
  );

  const slots = readReplicaSlots();
  warnUnknownDisabledReplicas(slots.unknownDisabled);
  const euSlots = slots.enabled.filter(slot => slot.side === 'eu');
  const euGroup = euReplicaGroup(euSlots, primary);
  const replicas = selectReplicas<ReadReplicaSlot | null>({
    primary: null,
    nodeEnv: NODE_ENV,
    vercelRegion: VERCEL_REGION,
    usReplica: slots.enabled.find(slot => slot.side === 'us'),
    euReplicas: euSlots,
  }).map(slot => {
    if (slot === null) return primary;
    if (slot.side === 'us') {
      return lazyDatabase(replicaPoolConfig, () => replicaPoolFromSecrets(slot, primary));
    }
    const index = euSlots.indexOf(slot);
    return lazyDatabase(replicaPoolConfig, () => euGroup.poolFor(index));
  });
  const lazyDatabases = [primary, taggedWriter, checkoutLock, seatUpdateLock, ...replicas];

  return {
    pool: primary.pool,
    taggedWriterPool: taggedWriter.pool,
    checkoutLockPool: checkoutLock.pool,
    seatUpdateLockPool: seatUpdateLock.pool,
    db: primary.db,
    taggedWriterDb: taggedWriter.db,
    readDb: createReadDb(replicas.map(replica => replica.db)),
    primaryWriteHost: async () => postgresConnectionTarget(await sharedPrimaryUrl()).host,
    // Slot-based on this path: whether a slot's URL matches the primary's is known only on use.
    usesSeparateReplica: replicas.some(replica => replica !== primary),
    // A replica slot that fell back shares the primary's pool, so each pool is listed once.
    openPools: () => [
      ...new Set(
        lazyDatabases
          .map(database => database.built())
          .filter((databasePool): databasePool is pg.Pool => databasePool !== null)
      ),
    ],
  };
}

const databases =
  environmentUrl === null ? secretDatabases() : environmentDatabases(environmentUrl);

/** Host selected by the primary writer, including the lazy STS database configuration. */
export const primaryDatabaseWriteHost = databases.primaryWriteHost;

/**
 * The primary pool. On the lazy path this is a stand-in until the first query builds the real
 * pool: its gauges read 0 and its `options` are the pool settings until then.
 */
export const pool = databases.pool;
export const taggedWriterPool = databases.taggedWriterPool;
export const taggedWriterDb = databases.taggedWriterDb;
/**
 * The session advisory lock for Kilo Pass checkout. Kept apart from `pool` so holding a
 * lock across external Stripe calls cannot occupy the primary pool's connections.
 */
export const checkoutLockPool = databases.checkoutLockPool;
/**
 * The session advisory lock for organization Stripe seat updates. Kept apart from `pool` so
 * holding a lock across external Stripe calls cannot occupy the primary pool's connections.
 */
export const seatUpdateLockPool = databases.seatUpdateLockPool;
export const usesSeparateReplica = databases.usesSeparateReplica;

// Pool observability is handled centrally by /api/cron/db-pool-metrics,
// which scrapes PgBouncer metrics from the Supabase Prometheus endpoint
// for all databases (primary + replicas) every minute.

/**
 * Primary database instance - use for all writes (INSERT, UPDATE, DELETE)
 * and for reads that require strong consistency (read-after-write).
 *
 * Connects to the primary connection string, or POSTGRES_SCRIPT_URL for script runs.
 */
const primaryDb = databases.db;

/**
 * Read replica database instance - use for read-only queries that can
 * tolerate slight replication lag (typically <100ms).
 *
 * In US regions, this connects to the US replica for lower latency.
 * In EU regions, this splits read traffic off the primary across the EU replicas. Each query
 * builder, relational query, or transaction is bound when it is created to the replica
 * `selectReplicaIndex` picks for the current request.
 * Falls back to the primary if no replica URL is configured for the region.
 */
export const readDb = databases.readDb;

export function createReadDb(dbs: DrizzleDatabase[]): DrizzleDatabase {
  const [first] = dbs;
  if (!first) throw new Error('readDb needs at least one database');
  if (dbs.length === 1) return first;
  const fallbackIndex = Math.floor(Math.random() * dbs.length);
  // Vercel keeps one headers object per request, so each request hashes its address once.
  const indexByHeaders = new WeakMap<object, number>();
  const currentDb = () => {
    const headers = vercelRequestHeaders();
    if (!headers) return dbs[fallbackIndex] ?? first;
    let index = indexByHeaders.get(headers);
    if (index === undefined) {
      index = selectReplicaIndex(requestIp(headers), dbs.length, fallbackIndex);
      indexByHeaders.set(headers, index);
    }
    return dbs[index] ?? first;
  };
  // One stable object, so callers that key on `readDb` (the model-stats cache) still see one client.
  return new Proxy(first, {
    get(_target, property) {
      const target = currentDb();
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      return method.bind(target);
    },
  });
}

/**
 * Alias of `primaryDb`; use `readDb` for lag-tolerant read-heavy queries.
 */
export const db = primaryDb;

/**
 * A database connection: `db`, or `readDb` when a separate replica is configured. Both come from
 * the same client factory, so they share one type, and `DrizzleTransaction` is the narrower
 * connection a transaction hands to its callback.
 */
export type DrizzleDatabase = typeof db;

/**
 * The connection a helper accepts: the primary database, or a transaction when
 * the caller already holds one.
 */
export type DrizzleConnection = typeof db | DrizzleTransaction;

export { sql } from 'drizzle-orm';

// Helper for automatically updating the deleted_at column with database server time
export const auto_deleted_at = { deleted_at: drizzleSql`now()` };

// Test cleanup functions
// NOTE: With this simplified setup, the connection is created eagerly and not reset.
// Tests should not rely on closing and reopening the connection within the same process.

/**
 * Ends all pool connections. Error listeners stay attached because pg-pool
 * can emit idle-client errors after end() returns (client.end() runs async).
 * Removing listeners before those late emits causes unhandled exceptions.
 * An EventEmitter listener does not keep the event loop alive, so keeping
 * the listener does not block process exit.
 */
export async function closeAllDrizzleConnections(): Promise<void> {
  for (const databasePool of databases.openPools()) {
    await databasePool.end();
  }
}

export type DrizzleTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Application tables that are not partitions; a partitioned root covers its partitions.
const cleanupRoots = drizzleSql`
  roots AS (
    SELECT c.oid, c.relname, n.nspname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'web_uts_authority', 'web_uts_import')
      AND c.relkind IN ('r', 'p')
      AND c.relname <> 'migrations'
      AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid)
  )
`;

/** Tables `cleanupDbForTest` restores a seed row to, so their heaps keep that row's pages. */
export const SEEDED_CLEANUP_TABLES = ['legacy_device_auth_issuance'] as const;

const VACUUM_TRUNCATE_ATTEMPTS = 50;
const VACUUM_TRUNCATE_RETRY_MS = 25;
// Bound total truncation retries well below Jest's 5s default hook timeout so a background reader
// (such as Postgres autovacuum) cannot turn this best-effort shrink into a hook timeout.
const VACUUM_TRUNCATE_BUDGET_MS = 1_500;

export type CleanupVacuumAttempt = {
  /** Zero-based attempt number; the first VACUUM is attempt 0. */
  attempt: number;
  /** The emptied relations whose heap, or whose leaf partitions, still had pages. */
  untruncated: readonly string[];
};

/**
 * The emptied relations that still hold pages once this attempt finished, in the same
 * qualified-name form. A partitioned table has no pages of its own: its leaves hold every row, so
 * each requested relation is followed through `pg_inherits` to the physical heaps.
 */
async function untruncatedHeaps(tables: readonly string[]): Promise<string[]> {
  const { rows } = await primaryDb.execute<{ name: string }>(drizzleSql`
    WITH RECURSIVE requested AS (
      SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE format('%I.%I', n.nspname, c.relname) = ANY(ARRAY[${drizzleSql.join(
        tables.map(name => drizzleSql`${name}`),
        drizzleSql`, `
      )}]::text[])
    ), descendants AS (
      SELECT requested.oid AS root, requested.oid AS relation FROM requested
      UNION ALL
      SELECT descendants.root, inherits.inhrelid
      FROM descendants
      JOIN pg_inherits inherits ON inherits.inhparent = descendants.relation
    )
    SELECT DISTINCT requested.name
    FROM requested
    JOIN descendants ON descendants.root = requested.oid
    JOIN pg_class c ON c.oid = descendants.relation
    WHERE c.relkind = 'r' AND pg_relation_size(c.oid) > 0
    ORDER BY requested.name
  `);
  return rows.map(row => row.name);
}

/**
 * VACUUM truncates an emptied heap only while no transaction can still see the rows the cleanup
 * deleted: a snapshot taken before that DELETE keeps every page until it ends. A test database
 * can have such a reader, which is why a single pass left pages behind intermittently, so retry
 * while it finishes.
 */
async function vacuumEmptyHeaps(
  tables: readonly string[],
  onVacuumAttempt?: (attempt: CleanupVacuumAttempt) => void | Promise<void>
): Promise<void> {
  if (tables.length === 0) return;
  // CI Postgres is ephemeral. One pass truncates every heap a normal cleanup emptied, while
  // retrying for up to 1.5s when a reader pins a snapshot only spends hook time across hundreds
  // of files. Pages left behind are harmless: the next cleanup selects tables by
  // pg_relation_size, never by emptiness alone. Passing onVacuumAttempt opts into the retries.
  if (process.env.CI === 'true' && onVacuumAttempt === undefined) {
    await primaryDb.execute(drizzleSql.raw(`VACUUM ${tables.join(', ')}`));
    return;
  }
  // The seeded tables keep a restored row, so their pages are expected and cannot reach zero.
  const seeded = new Set(SEEDED_CLEANUP_TABLES.map(name => `public.${name}`));
  const deadline = Date.now() + VACUUM_TRUNCATE_BUDGET_MS;
  let pending = [...tables];
  for (let attempt = 0; attempt < VACUUM_TRUNCATE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      if (attempt > 1 && Date.now() >= deadline) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, VACUUM_TRUNCATE_RETRY_MS);
      await promise;
    }
    await primaryDb.execute(drizzleSql.raw(`VACUUM ${pending.join(', ')}`));
    pending = (await untruncatedHeaps(pending)).filter(name => !seeded.has(name));
    await onVacuumAttempt?.({ attempt, untruncated: pending });
    if (pending.length === 0) return;
  }
}

/**
 * Leaves the database as `TRUNCATE <every application table> RESTART IDENTITY CASCADE`
 * would: every application table and partition empty, every owned identity/serial sequence
 * restarted. Sequence restarts roll back with the deletes if cleanup fails.
 * Migration-seeded runtime controls are restored to their initial state.
 * TRUNCATE recreates the files of all ~250 tables and their indexes on every
 * call; this only deletes from tables whose heap has pages. A table without
 * pages holds no tuples, so the set never misses rows.
 * Like TRUNCATE RESTART IDENTITY, sequence restarts wait for transactions using
 * those sequences to finish. Each Jest worker has its own database.
 *
 * `session_replication_role = replica` skips FK checks and ON DELETE actions,
 * which is safe because every table holding rows is emptied in the same
 * transaction. It needs a superuser, as the test and dev Postgres roles are.
 */
export async function cleanupDbForTest({
  onVacuumAttempt,
}: {
  /**
   * Observes each truncation attempt. A reader that holds an older snapshot can release it here,
   * so the retry path runs without a timing race.
   */
  onVacuumAttempt?: (attempt: CleanupVacuumAttempt) => void | Promise<void>;
} = {}): Promise<void> {
  // Use primary for test cleanup to ensure consistency
  const emptied = await primaryDb.transaction(async tx => {
    const { rows: roots } = await tx.execute<{ name: string }>(drizzleSql`
      WITH ${cleanupRoots}
      SELECT format('%I.%I', nspname, relname) AS name FROM roots ORDER BY nspname, relname
    `);
    if (roots.length === 0) return [];
    // Blocks writers on every table until commit, as TRUNCATE's lock did, so the
    // set below cannot go stale. A fixed order keeps concurrent cleanups from
    // deadlocking.
    await tx.execute(
      drizzleSql.raw(
        `LOCK TABLE ${roots.map(root => root.name).join(', ')} IN SHARE ROW EXCLUSIVE MODE`
      )
    );

    const { rows } = await tx.execute<{ kind: 'table' | 'sequence'; sql: string }>(drizzleSql`
      WITH RECURSIVE ${cleanupRoots},
      tree AS (
        SELECT oid AS root, oid AS rel FROM roots
        UNION ALL
        SELECT tree.root, i.inhrelid FROM tree JOIN pg_inherits i ON i.inhparent = tree.rel
      ),
      -- Materialized so pg_sequence_last_value only ever sees sequence OIDs.
      owned AS MATERIALIZED (
        SELECT s.seqrelid
        FROM tree
        JOIN pg_depend d
          ON d.refclassid = 'pg_class'::regclass
          AND d.refobjid = tree.rel
          AND d.classid = 'pg_class'::regclass
          AND d.deptype IN ('a', 'i')
        JOIN pg_sequence s ON s.seqrelid = d.objid
      )
      SELECT 'table' AS kind, format('%I.%I', roots.nspname, roots.relname) AS sql
      FROM roots
      JOIN tree ON tree.root = roots.oid
      GROUP BY roots.oid, roots.nspname, roots.relname
      HAVING bool_or(pg_relation_size(tree.rel) > 0)
      UNION ALL
      SELECT 'sequence', format('ALTER SEQUENCE %s RESTART', seqrelid::regclass)
      FROM owned
      WHERE pg_sequence_last_value(seqrelid) IS NOT NULL
    `);
    const tables = rows.filter(row => row.kind === 'table').map(row => row.sql);
    const sequenceResets = rows.filter(row => row.kind === 'sequence').map(row => row.sql);

    const statements: string[] = [];
    if (tables.length > 0) {
      statements.push(
        'SET LOCAL session_replication_role = replica',
        ...tables.map(table => `DELETE FROM ${table}`)
      );
    }
    statements.push(...sequenceResets);
    if (statements.length > 0) await tx.execute(drizzleSql.raw(statements.join(';\n')));
    await tx.insert(schema.legacy_device_auth_issuance).values({ id: 1, retired: false });
    return tables;
  });

  // Shrinks the emptied heaps back to zero pages, as TRUNCATE leaves them, so the
  // next file inserts into a fresh heap and the next cleanup skips these tables.
  await vacuumEmptyHeaps(emptied, onVacuumAttempt);
}
