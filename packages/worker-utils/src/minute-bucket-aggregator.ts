/** Per-minute aggregation shared by the auth observation modules. Internal helper only. */

type Sink<Line> = (line: Line) => void;

type Bucket<Fields, Line> = {
  minute: number;
  count: number;
  /** How much of `count` a line already carries. */
  written: number;
  fields: Fields;
  /** The last sink of this bucket; a relayed Worker ships rows to `o11y` through it. */
  sink: Sink<Line> | undefined;
};

type MinuteBucketAggregatorOptions<Fields, Line> = {
  buildLine: (fields: Fields, minute: number, count: number) => Line;
  writeLine: (line: Line) => void;
};

/**
 * One bucket per key of the current minute. The cap bounds memory when unbounded combinations
 * arrive; flushing at the cap only splits a bucket into more lines.
 */
const MAX_BUCKETS = 512;

export function createMinuteBucketAggregator<Fields, Line>({
  buildLine,
  writeLine,
}: MinuteBucketAggregatorOptions<Fields, Line>): {
  observe(key: string, minute: number, fields: Fields, sink?: Sink<Line>): void;
  reset(): void;
} {
  const buckets = new Map<string, Bucket<Fields, Line>>();
  /** The largest minute observed, so a normal request does not scan the map. */
  let lastMinute = 0;

  /** Writes part of a bucket's count and accounts for it. */
  function writeBucket(bucket: Bucket<Fields, Line>, count: number): void {
    if (count <= 0) return;
    let line: Line;
    try {
      bucket.written += count;
      line = buildLine(bucket.fields, bucket.minute, count);
    } catch {
      return;
    }
    try {
      writeLine(line);
    } catch {
      // Dropped; the verdict stands.
    }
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
  function openBucket(key: string, minute: number, fields: Fields, sink: Sink<Line> | undefined) {
    if (buckets.size >= MAX_BUCKETS) {
      for (const bucket of buckets.values()) writeBucket(bucket, bucket.count - bucket.written);
      buckets.clear();
    }
    const bucket: Bucket<Fields, Line> = { minute, count: 1, written: 0, fields, sink };
    buckets.set(key, bucket);
    writeBucket(bucket, 1);
  }

  return {
    observe(key, minute, fields, sink) {
      try {
        if (minute > lastMinute) {
          lastMinute = minute;
          flushBefore(minute);
        }
        const held = buckets.get(key);
        if (held === undefined) {
          openBucket(key, minute, fields, sink);
          return;
        }
        if (held.minute !== minute) {
          // Only a backwards clock reaches here: `flushBefore` keeps a later minute's bucket.
          writeBucket(held, held.count - held.written);
          buckets.delete(key);
          openBucket(key, minute, fields, sink);
          return;
        }
        held.count++;
        if (sink !== undefined) held.sink = sink;
      } catch {
        // Dropped; the verdict stands.
      }
    },
    reset() {
      buckets.clear();
      lastMinute = 0;
    },
  };
}
