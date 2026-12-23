import { isInternalAuthObservationEnabled } from './internal-auth-observation';

export const USER_AUTH_OBSERVATION_EVENT = 'kilo_user_auth';

export const USER_AUTH_KINDS = ['legacy', 'uts'] as const;
export type UserAuthKind = (typeof USER_AUTH_KINDS)[number];

export type UserAuthLine = {
  event: typeof USER_AUTH_OBSERVATION_EVENT;
  v: 1;
  receiver: string;
  route: string;
  kind: UserAuthKind;
  minute: number;
  count: number;
};

/** Receives each line this module would log; see `observeUserAuth`. */
export type UserAuthSink = (line: UserAuthLine) => void;

type Bucket = {
  minute: number;
  count: number;
  /** How much of `count` a line already carries. */
  written: number;
  receiver: string;
  route: string;
  kind: UserAuthKind;
  /** The last sink of this bucket. */
  sink: UserAuthSink | undefined;
};

/**
 * One bucket per (receiver, route, kind) of the current minute. A Worker isolate keeps it across
 * requests; the cap bounds memory if a receiver ever sees unbounded combinations, and flushing at
 * the cap only splits a bucket into more lines.
 */
const MAX_BUCKETS = 512;
const buckets = new Map<string, Bucket>();
/** The largest minute observed, so a normal request does not scan the map. */
let lastMinute = 0;

/** Writes one line. Never throws: telemetry must not refuse or delay a request. */
function writeUserAuthLine(line: UserAuthLine, sink: UserAuthSink | undefined): void {
  try {
    console.info(JSON.stringify(line));
  } catch {
    // Dropped; the verdict stands.
  }
  if (sink !== undefined) {
    try {
      sink(line);
    } catch {
      // Dropped; the verdict stands.
    }
  }
}

/** Writes part of a bucket's count and accounts for it. */
function writeBucket(bucket: Bucket, count: number): void {
  if (count <= 0) return;
  bucket.written += count;
  const line: UserAuthLine = {
    event: USER_AUTH_OBSERVATION_EVENT,
    v: 1,
    receiver: bucket.receiver,
    route: bucket.route,
    kind: bucket.kind,
    minute: bucket.minute,
    count,
  };
  writeUserAuthLine(line, bucket.sink);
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
  kind: UserAuthKind,
  sink: UserAuthSink | undefined
): void {
  if (buckets.size >= MAX_BUCKETS) {
    for (const bucket of buckets.values()) writeBucket(bucket, bucket.count - bucket.written);
    buckets.clear();
  }
  const bucket: Bucket = { minute, count: 1, written: 0, receiver, route, kind, sink };
  buckets.set(key, bucket);
  writeBucket(bucket, 1);
}

/**
 * Reports one cryptographically verified user bearer. `kind` names which bearer verified it;
 * never a credential, header, user id, or path.
 *
 * Positional arguments keep the enabled path to one string key and one map update. Never throws.
 */
export function observeUserAuth(
  receiver: string,
  route: string,
  kind: UserAuthKind,
  sink?: UserAuthSink
): void {
  try {
    if (!isInternalAuthObservationEnabled()) return;
    const minute = Math.floor(Date.now() / 60_000) * 60;
    const key = `${receiver}|${route}|${kind}`;
    if (minute > lastMinute) {
      lastMinute = minute;
      flushBefore(minute);
    }
    const held = buckets.get(key);
    if (held === undefined) {
      openBucket(key, minute, receiver, route, kind, sink);
      return;
    }
    if (held.minute !== minute) {
      // Only a backwards clock reaches here: `flushBefore` keeps a later minute's bucket.
      writeBucket(held, held.count - held.written);
      buckets.delete(key);
      openBucket(key, minute, receiver, route, kind, sink);
      return;
    }
    held.count++;
    if (sink !== undefined) held.sink = sink;
  } catch {
    // Dropped; the verdict stands.
  }
}

/** Test hook: forget every bucket without writing. */
export function resetUserAuthObservation(): void {
  buckets.clear();
  lastMinute = 0;
}
