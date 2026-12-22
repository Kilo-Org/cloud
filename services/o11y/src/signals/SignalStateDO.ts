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
import { and, eq, lt } from 'drizzle-orm';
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

const DAY_MS = 24 * 60 * 60 * 1000;
/** Zero-success compares with 2xx responses of the prior 7 days. */
export const SERVED_ROUTE_RETENTION_MS = 7 * DAY_MS;
/** New-refusal compares with refusals of the prior 14 days. */
export const REFUSAL_KEY_RETENTION_MS = 14 * DAY_MS;
/**
 * A history timestamp is rewritten only once it is this stale: bounds per-run row writes. A
 * stored timestamp can lag the latest sighting by this much, so every retention cutoff adds it.
 */
export const HISTORY_REFRESH_MS = 60 * 60 * 1000;
/** Longer than any run (queries 15 s each, dispatch 25 s), shorter than the 5-minute cadence. */
export const SIGNAL_RUN_LEASE_MS = 4 * 60 * 1000;
const BASELINE_ROW_ID = 1;
const LEASE_ROW_ID = 1;

export type StoredEpisodeRecord = StoredSignalEpisode & { fingerprint: string };
export type ServedRouteRecord = {
  routeKey: string;
  firstSeenAtMs: number;
  lastOkAtMs: number | null;
};
export type RefusalKeyRecord = { refusalKey: string; firstSeenAtMs: number };
export type DeploymentRecord = {
  project: string;
  deploymentId: string;
  startedAtMs: number | null;
  priorDeploymentId: string | null;
};
export type SignalBaselineRecord = {
  startedAtMs: number;
  backfilledFromMs: number;
  backfillFailures: number;
  /** Start of the last UTC hour whose invariant check completed; null until one does. */
  lastInvariantCompletedHourMs: number | null;
};

export type SignalRunLease =
  | { status: 'acquired'; runId: string; expiresAtMs: number }
  | { status: 'busy'; expiresAtMs: number };

export type SignalStateSnapshot = {
  baseline: SignalBaselineRecord | null;
  episodes: StoredEpisodeRecord[];
  servedRoutes: ServedRouteRecord[];
  refusalKeys: RefusalKeyRecord[];
  deployments: DeploymentRecord[];
};

export type ServedRouteSighting = { routeKey: string; atMs: number; ok: boolean };
export type RefusalKeySighting = { refusalKey: string; atMs: number };

export type SignalRunCommit = {
  /** The lease `beginSignalRun` returned; a commit without the live lease writes nothing. */
  runId: string;
  nowMs: number;
  baseline: SignalBaselineRecord;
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
    const episode: unknown = JSON.parse(row.episode_json);
    const finding: unknown = JSON.parse(row.finding_json);
    const parsed = StoredSignalEpisodeSchema.safeParse({
      episode,
      finding,
      dispatchedOpen: row.dispatched_open,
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
    const baseline = this.db
      .select()
      .from(signalBaseline)
      .where(eq(signalBaseline.id, BASELINE_ROW_ID))
      .get();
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
          :             {
              startedAtMs: baseline.started_at_ms,
              backfilledFromMs: baseline.backfilled_from_ms,
              backfillFailures: baseline.backfill_failures,
              lastInvariantCompletedHourMs: baseline.last_invariant_completed_hour_ms,
            },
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

      for (const episode of commit.episodes) {
        // Validated on write as on read: a row the next load would reject is never stored, so
        // it cannot replace a good row and take its history with it.
        const valid = StoredSignalEpisodeSchema.safeParse({
          episode: episode.episode,
          finding: episode.finding,
          dispatchedOpen: episode.dispatchedOpen,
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
          episode_json: JSON.stringify(episode.episode),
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
    for (const [routeKey, next] of merged) {
      const stored = this.db
        .select()
        .from(signalServedRoutes)
        .where(eq(signalServedRoutes.route_key, routeKey))
        .get();
      if (stored === undefined) {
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
    for (const [refusalKey, next] of merged) {
      const stored = this.db
        .select()
        .from(signalRefusalKeys)
        .where(eq(signalRefusalKeys.refusal_key, refusalKey))
        .get();
      if (stored === undefined) {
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
  }
}

type SignalStateDOEnv = {
  SIGNAL_STATE_DO: DurableObjectNamespace<SignalStateDO>;
};

export function getSignalStateDOStub(env: SignalStateDOEnv): DurableObjectStub<SignalStateDO> {
  return env.SIGNAL_STATE_DO.get(env.SIGNAL_STATE_DO.idFromName('global'));
}
