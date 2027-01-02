/**
 * Durable state of the signal engine: episode state per fingerprint, the
 * route and refusal history the detectors compare against, the serving
 * deployment per Vercel project, and the baseline bookkeeping. One instance
 * (`global`): the minute cron is the only writer, so there is nothing to shard.
 * A run lease serializes ticks: an overlapping or retried invocation finds the
 * lease held and stops before it reads telemetry or POSTs, and a commit from a
 * run that no longer holds the lease writes nothing.
 */
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { and, count, eq, inArray, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import migrations from './drizzle/migrations';
import { StoredSignalEpisodeSchema, type StoredSignalEpisode } from './runner';
import {
  signalBaseline,
  signalDeployments,
  signalEpisodes,
  signalRefusalKeys,
  signalRunLease,
  signalServedRoutes,
} from './sqlite-schema';
import {
  closedEpisodeRetentionCutoffMs,
  isValidEpisodeWrite,
  planRefusalKeySightings,
  planServedRouteSightings,
  refusalKeyRetentionCutoffMs,
  servedRouteRetentionCutoffMs,
  type StoredRefusalKey,
  type StoredServedRoute,
} from './state-history';
import {
  EXTRA_REFUSAL_SOURCE_IDS,
  PRIMARY_REFUSAL_SOURCE_ID,
  REFUSAL_SOURCE_BASELINE_ROW_IDS,
  type DeploymentRecord,
  type RefusalBaselineRecord,
  type RefusalKeyRecord,
  type RefusalKeySighting,
  type RefusalSourceId,
  type ServedRouteRecord,
  type ServedRouteSighting,
  type SignalBaselineRecord,
  type SignalStateSnapshot,
  type StoredEpisodeRecord,
} from './state-types';

// The retention constants and state shapes live in `./state-types` (no Workers runtime, so the
// offline replay can share them); re-exported here for this module's existing importers.
export {
  HISTORY_REFRESH_MS,
  REFUSAL_KEY_RETENTION_MS,
  SERVED_ROUTE_RETENTION_MS,
  type DeploymentRecord,
  type RefusalKeyRecord,
  type RefusalKeySighting,
  type ServedRouteRecord,
  type ServedRouteSighting,
  type SignalBaselineRecord,
  type SignalStateSnapshot,
  type StoredEpisodeRecord,
} from './state-types';
// The history bounds live in `./state-history`, shared with the offline replay.
export {
  MAX_HISTORY_KEY_CHARS,
  MAX_HISTORY_KEYS,
  MAX_NEW_HISTORY_KEYS_PER_RUN,
} from './state-history';

/** Longer than any run (queries 15 s each, dispatch 25 s), shorter than the 5-minute cadence. */
export const SIGNAL_RUN_LEASE_MS = 4 * 60 * 1000;
const BASELINE_ROW_ID = REFUSAL_SOURCE_BASELINE_ROW_IDS[PRIMARY_REFUSAL_SOURCE_ID];
const LEASE_ROW_ID = 1;

/** Cloudflare Durable Object SQLite allows at most 100 bound parameters per statement. */
const MAX_SQLITE_BOUND_PARAMS = 99;
/** One bound key per history lookup. */
export const HISTORY_READ_CHUNK_SIZE = MAX_SQLITE_BOUND_PARAMS;
/** Four bound columns per served-route upsert row. */
export const SERVED_ROUTE_WRITE_CHUNK_SIZE = Math.floor(MAX_SQLITE_BOUND_PARAMS / 4);
/** Three bound columns per refusal-key upsert row. */
export const REFUSAL_KEY_WRITE_CHUNK_SIZE = Math.floor(MAX_SQLITE_BOUND_PARAMS / 3);

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function distinctKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)];
}

export type SignalHistoryQuery = {
  routeKeys?: readonly string[];
  refusalKeys?: readonly string[];
};

export type SignalHistory = {
  servedRoutes: ServedRouteRecord[];
  refusalKeys: RefusalKeyRecord[];
};

export type SignalRunLease =
  | { status: 'acquired'; runId: string; expiresAtMs: number }
  | { status: 'busy'; expiresAtMs: number };

export type SignalRunCommit = {
  /** The lease `beginSignalRun` returned; a commit without the live lease writes nothing. */
  runId: string;
  nowMs: number;
  baseline: SignalBaselineRecord;
  /** Per-source baselines for the additional refusal sources; `vercel` is `baseline`. */
  sourceBaselines?: Partial<Record<RefusalSourceId, RefusalBaselineRecord>>;
  /** Episodes the run changed. */
  episodes: StoredEpisodeRecord[];
  servedSightings: ServedRouteSighting[];
  refusalSightings: RefusalKeySighting[];
  /** Deployments the run changed. */
  deployments: DeploymentRecord[];
};

/** One stored row as a validated episode, or null for a corrupt or outdated row. */
function parseEpisodeRow(row: typeof signalEpisodes.$inferSelect): StoredSignalEpisode | null {
  try {
    const stored: unknown = JSON.parse(row.episode_json);
    const finding: unknown = JSON.parse(row.finding_json);
    // Rows written before `baselineSeeded` existed hold a bare EpisodeState; newer rows wrap it.
    const wrapped =
      typeof stored === 'object' && stored !== null && 'episode' in stored
        ? (stored as { episode: unknown; baselineSeeded?: unknown })
        : { episode: stored, baselineSeeded: false };
    const parsed = StoredSignalEpisodeSchema.safeParse({
      episode: wrapped.episode,
      finding,
      dispatchedOpen: row.dispatched_open,
      ...(wrapped.baselineSeeded === true ? { baselineSeeded: true } : {}),
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class SignalStateDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // A pure read: it selects rows and writes nothing, so a replay returns the same snapshot.
    // The lease and commit methods stay unmarked: each replay would act on the lease again.
    retryable(this.prototype.loadSignalState, this.prototype.loadSignalHistory);
  }
  /* oxlint-enable typescript/unbound-method */

  private db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void ctx.blockConcurrencyWhile(() => {
      return migrate(this.db, migrations);
    });
  }

  /** Take the run lease, unless another run holds an unexpired one. */
  beginSignalRun(): SignalRunLease {
    const nowMs = Date.now();
    const held = this.db
      .select()
      .from(signalRunLease)
      .where(eq(signalRunLease.id, LEASE_ROW_ID))
      .get();
    if (held !== undefined && held.expires_at_ms > nowMs) {
      return { status: 'busy', expiresAtMs: held.expires_at_ms };
    }
    const lease = { run_id: crypto.randomUUID(), expires_at_ms: nowMs + SIGNAL_RUN_LEASE_MS };
    this.db
      .insert(signalRunLease)
      .values({ id: LEASE_ROW_ID, ...lease })
      .onConflictDoUpdate({ target: signalRunLease.id, set: lease })
      .run();
    return { status: 'acquired', runId: lease.run_id, expiresAtMs: lease.expires_at_ms };
  }

  /** Give the lease back early, for a run that stops without committing. */
  releaseSignalRun(runId: string): void {
    this.db
      .delete(signalRunLease)
      .where(and(eq(signalRunLease.id, LEASE_ROW_ID), eq(signalRunLease.run_id, runId)))
      .run();
  }

  /**
   * Load the state snapshot. Callers that need route/refusal history pass no options (the full
   * snapshot); a tick can skip the history tables and then fetch only the keys it needs once
   * telemetry is available.
   */
  loadSignalState(options: { includeHistory?: boolean } = {}): SignalStateSnapshot {
    const includeHistory = options.includeHistory !== false;
    const baselineRows = this.db.select().from(signalBaseline).all();
    const baseline = baselineRows.find(row => row.id === BASELINE_ROW_ID);
    const sourceBaselines: Partial<Record<RefusalSourceId, RefusalBaselineRecord>> = {};
    for (const source of EXTRA_REFUSAL_SOURCE_IDS) {
      const row = baselineRows.find(
        candidate => candidate.id === REFUSAL_SOURCE_BASELINE_ROW_IDS[source]
      );
      if (row !== undefined) {
        sourceBaselines[source] = {
          startedAtMs: row.started_at_ms,
          backfilledFromMs: row.backfilled_from_ms,
          backfillFailures: row.backfill_failures,
        };
      }
    }
    const episodes: StoredEpisodeRecord[] = [];
    for (const row of this.db.select().from(signalEpisodes).all()) {
      const parsed = parseEpisodeRow(row);
      // A corrupt row, or one from an older schema, cannot be replayed safely: it is left out
      // of the snapshot (never thrown) and overwritten the next time its fingerprint fires.
      if (parsed !== null) episodes.push({ fingerprint: row.fingerprint, ...parsed });
      else
        console.warn(
          JSON.stringify({ event: 'o11y.signal.state_row_invalid', fingerprint: row.fingerprint })
        );
    }
    return {
      baseline:
        baseline === undefined
          ? null
          : {
              startedAtMs: baseline.started_at_ms,
              backfilledFromMs: baseline.backfilled_from_ms,
              backfillFailures: baseline.backfill_failures,
              lastInvariantCompletedHourMs: baseline.last_invariant_completed_hour_ms,
            },
      ...(Object.keys(sourceBaselines).length === 0 ? {} : { sourceBaselines }),
      episodes,
      servedRoutes: includeHistory
        ? this.db
            .select()
            .from(signalServedRoutes)
            .all()
            .map(row => ({
              routeKey: row.route_key,
              firstSeenAtMs: row.first_seen_at_ms,
              lastOkAtMs: row.last_ok_at_ms,
            }))
        : [],
      refusalKeys: includeHistory
        ? this.db
            .select()
            .from(signalRefusalKeys)
            .all()
            .map(row => ({ refusalKey: row.refusal_key, firstSeenAtMs: row.first_seen_at_ms }))
        : [],
      deployments: this.db
        .select()
        .from(signalDeployments)
        .all()
        .map(row => ({
          project: row.project,
          deploymentId: row.deployment_id,
          startedAtMs: row.started_at_ms,
          priorDeploymentId: row.prior_deployment_id,
        })),
    };
  }

  /**
   * Fetch stored history rows only for the distinct keys telemetry actually needs, in bounded
   * IN-query chunks. Empty key lists issue no query at all.
   */
  loadSignalHistory(query: SignalHistoryQuery = {}): SignalHistory {
    const servedRoutes: ServedRouteRecord[] = [];
    for (const keys of chunked(distinctKeys(query.routeKeys ?? []), HISTORY_READ_CHUNK_SIZE)) {
      const rows = this.db
        .select({
          routeKey: signalServedRoutes.route_key,
          firstSeenAtMs: signalServedRoutes.first_seen_at_ms,
          lastOkAtMs: signalServedRoutes.last_ok_at_ms,
        })
        .from(signalServedRoutes)
        .where(inArray(signalServedRoutes.route_key, keys))
        .all();
      servedRoutes.push(...rows);
    }

    const refusalKeys: RefusalKeyRecord[] = [];
    for (const keys of chunked(distinctKeys(query.refusalKeys ?? []), HISTORY_READ_CHUNK_SIZE)) {
      const rows = this.db
        .select({
          refusalKey: signalRefusalKeys.refusal_key,
          firstSeenAtMs: signalRefusalKeys.first_seen_at_ms,
        })
        .from(signalRefusalKeys)
        .where(inArray(signalRefusalKeys.refusal_key, keys))
        .all();
      refusalKeys.push(...rows);
    }

    return { servedRoutes, refusalKeys };
  }

  /**
   * Apply one run's results atomically, release its lease, then prune history past its
   * retention. `stale` means the run no longer held the lease: nothing was written.
   */
  commitSignalRun(commit: SignalRunCommit): 'committed' | 'stale' {
    return this.ctx.storage.transactionSync(() => {
      const lease = this.db
        .select()
        .from(signalRunLease)
        .where(eq(signalRunLease.id, LEASE_ROW_ID))
        .get();
      if (
        lease === undefined ||
        lease.run_id !== commit.runId ||
        lease.expires_at_ms <= Date.now()
      ) {
        return 'stale';
      }
      this.db.delete(signalRunLease).where(eq(signalRunLease.id, LEASE_ROW_ID)).run();

      const baseline = {
        started_at_ms: commit.baseline.startedAtMs,
        backfilled_from_ms: commit.baseline.backfilledFromMs,
        backfill_failures: commit.baseline.backfillFailures,
        last_invariant_completed_hour_ms: commit.baseline.lastInvariantCompletedHourMs,
      };
      this.db
        .insert(signalBaseline)
        .values({ id: BASELINE_ROW_ID, ...baseline })
        .onConflictDoUpdate({ target: signalBaseline.id, set: baseline })
        .run();
      for (const source of EXTRA_REFUSAL_SOURCE_IDS) {
        const record = commit.sourceBaselines?.[source];
        if (record === undefined) continue;
        const values = {
          started_at_ms: record.startedAtMs,
          backfilled_from_ms: record.backfilledFromMs,
          backfill_failures: record.backfillFailures,
        };
        this.db
          .insert(signalBaseline)
          .values({ id: REFUSAL_SOURCE_BASELINE_ROW_IDS[source], ...values })
          .onConflictDoUpdate({ target: signalBaseline.id, set: values })
          .run();
      }

      for (const episode of commit.episodes) {
        // Validated on write as on read: a row the next load would reject is never stored, so
        // it cannot replace a good row and take its history with it.
        if (!isValidEpisodeWrite(episode)) {
          console.warn(
            JSON.stringify({
              event: 'o11y.signal.state_write_invalid',
              fingerprint: episode.fingerprint,
            })
          );
          continue;
        }
        const values = {
          state: episode.episode.state,
          episode_json: JSON.stringify({
            episode: episode.episode,
            baselineSeeded: episode.baselineSeeded === true,
          }),
          finding_json: JSON.stringify(episode.finding),
          dispatched_open: episode.dispatchedOpen,
          updated_at_ms: commit.nowMs,
        };
        this.db
          .insert(signalEpisodes)
          .values({ fingerprint: episode.fingerprint, ...values })
          .onConflictDoUpdate({ target: signalEpisodes.fingerprint, set: values })
          .run();
      }

      this.applyServedSightings(commit.servedSightings);
      this.applyRefusalSightings(commit.refusalSightings);

      for (const deployment of commit.deployments) {
        const values = {
          deployment_id: deployment.deploymentId,
          started_at_ms: deployment.startedAtMs,
          prior_deployment_id: deployment.priorDeploymentId,
        };
        this.db
          .insert(signalDeployments)
          .values({ project: deployment.project, ...values })
          .onConflictDoUpdate({ target: signalDeployments.project, set: values })
          .run();
      }

      // A closed episode outside the flap window carries no cycle that could
      // suppress a later notification, so it is indistinguishable from absent.
      this.db
        .delete(signalEpisodes)
        .where(
          and(
            eq(signalEpisodes.state, 'closed'),
            lt(signalEpisodes.updated_at_ms, closedEpisodeRetentionCutoffMs(commit.nowMs))
          )
        )
        .run();
      this.db
        .delete(signalServedRoutes)
        .where(lt(signalServedRoutes.last_seen_at_ms, servedRouteRetentionCutoffMs(commit.nowMs)))
        .run();
      this.db
        .delete(signalRefusalKeys)
        .where(lt(signalRefusalKeys.last_seen_at_ms, refusalKeyRetentionCutoffMs(commit.nowMs)))
        .run();
      return 'committed';
    });
  }

  /** Number of stored keys in a history table. */
  private historyKeyCount(table: typeof signalServedRoutes | typeof signalRefusalKeys): number {
    return this.db.select({ keys: count() }).from(table).get()?.keys ?? 0;
  }

  private logDroppedKeys(history: 'served_routes' | 'refusal_keys', dropped: number): void {
    if (dropped === 0) return;
    console.warn(JSON.stringify({ event: 'o11y.signal.history_keys_dropped', history, dropped }));
  }

  private loadStoredServedRoutes(keys: readonly string[]): Map<string, StoredServedRoute> {
    const stored = new Map<string, StoredServedRoute>();
    for (const chunk of chunked(keys, HISTORY_READ_CHUNK_SIZE)) {
      const rows = this.db
        .select()
        .from(signalServedRoutes)
        .where(inArray(signalServedRoutes.route_key, chunk))
        .all();
      for (const row of rows) {
        stored.set(row.route_key, {
          firstSeenAtMs: row.first_seen_at_ms,
          lastSeenAtMs: row.last_seen_at_ms,
          lastOkAtMs: row.last_ok_at_ms,
        });
      }
    }
    return stored;
  }

  private loadStoredRefusalKeys(keys: readonly string[]): Map<string, StoredRefusalKey> {
    const stored = new Map<string, StoredRefusalKey>();
    for (const chunk of chunked(keys, HISTORY_READ_CHUNK_SIZE)) {
      const rows = this.db
        .select()
        .from(signalRefusalKeys)
        .where(inArray(signalRefusalKeys.refusal_key, chunk))
        .all();
      for (const row of rows) {
        stored.set(row.refusal_key, {
          firstSeenAtMs: row.first_seen_at_ms,
          lastSeenAtMs: row.last_seen_at_ms,
        });
      }
    }
    return stored;
  }

  private applyServedSightings(sightings: readonly ServedRouteSighting[]): void {
    if (sightings.length === 0) return;
    const stored = this.loadStoredServedRoutes(
      distinctKeys(sightings.map(sighting => sighting.routeKey))
    );
    const { writes, dropped } = planServedRouteSightings({
      sightings,
      storedCount: this.historyKeyCount(signalServedRoutes),
      getStored: routeKey => stored.get(routeKey),
    });
    for (const chunk of chunked(writes, SERVED_ROUTE_WRITE_CHUNK_SIZE)) {
      this.db
        .insert(signalServedRoutes)
        .values(
          chunk.map(write => ({
            route_key: write.routeKey,
            first_seen_at_ms: write.firstSeenAtMs,
            last_seen_at_ms: write.lastSeenAtMs,
            last_ok_at_ms: write.lastOkAtMs,
          }))
        )
        .onConflictDoUpdate({
          target: signalServedRoutes.route_key,
          set: {
            first_seen_at_ms: sql`excluded.first_seen_at_ms`,
            last_seen_at_ms: sql`excluded.last_seen_at_ms`,
            last_ok_at_ms: sql`excluded.last_ok_at_ms`,
          },
        })
        .run();
    }
    this.logDroppedKeys('served_routes', dropped);
  }

  private applyRefusalSightings(sightings: readonly RefusalKeySighting[]): void {
    if (sightings.length === 0) return;
    const stored = this.loadStoredRefusalKeys(
      distinctKeys(sightings.map(sighting => sighting.refusalKey))
    );
    const { writes, dropped } = planRefusalKeySightings({
      sightings,
      storedCount: this.historyKeyCount(signalRefusalKeys),
      getStored: refusalKey => stored.get(refusalKey),
    });
    for (const chunk of chunked(writes, REFUSAL_KEY_WRITE_CHUNK_SIZE)) {
      this.db
        .insert(signalRefusalKeys)
        .values(
          chunk.map(write => ({
            refusal_key: write.refusalKey,
            first_seen_at_ms: write.firstSeenAtMs,
            last_seen_at_ms: write.lastSeenAtMs,
          }))
        )
        .onConflictDoUpdate({
          target: signalRefusalKeys.refusal_key,
          set: {
            first_seen_at_ms: sql`excluded.first_seen_at_ms`,
            last_seen_at_ms: sql`excluded.last_seen_at_ms`,
          },
        })
        .run();
    }
    this.logDroppedKeys('refusal_keys', dropped);
  }
}

type SignalStateDOEnv = {
  SIGNAL_STATE_DO: DurableObjectNamespace<SignalStateDO>;
};

export function getSignalStateDOStub(env: SignalStateDOEnv): DurableObjectStub<SignalStateDO> {
  return env.SIGNAL_STATE_DO.get(env.SIGNAL_STATE_DO.idFromName('global'));
}
