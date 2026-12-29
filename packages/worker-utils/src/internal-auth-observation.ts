/**
 * Item 9 of the secrets design (section 9.4) for internal shared secrets, observe-only. Every
 * internal receiver that can admit a legacy shared secret reports what authenticated here so Axiom
 * can count, per receiver, route, caller and minute, how much still arrives through a shared secret
 * and how much already arrives through an STS token. It never changes a verdict: a refused request
 * writes nothing, and a thrown error is dropped.
 *
 * The line carries labels chosen here, never a credential: no secret, no header value as sent, no
 * request path, no address and no claim value beyond the fixed caller label. The caller label is
 * unauthenticated by construction (any holder of a shared secret can send any header), so it is
 * accepted only from a fixed list; anything else is `unknown`.
 *
 * A minute is aggregated, not a request: a bucket is (receiver, route, auth, caller) inside one
 * minute, and its first request writes one line with `count: 1` immediately. Later requests of that
 * minute only grow the bucket, and the rest of its count is written on the next observation after
 * the minute has turned, which a quiet instance may never make. The immediate line exists because
 * an isolate can shut down between requests and a lazily flushed bucket would vanish with it: a
 * legacy request that must never be lost is therefore visible the moment it happened, and only the
 * remainder of a busy minute can be lost. Lines of one bucket may appear more than once in a
 * minute; count with `sum(count)`, never `count()`.
 *
 * On unless `INTERNAL_AUTH_OBSERVATION_ENABLED` is exactly `false`, so the counter needs no
 * configuration change on any receiver. Vercel functions read it from `process.env`; Workers read
 * the same variable there, because `nodejs_compat` fills `process.env` from vars and secrets for
 * compatibility dates from 2025-04-01.
 */
import { INTERNAL_AUTH_ANALYTICS_DATASET } from '@kilocode/sts-contracts';

export const INTERNAL_AUTH_OBSERVATION_EVENT = 'kilo_internal_auth';
/** The one way to stop the lines: exactly `false`. Everything else, including unset, keeps them. */
export const INTERNAL_AUTH_OBSERVATION_FLAG = 'INTERNAL_AUTH_OBSERVATION_ENABLED';
/**
 * A caller may name itself in this header. It is unsigned and unauthenticated: the label shows who
 * says it called, never proof, and only a name from `INTERNAL_CALLERS` is kept.
 */
export const INTERNAL_CALLER_HEADER = 'x-kilo-caller';
/**
 * The header that carries an STS service token (`Bearer <jwt>`) on a request whose `Authorization`
 * already belongs to another credential, such as a user token (design §7, one issuer per header).
 * It is a credential: `redactSensitiveHeaders` always redacts it.
 */
export const INTERNAL_SERVICE_AUTHORIZATION_HEADER = 'x-kilo-service-authorization';
export const GIT_TOKEN_USER_ASSERTION_HEADER = 'x-kilo-git-user-assertion';
/**
 * The header that carries a second STS service token (`Bearer <jwt>`) whose only privilege is to
 * skip a balance check, so one request never needs one token for two actions. A credential:
 * `redactSensitiveHeaders` always redacts it.
 */
export const BALANCE_BYPASS_AUTHORIZATION_HEADER = 'x-kilo-balance-bypass-authorization';

/** `legacy_shared_secret` compared a shared secret; `sts` verified an STS service token. */
export const INTERNAL_AUTH_METHODS = ['legacy_shared_secret', 'sts'] as const;
export type InternalAuthMethod = (typeof INTERNAL_AUTH_METHODS)[number];

/** Receives each line this module would log; see `observeInternalAuth`. */
export type InternalAuthSink = (line: InternalAuthLine) => void;

/**
 * The AE dataset `notifications` and `usage-ingest` write and `o11y` relays to Axiom. Their
 * per-receiver totals come only from that relay (`services/o11y/src/internal-auth-counter.ts`).
 */
export const INTERNAL_AUTH_COUNTER_DATASET = INTERNAL_AUTH_ANALYTICS_DATASET;

/** AE layout shared with `o11y`'s reader: blob order, count double, minute index. */
export const INTERNAL_AUTH_ANALYTICS_BLOB_FIELDS = ['receiver', 'route', 'auth', 'caller'] as const;
export const INTERNAL_AUTH_ANALYTICS_COUNT_COLUMN = 'double1';
export const INTERNAL_AUTH_ANALYTICS_MINUTE_COLUMN = 'index1';

/** Column layout shared by the writer and `o11y`'s SQL reader; defaults to the exported constants. */
export type InternalAuthAnalyticsColumnLayout = {
  countColumn: string;
  minuteColumn: string;
};
export const INTERNAL_AUTH_ANALYTICS_COLUMN_LAYOUT: InternalAuthAnalyticsColumnLayout = {
  countColumn: INTERNAL_AUTH_ANALYTICS_COUNT_COLUMN,
  minuteColumn: INTERNAL_AUTH_ANALYTICS_MINUTE_COLUMN,
};

/** Analytics Engine supports double1..double20 and only index1. */
const MAX_ANALYTICS_DOUBLE_COLUMNS = 20;

/** The 1-based position encoded by a supported Analytics Engine column name such as `double1`. */
function analyticsColumnPosition(column: string, prefix: 'double' | 'index'): number {
  const match = /^([a-z]+)([1-9]\d*)$/.exec(column);
  if (match === null || match[1] !== prefix) {
    throw new Error(`Expected an Analytics Engine ${prefix} column, got ${column}`);
  }
  const position = Number(match[2]);
  if (prefix === 'index' && position !== 1) {
    throw new Error(`Analytics Engine supports only index1, got ${column}`);
  }
  if (position > MAX_ANALYTICS_DOUBLE_COLUMNS) {
    throw new Error(
      `Analytics Engine supports at most double${MAX_ANALYTICS_DOUBLE_COLUMNS}, got ${column}`
    );
  }
  return position;
}

/** Places `value` at the 1-based `position`, filling earlier double positions so the array is dense. */
function columnValueAt<T>(position: number, value: T, filler: T): T[] {
  return Array.from({ length: position }, (_, index) => (index === position - 1 ? value : filler));
}

/** The part of a Workers Analytics Engine binding this module uses. */
export type InternalAuthAnalyticsBinding = {
  writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
};

/**
 * A sink that writes the same line as one Analytics Engine data point, for a Worker whose totals
 * come from `o11y`'s relay. Column order and names are shared with `o11y`'s reader through the
 * layout constants below. Undefined without the binding, so a local or test run writes no points.
 */
export function internalAuthAnalyticsSink(
  binding: InternalAuthAnalyticsBinding | undefined,
  layout: InternalAuthAnalyticsColumnLayout = INTERNAL_AUTH_ANALYTICS_COLUMN_LAYOUT
): InternalAuthSink | undefined {
  if (binding === undefined) return undefined;
  const countPosition = analyticsColumnPosition(layout.countColumn, 'double');
  analyticsColumnPosition(layout.minuteColumn, 'index');
  return line => {
    binding.writeDataPoint({
      blobs: INTERNAL_AUTH_ANALYTICS_BLOB_FIELDS.map(field => line[field]),
      doubles: columnValueAt(countPosition, line.count, 0),
      indexes: [String(line.minute)],
    });
  };
}

/** One aggregation bucket's worth of accepted requests, one JSON line. */
export type InternalAuthLine = {
  event: 'kilo_internal_auth';
  v: 1;
  /** The receiving surface, a fixed literal at the call site. */
  receiver: string;
  /** The route family inside that surface, a literal at the call site. */
  route: string;
  auth: InternalAuthMethod;
  /** An allowlisted `x-kilo-caller` name, or `unknown`. Never authenticated. */
  caller: string;
  /** Accepted requests in this bucket that this line accounts for. Add with `sum(count)`. */
  count: number;
  /** Bucket start, epoch seconds (a multiple of 60), not the line's own time. */
  minute: number;
};

/**
 * The callers that may appear in `caller`. Workload names from the design's internal-secret table
 * plus the in-repo callers; a name outside it is `unknown`, so the field stays low-cardinality and
 * a forged header cannot invent a label.
 */
export const INTERNAL_CALLERS: readonly string[] = [
  'ai-attribution',
  'ai-gateway',
  'ai-gateway-secure-proxy',
  'auto-routing',
  'auto-routing-benchmark',
  'bouncer',
  'bouncer-watch',
  'cloud-agent-next',
  'code-review-infra',
  'container-usage-meter',
  'event-service',
  'git-token-service',
  'kilo-chat',
  'kilo-chaos',
  // code-review-infra's STS workload name, the verified caller of its service tokens.
  'kilo-code-review-worker',
  'kilo-mcp',
  'kiloclaw',
  'model-eval-ingest',
  'models-health-check',
  'web-health-check',
  'notifications',
  'o11y',
  'pages',
  'scim-sync',
  'security-auto-analysis',
  'security-sync',
  'session-ingest',
  'session-sync',
  'usage-ingest',
  'user-data-export',
  'uts',
  'web',
  'webhook-agent-ingest',
];

const CALLERS: ReadonlySet<string> = new Set(INTERNAL_CALLERS);

/** The allowlisted caller name in `raw`, or `unknown`. Empty and malformed values are `unknown`. */
export function callerLabel(raw: string | null | undefined): string {
  return raw !== null && raw !== undefined && CALLERS.has(raw) ? raw : 'unknown';
}

/** The test seam's global name; see `isInternalAuthObservationEnabled`. */
export const INTERNAL_AUTH_OBSERVATION_SEAM = '__KILO_INTERNAL_AUTH_OBSERVATION__';

/**
 * True unless the flag is exactly `false`. A runtime without `process.env` reads as enabled.
 *
 * `globalThis.__KILO_INTERNAL_AUTH_OBSERVATION__ = false` also disables it. That seam exists because
 * a Workers test pool keeps `process.env` as the deployment's own environment, which a test cannot
 * write; it follows the existing `__kilocodeServerSecretRead` seam. Nothing in production sets
 * it.
 */
export function isInternalAuthObservationEnabled(): boolean {
  const scope: unknown = globalThis;
  if (
    typeof scope === 'object' &&
    scope !== null &&
    INTERNAL_AUTH_OBSERVATION_SEAM in scope &&
    scope[INTERNAL_AUTH_OBSERVATION_SEAM] === false
  ) {
    return false;
  }
  return !(
    typeof process !== 'undefined' && process.env?.[INTERNAL_AUTH_OBSERVATION_FLAG] === 'false'
  );
}

type Bucket = {
  minute: number;
  count: number;
  /** How much of `count` a line already carries. */
  written: number;
  receiver: string;
  route: string;
  auth: InternalAuthMethod;
  caller: string;
  /** The last sink of this bucket; a relayed Worker ships rows to `o11y` through it. */
  sink: InternalAuthSink | undefined;
};

/**
 * One bucket per (receiver, route, auth, caller) of the current minute. A Worker isolate or Vercel
 * instance keeps it across requests; the cap bounds memory if a receiver ever sees unbounded
 * combinations, and flushing at the cap only splits a bucket into more lines.
 */
const MAX_BUCKETS = 512;
const buckets = new Map<string, Bucket>();
/** The largest minute observed, so a normal request does not scan the map. */
let lastMinute = 0;

/** Writes one line. Never throws: telemetry must not refuse or delay a request. */
export function writeInternalAuthLine(line: InternalAuthLine): void {
  try {
    console.log(JSON.stringify(line));
  } catch {
    // Dropped; the verdict stands.
  }
}

/** Writes part of a bucket's count and accounts for it. */
function writeBucket(bucket: Bucket, count: number): void {
  if (count <= 0) return;
  bucket.written += count;
  const line: InternalAuthLine = {
    event: INTERNAL_AUTH_OBSERVATION_EVENT,
    v: 1,
    receiver: bucket.receiver,
    route: bucket.route,
    auth: bucket.auth,
    caller: bucket.caller,
    count,
    minute: bucket.minute,
  };
  writeInternalAuthLine(line);
  try {
    bucket.sink?.(line);
  } catch {
    // A failing sink never refuses or delays the request; the log line still went out.
  }
}

/** Writes every bucket of an earlier minute and drops it: the minute has turned. */
function flushBefore(minute: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.minute >= minute) continue;
    writeBucket(bucket, bucket.count - bucket.written);
    buckets.delete(key);
  }
}

/** Opens a bucket at `minute` and writes its first request at once. */
function openBucket(
  key: string,
  minute: number,
  receiver: string,
  route: string,
  auth: InternalAuthMethod,
  caller: string,
  sink: InternalAuthSink | undefined
): void {
  if (buckets.size >= MAX_BUCKETS) {
    for (const bucket of buckets.values()) writeBucket(bucket, bucket.count - bucket.written);
    buckets.clear();
  }
  const bucket: Bucket = { minute, count: 1, written: 0, receiver, route, auth, caller, sink };
  buckets.set(key, bucket);
  writeBucket(bucket, 1);
}

/**
 * Reports one accepted request. `caller` is the allowlisted `x-kilo-caller` value when the request
 * sent one, or the verified workload of an STS token; never the credential.
 *
 * Positional arguments keep the enabled path to one string key and one map update. Never throws.
 */
export function observeInternalAuth(
  receiver: string,
  route: string,
  auth: InternalAuthMethod,
  caller: string = 'unknown',
  sink?: InternalAuthSink
): void {
  try {
    if (!isInternalAuthObservationEnabled()) return;
    const minute = Math.floor(Date.now() / 60_000) * 60;
    const key = `${receiver}|${route}|${auth}|${caller}`;
    if (minute > lastMinute) {
      lastMinute = minute;
      flushBefore(minute);
    }
    const held = buckets.get(key);
    if (held === undefined) {
      openBucket(key, minute, receiver, route, auth, caller, sink);
      return;
    }
    if (held.minute !== minute) {
      // Only a backwards clock reaches here: `flushBefore` keeps a later minute's bucket.
      writeBucket(held, held.count - held.written);
      buckets.delete(key);
      openBucket(key, minute, receiver, route, auth, caller, sink);
      return;
    }
    held.count++;
    if (sink !== undefined) held.sink = sink;
  } catch {
    // Dropped; the verdict stands.
  }
}

/** Test hook: forget every bucket without writing. */
export function resetInternalAuthObservation(): void {
  buckets.clear();
  lastMinute = 0;
}
