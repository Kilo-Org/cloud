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
import { and, count, eq, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import migrations from './drizzle/migrations';
import { FLAP_WINDOW_MS } from './episode-machine';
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
  EXTRA_REFUSAL_SOURCE_IDS,
  HISTORY_REFRESH_MS,
  PRIMARY_REFUSAL_SOURCE_ID,
  REFUSAL_KEY_RETENTION_MS,
  REFUSAL_SOURCE_BASELINE_ROW_IDS,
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

/** Longer than any run (queries 15 s each, dispatch 25 s), shorter than the 5-minute cadence. */
export const SIGNAL_RUN_LEASE_MS = 4 * 60 * 1000;
/**
 * Bounds on the stored route and refusal history, whose keys come from request paths. All are far
 * above what the apps serve. Past one, new keys are dropped and every key already known stays.
 */
export const MAX_HISTORY_KEYS = 20_000;
export const MAX_NEW_HISTORY_KEYS_PER_RUN = 5_000;
export const MAX_HISTORY_KEY_CHARS = 512;
const BASELINE_ROW_ID = REFUSAL_SOURCE_BASELINE_ROW_IDS[PRIMARY_REFUSAL_SOURCE_ID];
const LEASE_ROW_ID = 1;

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

function isStale(stored: number | null, next: number): boolean {
  return stored === null || next - stored >= HISTORY_REFRESH_MS;
}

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
    retryable(this.prototype.loadSignalState);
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

  loadSignalState(): SignalStateSnapshot {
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
      servedRoutes: this.db
        .select()
        .from(signalServedRoutes)
        .all()
        .map(row => ({
          routeKey: row.route_key,
          firstSeenAtMs: row.first_seen_at_ms,
          lastOkAtMs: row.last_ok_at_ms,
        })),
      refusalKeys: this.db
        .select()
        .from(signalRefusalKeys)
        .all()
        .map(row => ({ refusalKey: row.refusal_key, firstSeenAtMs: row.first_seen_at_ms })),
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
        const valid = StoredSignalEpisodeSchema.safeParse({
          episode: episode.episode,
          finding: episode.finding,
          dispatchedOpen: episode.dispatchedOpen,
          ...(episode.baselineSeeded === true ? { baselineSeeded: true } : {}),
        });
        if (!valid.success) {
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
            lt(signalEpisodes.updated_at_ms, commit.nowMs - FLAP_WINDOW_MS)
          )
        )
        .run();
      this.db
        .delete(signalServedRoutes)
        .where(
          lt(
            signalServedRoutes.last_seen_at_ms,
            commit.nowMs - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS
          )
        )
        .run();
      this.db
        .delete(signalRefusalKeys)
        .where(
          lt(
            signalRefusalKeys.last_seen_at_ms,
            commit.nowMs - REFUSAL_KEY_RETENTION_MS - HISTORY_REFRESH_MS
          )
        )
        .run();
      return 'committed';
    });
  }

  /** How many keys one run may still add to a history table. */
  private newKeyBudget(table: typeof signalServedRoutes | typeof signalRefusalKeys): number {
    const stored = this.db.select({ keys: count() }).from(table).get()?.keys ?? 0;
    return Math.min(MAX_NEW_HISTORY_KEYS_PER_RUN, MAX_HISTORY_KEYS - stored);
  }

  private logDroppedKeys(history: 'served_routes' | 'refusal_keys', dropped: number): void {
    if (dropped === 0) return;
    console.warn(JSON.stringify({ event: 'o11y.signal.history_keys_dropped', history, dropped }));
  }

  private applyServedSightings(sightings: readonly ServedRouteSighting[]): void {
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
    let budget = this.newKeyBudget(signalServedRoutes);
    let dropped = 0;
    for (const [routeKey, next] of merged) {
      const stored = this.db
        .select()
        .from(signalServedRoutes)
        .where(eq(signalServedRoutes.route_key, routeKey))
        .get();
      if (stored === undefined) {
        if (budget <= 0 || routeKey.length > MAX_HISTORY_KEY_CHARS) {
          dropped += 1;
          continue;
        }
        budget -= 1;
        this.db
          .insert(signalServedRoutes)
          .values({
            route_key: routeKey,
            first_seen_at_ms: next.first,
            last_seen_at_ms: next.last,
            last_ok_at_ms: next.lastOk,
          })
          .run();
        continue;
      }
      const first = Math.min(stored.first_seen_at_ms, next.first);
      const refreshLast = isStale(stored.last_seen_at_ms, next.last);
      const refreshOk = next.lastOk !== null && isStale(stored.last_ok_at_ms, next.lastOk);
      if (first === stored.first_seen_at_ms && !refreshLast && !refreshOk) continue;
      this.db
        .update(signalServedRoutes)
        .set({
          first_seen_at_ms: first,
          last_seen_at_ms: Math.max(stored.last_seen_at_ms, next.last),
          last_ok_at_ms: refreshOk ? next.lastOk : stored.last_ok_at_ms,
        })
        .where(eq(signalServedRoutes.route_key, routeKey))
        .run();
    }
    this.logDroppedKeys('served_routes', dropped);
  }

  private applyRefusalSightings(sightings: readonly RefusalKeySighting[]): void {
    const merged = new Map<string, { first: number; last: number }>();
    for (const sighting of sightings) {
      const entry = merged.get(sighting.refusalKey);
      merged.set(sighting.refusalKey, {
        first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
        last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
      });
    }
    let budget = this.newKeyBudget(signalRefusalKeys);
    let dropped = 0;
    for (const [refusalKey, next] of merged) {
      const stored = this.db
        .select()
        .from(signalRefusalKeys)
        .where(eq(signalRefusalKeys.refusal_key, refusalKey))
        .get();
      if (stored === undefined) {
        if (budget <= 0 || refusalKey.length > MAX_HISTORY_KEY_CHARS) {
          dropped += 1;
          continue;
        }
        budget -= 1;
        this.db
          .insert(signalRefusalKeys)
          .values({
            refusal_key: refusalKey,
            first_seen_at_ms: next.first,
            last_seen_at_ms: next.last,
          })
          .run();
        continue;
      }
      const first = Math.min(stored.first_seen_at_ms, next.first);
      if (first === stored.first_seen_at_ms && !isStale(stored.last_seen_at_ms, next.last))
        continue;
      this.db
        .update(signalRefusalKeys)
        .set({
          first_seen_at_ms: first,
          last_seen_at_ms: Math.max(stored.last_seen_at_ms, next.last),
        })
        .where(eq(signalRefusalKeys.refusal_key, refusalKey))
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
