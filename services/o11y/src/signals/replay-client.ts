/**
 * Offline replay of the signal detectors over past telemetry: an
 * `AxiomClient` with the same contract `evaluateSignals` takes in
 * production, plus the in-memory state store and one-tick runner the replay
 * script (`scripts/replay-signals.ts`) drives. Production never imports
 * this module; it exists so detector changes can be measured against
 * history before they ship.
 *
 * No hindsight, enforced here rather than by convention:
 * - The clock is injected (`cutoffMs`). A query whose start or end is after
 *   the replay time throws `ReplayCutoffError`.
 * - The read proxy's `startTime`/`endTime` do not bound a query whose APL
 *   carries its own `_time` filter (an APL filter overrides the request
 *   window), so every query also gets `| where _time < datetime(<cutoff>)`
 *   inserted directly after the dataset head, and `now()` / `ago()` and any
 *   `datetime(...)` / `todatetime(...)` literal past the cutoff in the query
 *   text are refused. `union`, `join` and `lookup` are refused outright:
 *   each carries a second source the single injected filter cannot bound.
 *
 * The proxy redacts IP-shaped cells to `[ip]`, which would collapse every
 * actor to one and silence `repetition_loop`. The production prelude's
 * `actorId = tostring(['request.ip'])` is therefore rewritten, in the sent
 * APL only, to a `hash_sha256` surrogate computed inside Axiom (verified
 * live: distinct actors stay distinct and unredacted). Any returned
 * `actorId` that is still a redaction placeholder fails the read closed.
 *
 * The proxy returns at most 1,000 rows. Detector APL aggregates with
 * `summarize ... by <group keys>` and then caps rows, so a truncated result
 * is retried split by a hash of the group keys into 4, 16, 64 then 256
 * buckets, each bucket fetched whole and merged. A result still truncated
 * at the widest split (or with no parseable group keys) is
 * `unavailable: row_limit_exceeded` — incomplete, never a partial verdict,
 * exactly as the production client treats its 20k-row cap.
 *
 * Responses can be cached on disk keyed by the exact sent APL and window,
 * so re-running a window costs no queries and yields identical output.
 * Historical windows are immutable, so a cached truncated response stays
 * truncated and a cached complete one stays complete.
 */
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { z } from 'zod';

import {
  SignalEpisodeWebhookPayloadSchema,
  type SignalEpisodeWebhookPayload,
} from '@kilocode/app-shared/observability';
import {
  INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS,
  InternalReadProxyAxiomAplResultSchema,
} from '@kilocode/sts-contracts';

import type { AxiomClient, AxiomQueryResult } from './axiom';
import { FLAP_WINDOW_MS } from './episode-machine';
import {
  parseSignalConfig,
  runSignalRunner,
  StoredSignalEpisodeSchema,
  type StoredSignalEpisode,
} from './runner';
import {
  HISTORY_REFRESH_MS,
  REFUSAL_KEY_RETENTION_MS,
  SERVED_ROUTE_RETENTION_MS,
  type DeploymentRecord,
  type RefusalBaselineRecord,
  type RefusalKeySighting,
  type RefusalSourceId,
  type ServedRouteSighting,
  type SignalBaselineRecord,
  type SignalStateSnapshot,
  type StoredEpisodeRecord,
} from './state-types';
import {
  BACKFILL_SLICE_MS,
  BASELINE_MIN_MS,
  deliverableRefusalSightings,
  DETECTORS,
  evaluateSignals,
  isBaselineComplete,
  SIGNAL_RUN_INTERVAL_MINUTES,
} from './tick';

/** The internal read proxy's per-request row cap. */
export const REPLAY_PROXY_MAX_ROWS = INTERNAL_READ_PROXY_MAX_RESULT_ROWS;
/** Bucket counts tried, in order, when a result comes back truncated. */
export const REPLAY_BUCKET_COUNTS = [1, 4, 16, 64, 256] as const;

/**
 * `path` absolute, with its nearest existing ancestor resolved through
 * symlinks: a symlinked prefix cannot disguise where the path really
 * points (the script compares cache/output paths against the repo root
 * this way, so a symlink into the repo is still inside it). The ancestor
 * is found with `lstat`, so a dangling symlink is detected as a link
 * rather than mistaken for a missing file and judged by its parent, and
 * resolution goes through the native realpath, which also canonicalizes
 * casing on case-insensitive filesystems. A dangling symlink anywhere on
 * the path throws: following it would create its target somewhere the
 * guard never judged.
 */
export function resolveRealAncestorPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  for (;;) {
    let stat: ReturnType<typeof lstatSync> | null;
    try {
      stat = lstatSync(existing);
    } catch {
      stat = null;
    }
    if (stat !== null) {
      let realExisting: string;
      try {
        realExisting = realpathSync.native(existing);
      } catch (error) {
        if (stat.isSymbolicLink()) {
          throw new Error(`path contains a dangling symlink: ${path}`);
        }
        throw error;
      }
      const rest = relative(existing, absolute);
      return rest === '' ? realExisting : join(realExisting, rest);
    }
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    existing = parent;
  }
}

/** True when `path` is `dir` or under it. Both must be absolute and real-resolved. */
export function isWithinDir(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

/** A query reached past the replay time. A programming error: it aborts the replay. */
export class ReplayCutoffError extends Error {}

const NOW_OR_AGO = /\b(?:now|ago)\s*\(/i;
const DATETIME_LITERAL = /\b(?:to)?datetime\s*\(\s*([^)]*?)\)/gi;
/** Pipeline stages that introduce a second source the injected cutoff filter cannot bound. */
const SECOND_SOURCE = /(?:^|\|)\s*(?:union|join|lookup)\b/i;
const DATASET_HEAD = /^\s*(\[(?:'[^']*'|"[^"]*")\]|[A-Za-z_][\w-]*)/;
const STRING_LITERAL = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
const COMMENT = /\/\/|\/\*/;
/** `@'...'` reads a backslash literally, which would desynchronize `STRING_LITERAL`. */
const VERBATIM_STRING = /@['"]/;

/**
 * Reject any hindsight in `apl` / `[startMs, endMs)` relative to `cutoffMs`
 * and return the APL to send: the input with
 * `| where _time < datetime(<cutoff>)` directly after the dataset head, so
 * no filter later in the pipeline can widen the window past the cutoff.
 */
export function guardReplayQuery(
  apl: string,
  startMs: number,
  endMs: number,
  cutoffMs: number
): string {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(cutoffMs)) {
    throw new ReplayCutoffError('replay query window or cutoff is not finite');
  }
  if (endMs > cutoffMs) {
    throw new ReplayCutoffError(
      `replay query end ${new Date(endMs).toISOString()} is after the replay time ${new Date(cutoffMs).toISOString()}`
    );
  }
  if (startMs > cutoffMs) {
    throw new ReplayCutoffError(
      `replay query start ${new Date(startMs).toISOString()} is after the replay time ${new Date(cutoffMs).toISOString()}`
    );
  }
  if (startMs >= endMs) {
    throw new ReplayCutoffError('replay query window is empty or reversed');
  }
  // The proxy strips comments, so one could hide an operator from the checks below.
  if (VERBATIM_STRING.test(apl) || COMMENT.test(apl.replace(STRING_LITERAL, "''"))) {
    throw new ReplayCutoffError('replay query text contains a comment or a verbatim string');
  }
  if (NOW_OR_AGO.test(apl)) {
    throw new ReplayCutoffError('replay query text uses now() or ago()');
  }
  if (SECOND_SOURCE.test(apl)) {
    throw new ReplayCutoffError(
      'replay query text uses union, join or lookup: a second source escapes the cutoff filter'
    );
  }
  for (const match of apl.matchAll(DATETIME_LITERAL)) {
    const literalMs = Date.parse((match[1] ?? '').trim().replace(/^['"]|['"]$/g, ''));
    if (Number.isFinite(literalMs) && literalMs > cutoffMs) {
      throw new ReplayCutoffError(
        `replay query text carries datetime(${match[1]?.trim()}) after the replay time ${new Date(cutoffMs).toISOString()}`
      );
    }
  }
  const head = DATASET_HEAD.exec(apl);
  if (head === null) {
    throw new ReplayCutoffError('replay query has no dataset head to bound');
  }
  const at = head[0].length;
  return `${apl.slice(0, at)}\n| where _time < datetime(${new Date(cutoffMs).toISOString()})${apl.slice(at)}`;
}

/**
 * The group keys of the query's last `summarize ... by ...`, or null when
 * they cannot be read as plain output columns (then no bucket split is safe
 * and a truncated result stays incomplete).
 */
export function groupKeysOf(apl: string): string[] | null {
  const segments = apl.split('|');
  let byClause: string | null = null;
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!/^summarize\b/i.test(trimmed)) continue;
    const by = /\bby\b([\s\S]*)$/i.exec(trimmed);
    byClause = by?.[1] ?? null;
  }
  if (byClause === null) return null;
  const keys: string[] = [];
  for (const term of splitTopLevelCommas(byClause)) {
    const key = groupKeyName(term.trim());
    if (key === null) return null;
    keys.push(key);
  }
  return keys.length > 0 ? keys : null;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

const PLAIN_KEY = /^(?:[A-Za-z_][\w-]*|\[(?:'[^']*'|"[^"]*")\])$/;

function groupKeyName(term: string): string | null {
  if (PLAIN_KEY.test(term)) return term;
  // `name = <expression>`: the output column is `name`.
  const assigned = /^([A-Za-z_][\w-]*|\[(?:'[^']*'|"[^"]*")\])\s*=(?!=)/.exec(term);
  return assigned?.[1] ?? null;
}

/**
 * The APL for one bucket: the query's own trailing row cap removed (the
 * replay owns the cap), a hash-of-group-keys bucket filter appended after
 * the aggregation, and a sentinel cap of proxy-max + 1 so a truncated
 * bucket always reports as truncated.
 */
function bucketApl(apl: string, keys: readonly string[], buckets: number, bucket: number): string {
  const segments = apl.split('|');
  const last = segments[segments.length - 1] ?? '';
  const body = /^\s*take\s+\d+\s*$/i.test(last) ? segments.slice(0, -1).join('|') : apl;
  const filter =
    buckets === 1
      ? ''
      : `\n| where abs(hash(strcat(${keys.map(key => `tostring(${key})`).join(", '|', ")})) % ${buckets}) == ${bucket}`;
  return `${body}${filter}\n| take ${REPLAY_PROXY_MAX_ROWS + 1}`;
}

/** The production prelude fragment that binds the actor to the client IP (`requestPrelude`). */
export const ACTOR_IP_SOURCE = "actorId = tostring(['request.ip'])";
/**
 * Its replay replacement: a one-way surrogate computed inside Axiom, before the proxy can
 * redact the IP to `[ip]`. Distinct actors stay distinct (a hash collision would merge two
 * actors, never invent one), and a request without an IP keeps an empty actor, which the
 * detectors skip; the production query text is unchanged.
 */
export const ACTOR_SURROGATE =
  "actorId = iff(isempty(tostring(['request.ip'])), '', hash_sha256(tostring(['request.ip'])))";

/** Redaction placeholders the internal read proxy substitutes into string cells. */
export const REDACTION_PLACEHOLDERS: Readonly<Record<string, true>> = Object.fromEntries(
  Object.values(INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS).map(placeholder => [placeholder, true])
);

/** Rewrite the actor binding to its surrogate in APL about to be sent. No-op without the prelude. */
export function surrogateActors(apl: string): string {
  return apl.replaceAll(ACTOR_IP_SOURCE, ACTOR_SURROGATE);
}

/** One proxied Axiom response, rows still positional against `columns`. */
export type ReplayTransportResult = {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  isPartial: boolean;
};

/**
 * Sends one APL query through the internal read proxy (the replay script's
 * implementation shells out to `kilo-read apl`). Throws on transport or
 * proxy failure; the client maps that to `unavailable`.
 */
export type ReplayTransport = (request: {
  apl: string;
  startMs: number;
  endMs: number;
  maxRows: number;
}) => Promise<ReplayTransportResult>;

/** A transport failure; `retryAfterSeconds` is set when the proxy said when to retry. */
export class ReplayTransportError extends Error {
  retryAfterSeconds?: number;
}

/**
 * Parse one `kilo-read apl --json` body with the proxy's own response
 * contract (`InternalReadProxyAxiomAplResultSchema`): every completeness
 * field (`columns`, `rows`, `truncated`, `isPartial`) is required and the
 * row count and width are cross-checked, so a body that merely claims
 * `ok` can never become a complete quiet read. Throws
 * `ReplayTransportError` on any non-`ok` or malformed body.
 */
export function parseKiloReadResult(stdout: string): ReplayTransportResult {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw new ReplayTransportError('kilo-read apl returned non-JSON output');
  }
  const parsed = InternalReadProxyAxiomAplResultSchema.safeParse(body);
  if (!parsed.success) {
    throw new ReplayTransportError('kilo-read apl returned a body outside the proxy contract');
  }
  if (parsed.data.status !== 'ok') {
    const error = new ReplayTransportError(`kilo-read apl status ${parsed.data.status}`);
    if ('retryAfterSeconds' in parsed.data) error.retryAfterSeconds = parsed.data.retryAfterSeconds;
    throw error;
  }
  return {
    columns: parsed.data.columns.map(column => column.name),
    rows: parsed.data.rows,
    truncated: parsed.data.truncated,
    isPartial: parsed.data.isPartial,
  };
}

export type PacedTransport = {
  transport: ReplayTransport;
  /** Proxy requests attempted so far, retries included. */
  callCount(): number;
};

const RATE_LIMITED = /rate_limited|\b429\b|too many/i;

/**
 * Pace a transport's request starts at least `minIntervalMs` apart (the
 * read proxy admits 60 starts per minute per token) while allowing up to
 * `maxInFlight` queries to run at once — a query takes seconds, so serial
 * pacing would waste most of the start budget. The proxy also bounds
 * in-flight requests per subject, so a surplus attempt can still come back
 * rate-limited: rate-limited attempts retry with backoff (honouring
 * `retryAfterSeconds`), and new starts pause while any attempt backs off.
 * Any other failure propagates at once.
 */
export function createPacedTransport(
  inner: ReplayTransport,
  options: {
    minIntervalMs?: number;
    maxInFlight?: number;
    maxRetries?: number;
    sleep?: (ms: number) => Promise<void>;
    nowMs?: () => number;
  } = {}
): PacedTransport {
  const minIntervalMs = options.minIntervalMs ?? 1_050;
  const maxInFlight = options.maxInFlight ?? 2;
  const maxRetries = options.maxRetries ?? 3;
  const sleep =
    options.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const nowMs = options.nowMs ?? Date.now;
  let startChain: Promise<unknown> = Promise.resolve();
  let lastStartMs = Number.NEGATIVE_INFINITY;
  let pausedUntilMs = Number.NEGATIVE_INFINITY;
  let inFlight = 0;
  let calls = 0;
  const slotWaiters: Array<() => void> = [];

  function releaseSlot(): void {
    inFlight -= 1;
    slotWaiters.shift()?.();
  }

  /** Reserve one start, in request order: pacing, the 429 pause and the in-flight cap all gate it. */
  function acquireStart(): Promise<void> {
    const grant = startChain.then(async () => {
      for (;;) {
        const waitMs = Math.max(lastStartMs + minIntervalMs, pausedUntilMs) - nowMs();
        if (waitMs > 0) {
          await sleep(waitMs);
          continue;
        }
        if (inFlight >= maxInFlight) {
          const { promise, resolve } = Promise.withResolvers<void>();
          slotWaiters.push(resolve);
          await promise;
          continue;
        }
        break;
      }
      inFlight += 1;
      lastStartMs = nowMs();
      calls += 1;
    });
    startChain = grant.catch(() => undefined);
    return grant;
  }

  async function run(request: Parameters<ReplayTransport>[0]): Promise<ReplayTransportResult> {
    for (let attempt = 0; ; attempt += 1) {
      await acquireStart();
      try {
        const result = await inner(request);
        releaseSlot();
        return result;
      } catch (error) {
        releaseSlot();
        const retryAfterSeconds =
          error instanceof ReplayTransportError ? error.retryAfterSeconds : undefined;
        const rateLimited =
          retryAfterSeconds !== undefined ||
          RATE_LIMITED.test(error instanceof Error ? error.message : '');
        if (!rateLimited || attempt >= maxRetries) throw error;
        const backoffMs = Math.min(30_000, 2_000 * 2 ** attempt);
        pausedUntilMs = Math.max(
          pausedUntilMs,
          nowMs() + Math.max(backoffMs, (retryAfterSeconds ?? 0) * 1000)
        );
      }
    }
  }

  return {
    transport: request => run(request),
    callCount: () => calls,
  };
}

export type ReplayResponseCache = {
  get(key: string): Promise<ReplayTransportResult | null>;
  set(key: string, value: ReplayTransportResult): Promise<void>;
};

const CachedResultSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
  truncated: z.boolean(),
  isPartial: z.boolean(),
});

/** Cache key for one sent query: the exact APL (cutoff filter and bucket included) and window. */
export function replayCacheKey(sentApl: string, startMs: number, endMs: number): string {
  return createHash('sha256').update(`${startMs}\n${endMs}\n${sentApl}`).digest('hex');
}

/**
 * On-disk response cache under `dir` (the script requires a path outside
 * the repo: cached rows are production-derived aggregates). The directory
 * is created and held at `0o700`, which protects everything inside it, and
 * new entries are written at `0o600`. Nothing else in the directory is
 * touched: its other files and subdirectories are the operator's. A
 * corrupt or unreadable entry is a miss, never a crash; writes are atomic
 * renames. File names and contents are the cache format: mode changes
 * never alter them.
 */
export function createDiskResponseCache(dir: string): ReplayResponseCache {
  let hardened: Promise<void> | null = null;
  const hardenDir = (): Promise<void> => {
    hardened ??= (async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // mkdir does not chmod an existing directory.
      await chmod(dir, 0o700);
    })();
    return hardened;
  };
  return {
    async get(key) {
      await hardenDir().catch(() => undefined);
      let text: string;
      try {
        text = await readFile(join(dir, `${key}.json`), 'utf8');
      } catch {
        return null;
      }
      try {
        const parsed = CachedResultSchema.safeParse(JSON.parse(text));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    async set(key, value) {
      await hardenDir();
      const tmp = join(dir, `${key}.${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
      await rename(tmp, join(dir, `${key}.json`));
      await chmod(join(dir, `${key}.json`), 0o600);
    },
  };
}

/**
 * A query's shape: the APL with every literal (quoted strings and numbers,
 * which covers window datetimes and deployment ids) blanked. Queries of
 * one shape recur every tick with new literals, and their result sizes
 * move slowly, so the bucket count that last read one whole is the right
 * place to start the next.
 */
export function queryShape(apl: string): string {
  return apl
    .replace(/\b(?:to)?datetime\s*\([^)]*\)/g, 'datetime(?)')
    .replace(/'(?:[^'\\]|\\.)*'/g, '?')
    .replace(/"(?:[^"\\]|\\.)*"/g, '?')
    .replace(/\b\d+(?:\.\d+)?(?!\d)/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createReplayAxiomClient(deps: {
  /** The replay clock: read per query, so one client serves every tick. */
  cutoffMs: () => number;
  transport: ReplayTransport;
  cache?: ReplayResponseCache;
}): AxiomClient {
  /**
   * Bucket count to start each query shape at; see `queryShape`. A complete
   * read raises it to the count that worked, or steps it one notch down
   * when the rows would fit the next lower count with room to spare, so a
   * shape that shrinks after one large tick returns to a single request
   * instead of splitting forever. A stepped-down count that truncates
   * escalates again within the same query, so rows never change.
   */
  const bucketsByShape = new Map<string, number>();
  return async <Row>(query: {
    apl: string;
    startMs: number;
    endMs: number;
    rowSchema: z.ZodType<Row>;
    maxRows: number;
  }): Promise<AxiomQueryResult<Row>> => {
    // Deliberately outside any catch: hindsight is a bug, and the replay aborts on it.
    const guarded = surrogateActors(
      guardReplayQuery(query.apl, query.startMs, query.endMs, deps.cutoffMs())
    );
    const keys = groupKeysOf(guarded);
    const shape = queryShape(guarded);
    const remembered = bucketsByShape.get(shape) ?? REPLAY_BUCKET_COUNTS[0];
    const counts = REPLAY_BUCKET_COUNTS.filter(count => count >= remembered);
    for (const buckets of counts) {
      if (buckets > 1 && keys === null) break;
      // Buckets are fetched concurrently (the transport paces and caps them) and merged
      // in bucket order, so row order — and therefore replay output — is deterministic.
      const perBucket: Array<ReplayTransportResult | 'fetch_failed'> = await Promise.all(
        Array.from({ length: buckets }, async (_unused, bucket) => {
          const sentApl = bucketApl(guarded, keys ?? [], buckets, bucket);
          const cacheKey = replayCacheKey(sentApl, query.startMs, query.endMs);
          const cached = deps.cache === undefined ? null : await deps.cache.get(cacheKey);
          if (cached !== null) return cached;
          let result: ReplayTransportResult;
          try {
            result = await deps.transport({
              apl: sentApl,
              startMs: query.startMs,
              endMs: query.endMs,
              maxRows: REPLAY_PROXY_MAX_ROWS,
            });
          } catch {
            return 'fetch_failed' as const;
          }
          if (!result.isPartial) await deps.cache?.set(cacheKey, result);
          return result;
        })
      );
      const rawRows: Array<Record<string, unknown>> = [];
      let columns: string[] | null = null;
      let truncated = false;
      for (const result of perBucket) {
        if (result === 'fetch_failed') return { status: 'unavailable', reason: 'fetch_failed' };
        if (result.isPartial) return { status: 'unavailable', reason: 'partial' };
        if (columns === null) columns = result.columns;
        else if (JSON.stringify(columns) !== JSON.stringify(result.columns)) {
          return { status: 'unavailable', reason: 'invalid_response' };
        }
        if (result.truncated) truncated = true;
        for (const row of result.rows) {
          if (row.length !== result.columns.length) {
            return { status: 'unavailable', reason: 'invalid_response' };
          }
          const record: Record<string, unknown> = {};
          result.columns.forEach((column, index) => {
            record[column] = row[index];
          });
          // A placeholder actor means redaction destroyed actor identity (the surrogate
          // rewrite missed, e.g. the production prelude changed): fail closed, never
          // judge distinct actors from a constant.
          if (
            typeof record.actorId === 'string' &&
            REDACTION_PLACEHOLDERS[record.actorId] === true
          ) {
            return { status: 'unavailable', reason: 'invalid_response' };
          }
          rawRows.push(record);
        }
      }
      if (truncated) continue;
      if (rawRows.length > query.maxRows) {
        return { status: 'unavailable', reason: 'row_limit_exceeded' };
      }
      const rows: Row[] = [];
      for (const candidate of rawRows) {
        const row = query.rowSchema.safeParse(candidate);
        if (!row.success) return { status: 'unavailable', reason: 'invalid_response' };
        rows.push(row.data);
      }
      const lowerCounts = REPLAY_BUCKET_COUNTS.filter(count => count < buckets);
      const nextLower = lowerCounts[lowerCounts.length - 1];
      bucketsByShape.set(
        shape,
        nextLower !== undefined && rawRows.length <= (REPLAY_PROXY_MAX_ROWS * nextLower) / 2
          ? nextLower
          : buckets
      );
      return { status: 'ok', rows };
    }
    // Every split still truncated (or unsplittable): incomplete, never partial.
    return { status: 'unavailable', reason: 'row_limit_exceeded' };
  };
}

/** One replay run's state commit: `SignalRunCommit` without the run lease. */
export type ReplaySignalRunCommit = {
  nowMs: number;
  baseline: SignalBaselineRecord;
  /** Per-source baselines for the additional refusal sources; `vercel` is `baseline`. */
  sourceBaselines?: Partial<Record<RefusalSourceId, RefusalBaselineRecord>>;
  episodes: StoredEpisodeRecord[];
  servedSightings: ServedRouteSighting[];
  refusalSightings: RefusalKeySighting[];
  deployments: DeploymentRecord[];
};

export type ReplaySignalState = {
  snapshot(): SignalStateSnapshot;
  commit(commit: ReplaySignalRunCommit): void;
};

function isStale(stored: number | null, next: number): boolean {
  return stored === null || next - stored >= HISTORY_REFRESH_MS;
}

/**
 * In-memory signal state with the production store's commit semantics
 * (`SignalStateDO.commitSignalRun` minus the lease): episodes are validated
 * on write, sightings merge with the same history-refresh rule, and history
 * past retention is pruned the same way. Starts empty, so a replay begins
 * with the same baseline backfill production ran at go-live (a silent
 * baseline until `evaluateSignals` has walked 14 days of key sightings in
 * 90-minute slices and a day has elapsed).
 */
export function createReplaySignalState(): ReplaySignalState {
  let baseline: SignalBaselineRecord | null = null;
  const sourceBaselines: Partial<Record<RefusalSourceId, RefusalBaselineRecord>> = {};
  const episodes = new Map<string, { record: StoredEpisodeRecord; updatedAtMs: number }>();
  const served = new Map<
    string,
    { firstSeenAtMs: number; lastSeenAtMs: number; lastOkAtMs: number | null }
  >();
  const refusals = new Map<string, { firstSeenAtMs: number; lastSeenAtMs: number }>();
  const deployments = new Map<string, DeploymentRecord>();

  function applyServedSightings(sightings: readonly ServedRouteSighting[]): void {
    const merged = new Map<string, { first: number; last: number; lastOk: number | null }>();
    for (const sighting of sightings) {
      const entry = merged.get(sighting.routeKey);
      const okAt = sighting.ok ? sighting.atMs : null;
      const priorOk = entry?.lastOk ?? null;
      merged.set(sighting.routeKey, {
        first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
        last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
        lastOk: priorOk === null ? okAt : okAt === null ? priorOk : Math.max(priorOk, okAt),
      });
    }
    for (const [routeKey, next] of merged) {
      const stored = served.get(routeKey);
      if (stored === undefined) {
        served.set(routeKey, {
          firstSeenAtMs: next.first,
          lastSeenAtMs: next.last,
          lastOkAtMs: next.lastOk,
        });
        continue;
      }
      const first = Math.min(stored.firstSeenAtMs, next.first);
      const refreshLast = isStale(stored.lastSeenAtMs, next.last);
      const refreshOk = next.lastOk !== null && isStale(stored.lastOkAtMs, next.lastOk);
      if (first === stored.firstSeenAtMs && !refreshLast && !refreshOk) continue;
      stored.firstSeenAtMs = first;
      stored.lastSeenAtMs = Math.max(stored.lastSeenAtMs, next.last);
      stored.lastOkAtMs = refreshOk ? next.lastOk : stored.lastOkAtMs;
    }
  }

  function applyRefusalSightings(sightings: readonly RefusalKeySighting[]): void {
    const merged = new Map<string, { first: number; last: number }>();
    for (const sighting of sightings) {
      const entry = merged.get(sighting.refusalKey);
      merged.set(sighting.refusalKey, {
        first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
        last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
      });
    }
    for (const [refusalKey, next] of merged) {
      const stored = refusals.get(refusalKey);
      if (stored === undefined) {
        refusals.set(refusalKey, { firstSeenAtMs: next.first, lastSeenAtMs: next.last });
        continue;
      }
      const first = Math.min(stored.firstSeenAtMs, next.first);
      if (first === stored.firstSeenAtMs && !isStale(stored.lastSeenAtMs, next.last)) continue;
      stored.firstSeenAtMs = first;
      stored.lastSeenAtMs = Math.max(stored.lastSeenAtMs, next.last);
    }
  }

  return {
    snapshot() {
      return {
        baseline: baseline === null ? null : { ...baseline },
        ...(Object.keys(sourceBaselines).length === 0
          ? {}
          : { sourceBaselines: structuredClone(sourceBaselines) }),
        episodes: [...episodes.values()]
          .map(entry => structuredClone(entry.record))
          .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)),
        servedRoutes: [...served.entries()]
          .map(([routeKey, record]) => ({
            routeKey,
            firstSeenAtMs: record.firstSeenAtMs,
            lastOkAtMs: record.lastOkAtMs,
          }))
          .sort((a, b) => a.routeKey.localeCompare(b.routeKey)),
        refusalKeys: [...refusals.entries()]
          .map(([refusalKey, record]) => ({
            refusalKey,
            firstSeenAtMs: record.firstSeenAtMs,
          }))
          .sort((a, b) => a.refusalKey.localeCompare(b.refusalKey)),
        deployments: [...deployments.values()]
          .map(record => ({ ...record }))
          .sort((a, b) => a.project.localeCompare(b.project)),
      };
    },
    commit(commit) {
      baseline = { ...commit.baseline };
      if (commit.sourceBaselines !== undefined) {
        for (const [source, record] of Object.entries(commit.sourceBaselines)) {
          if (record === undefined) continue;
          sourceBaselines[source as RefusalSourceId] = { ...record };
        }
      }
      for (const episode of commit.episodes) {
        // Validated on write as in the Durable Object: a row the next load would reject is
        // never stored, so it cannot replace a good row and take its history with it.
        const valid = StoredSignalEpisodeSchema.safeParse({
          episode: episode.episode,
          finding: episode.finding,
          dispatchedOpen: episode.dispatchedOpen,
          ...(episode.baselineSeeded === true ? { baselineSeeded: true } : {}),
        } satisfies StoredSignalEpisode);
        if (!valid.success) continue;
        episodes.set(episode.fingerprint, {
          record: structuredClone(episode),
          updatedAtMs: commit.nowMs,
        });
      }
      applyServedSightings(commit.servedSightings);
      applyRefusalSightings(commit.refusalSightings);
      for (const deployment of commit.deployments) {
        deployments.set(deployment.project, { ...deployment });
      }
      for (const [fingerprint, entry] of episodes) {
        if (
          entry.record.episode.state === 'closed' &&
          entry.updatedAtMs < commit.nowMs - FLAP_WINDOW_MS
        ) {
          episodes.delete(fingerprint);
        }
      }
      for (const [routeKey, record] of served) {
        if (record.lastSeenAtMs < commit.nowMs - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS) {
          served.delete(routeKey);
        }
      }
      for (const [refusalKey, record] of refusals) {
        if (record.lastSeenAtMs < commit.nowMs - REFUSAL_KEY_RETENTION_MS - HISTORY_REFRESH_MS) {
          refusals.delete(refusalKey);
        }
      }
    },
  };
}

/**
 * How far before the current time a replay window must end. Rows for a
 * window that has not settled keep arriving, so an `ok` read can be a short
 * read — and it would be cached as if history were immutable. The script
 * refuses an unsettled `--end`.
 */
export const INGESTION_MARGIN_MS = 30 * 60 * 1000;

/**
 * True when every bound is a production tick. A replay ticks exactly where production does,
 * because detection depends on the overlapping windows of consecutive ticks, and bounds on the
 * grid leave no unmeasured tail and always measure at least one tick.
 */
export function onTickGrid(...boundsMs: readonly number[]): boolean {
  return boundsMs.every(boundMs => boundMs % (SIGNAL_RUN_INTERVAL_MINUTES * 60 * 1000) === 0);
}

export function replayWindowSettled(endMs: number, nowMs: number): boolean {
  return endMs <= nowMs - INGESTION_MARGIN_MS;
}

/** Ticks whose 90-minute backfill slices cover the 14-day refusal lookback. */
export const BASELINE_LEAD_IN_TICKS = Math.ceil(REFUSAL_KEY_RETENTION_MS / BACKFILL_SLICE_MS);

/**
 * Can the lead-in `[startMs, emitFromMs]` finish the production baseline
 * (14 days backfilled and one day elapsed) by the first measured tick?
 * Backfill failures can still delay completion past this bound; the script
 * reports any measured tick that runs with an incomplete baseline.
 */
export function checkBaselineLeadIn(args: {
  startMs: number;
  emitFromMs: number;
  stepMs: number;
}): { ok: true } | { ok: false; reason: string } {
  const ticksThroughEmit = Math.floor((args.emitFromMs - args.startMs) / args.stepMs) + 1;
  const requiredLeadMs = Math.max(BASELINE_MIN_MS, (BASELINE_LEAD_IN_TICKS - 1) * args.stepMs);
  if (
    ticksThroughEmit >= BASELINE_LEAD_IN_TICKS &&
    args.emitFromMs - args.startMs >= BASELINE_MIN_MS
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    reason:
      `lead-in cannot finish the baseline: ${ticksThroughEmit} ticks and ` +
      `${Math.round((args.emitFromMs - args.startMs) / 3_600_000)}h before the first measured tick, ` +
      `needs ${BASELINE_LEAD_IN_TICKS} ticks and at least ${Math.round(requiredLeadMs / 3_600_000)}h ` +
      `(start --start at least that much before --emit-from)`,
  };
}

const REPLAY_SOURCE_STATUS_RANK: Readonly<Record<string, number>> = {
  ok: 0,
  skipped: 1,
  unavailable: 2,
  error: 3,
};

/**
 * Merge one tick's per-source statuses into the replay run's summary, keeping
 * the worst status ever observed for each source (`error` > `unavailable` >
 * `ok`), so a source that failed mid-replay is never hidden by a later tick.
 */
export function mergeReplaySourceStatus(
  current: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>
): Record<string, string> {
  const merged: Record<string, string> = { ...current };
  for (const [source, status] of Object.entries(next)) {
    const prior = merged[source];
    const rank = REPLAY_SOURCE_STATUS_RANK[status] ?? 2;
    const priorRank = prior === undefined ? -1 : (REPLAY_SOURCE_STATUS_RANK[prior] ?? 2);
    if (rank > priorRank) merged[source] = status;
  }
  return merged;
}

export type ReplayTickResult = {
  atMs: number;
  /** False when any detector read was incomplete: the tick observed nothing for it. */
  complete: boolean;
  detectorStatus: Record<string, string>;
  sourceStatus: Record<string, string>;
  baselineComplete: boolean;
  findings: number;
  schemaErrors: number;
  dispatchErrors: number;
  deferred: number;
  /** The exact webhook payloads production would have POSTed this tick. */
  payloads: SignalEpisodeWebhookPayload[];
};

/**
 * One replayed tick: the production tick's core (`evaluateSignals` then
 * `runSignalRunner` then commit) with the Durable Object replaced by the
 * in-memory store and the intake POST replaced by a capture that always
 * succeeds, so a payload appears exactly when production would have sent
 * it. Detectors with incomplete reads observe neither `above` nor `below`,
 * as in production; the tick reports itself incomplete so the caller never
 * counts it as quiet.
 */
export async function runReplayTick(args: {
  client: AxiomClient;
  state: ReplaySignalState;
  nowMs: number;
  /** Refusal sources to query; defaults to every source. */
  sources?: readonly RefusalSourceId[];
}): Promise<ReplayTickResult> {
  const snapshot = args.state.snapshot();
  const evaluation = await evaluateSignals(
    args.client,
    snapshot,
    args.nowMs,
    args.sources === undefined ? {} : { sources: args.sources }
  );
  const backfillUnhealthy =
    evaluation.backfillGap !== undefined ||
    (evaluation.sourceBackfillGaps?.length ?? 0) > 0 ||
    Object.values(evaluation.sourceBaselines).some(
      baseline => baseline !== undefined && baseline.backfillFailures > 0
    );
  const vercelBaselineComplete = isBaselineComplete(evaluation.baseline, args.nowMs);
  const baselineComplete =
    vercelBaselineComplete && evaluation.incompleteSources.size === 0 && !backfillUnhealthy;
  const episodes = new Map<string, StoredSignalEpisode>(
    snapshot.episodes.map(({ fingerprint, ...episode }) => [fingerprint, episode])
  );
  const payloads: SignalEpisodeWebhookPayload[] = [];
  const captureFetch: typeof fetch = async (_input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    payloads.push(SignalEpisodeWebhookPayloadSchema.parse(JSON.parse(body)));
    return new Response(null, { status: 200 });
  };
  const config = parseSignalConfig({
    O11Y_SIGNALS_ENABLED: 'true',
    SIGNALS_DISPATCH_MODE: 'webhook',
    SIGNALS_WEBHOOK_URL: 'https://replay.invalid/o11y-intake',
  });
  const summary = await runSignalRunner(
    {
      findings: evaluation.findings,
      observedDetectors: evaluation.observedDetectors,
      baselineDetectors: new Set(
        vercelBaselineComplete
          ? []
          : DETECTORS.filter(detector => detector !== 'new_refusal_reason')
      ),
      baselineSources: evaluation.incompleteSources,
      unavailableSources: evaluation.unavailableSources,
      episodes,
    },
    config,
    { log: () => undefined, fetchImpl: captureFetch, nowMs: args.nowMs, intakeToken: 'replay' }
  );
  args.state.commit({
    nowMs: args.nowMs,
    baseline: evaluation.baseline,
    sourceBaselines: evaluation.sourceBaselines,
    episodes: [...summary.changed].map(([fingerprint, episode]) => ({ fingerprint, ...episode })),
    servedSightings: evaluation.servedSightings,
    refusalSightings: deliverableRefusalSightings(evaluation, episodes, summary.changed),
    deployments: evaluation.deployments,
  });
  const complete =
    Object.values(evaluation.detectorStatus).every(status => status === 'ok') &&
    !backfillUnhealthy &&
    summary.dispatchErrors === 0 &&
    summary.deferred === 0 &&
    summary.schemaErrors === 0;
  return {
    atMs: args.nowMs,
    complete,
    detectorStatus: evaluation.detectorStatus,
    sourceStatus: evaluation.sourceStatus,
    baselineComplete,
    findings: evaluation.findings.length,
    schemaErrors: summary.schemaErrors,
    dispatchErrors: summary.dispatchErrors,
    deferred: summary.deferred,
    payloads,
  };
}

const DatasetNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const RowCountSchema = z.object({ rowCount: z.number().int().nonnegative() });

/**
 * Rows in `dataset` over `[startMs, endMs)`, chunked to the proxy's 7-day
 * span cap and read through the replay client (so the cutoff guard applies
 * with the client's clock). Throws when a chunk cannot be read: an unknown
 * count must never be reported as zero.
 */
export async function countDatasetRows(
  client: AxiomClient,
  dataset: string,
  startMs: number,
  endMs: number
): Promise<number> {
  if (!DatasetNameSchema.safeParse(dataset).success) {
    throw new Error(`invalid dataset name: ${dataset}`);
  }
  let total = 0;
  for (
    let chunkStart = startMs;
    chunkStart < endMs;
    chunkStart += INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS
  ) {
    const chunkEnd = Math.min(endMs, chunkStart + INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS);
    const result = await client({
      apl: [
        `['${dataset}']`,
        `| where _time >= datetime(${new Date(chunkStart).toISOString()}) and _time < datetime(${new Date(chunkEnd).toISOString()})`,
        '| summarize rowCount = count()',
      ].join('\n'),
      startMs: chunkStart,
      endMs: chunkEnd,
      rowSchema: RowCountSchema,
      maxRows: 10,
    });
    if (result.status !== 'ok') {
      throw new Error(`dataset ${dataset} count unavailable: ${result.reason}`);
    }
    total += result.rows[0]?.rowCount ?? 0;
  }
  return total;
}
