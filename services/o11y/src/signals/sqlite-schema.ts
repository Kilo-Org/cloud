import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** One bounded snapshot, independent of the product signal lease and alert cooldowns. */
export const usageIngestHealth = sqliteTable('usage_ingest_health', {
  id: integer('id').primaryKey(),
  state: text('state').notNull(),
});

/** One row per signal fingerprint: its episode state and the finding a close payload reuses. */
export const signalEpisodes = sqliteTable('signal_episodes', {
  fingerprint: text('fingerprint').primaryKey(),
  /** `episode_json`'s `state`, so closed episodes can be pruned without parsing JSON. */
  state: text('state').notNull(),
  episode_json: text('episode_json').notNull(),
  finding_json: text('finding_json').notNull(),
  /** An open POST returned 2xx; the close POST is owed only then. */
  dispatched_open: integer('dispatched_open', { mode: 'boolean' }).notNull(),
  updated_at_ms: integer('updated_at_ms').notNull(),
});

/** `servedKey`s seen in the last 7 days: zero-success's "worked before" and "first seen" history. */
export const signalServedRoutes = sqliteTable('signal_served_routes', {
  route_key: text('route_key').primaryKey(),
  first_seen_at_ms: integer('first_seen_at_ms').notNull(),
  last_seen_at_ms: integer('last_seen_at_ms').notNull(),
  last_ok_at_ms: integer('last_ok_at_ms'),
});

/** Refusal identities (surface plus refusal key) seen in the last 14 days: new-refusal's prior history. */
export const signalRefusalKeys = sqliteTable('signal_refusal_keys', {
  refusal_key: text('refusal_key').primaryKey(),
  first_seen_at_ms: integer('first_seen_at_ms').notNull(),
  last_seen_at_ms: integer('last_seen_at_ms').notNull(),
});

/** The production deployment serving each Vercel project, for release-delta. */
export const signalDeployments = sqliteTable('signal_deployments', {
  project: text('project').primaryKey(),
  deployment_id: text('deployment_id').notNull(),
  /** Null for the deployment found serving on the first run: its start is unknown. */
  started_at_ms: integer('started_at_ms'),
  prior_deployment_id: text('prior_deployment_id'),
});

/** Baseline bookkeeping: when collection started and how far back the history backfill reached. */
export const signalBaseline = sqliteTable('signal_baseline', {
  id: integer('id').primaryKey(),
  started_at_ms: integer('started_at_ms').notNull(),
  backfilled_from_ms: integer('backfilled_from_ms').notNull(),
  /** Consecutive failed reads of the next backfill slice; the slice is skipped at the limit. */
  backfill_failures: integer('backfill_failures').notNull().default(0),
  /**
   * Start (epoch ms) of the last UTC hour whose invariant check completed.
   * Null until the first check completes; an unavailable check never writes it.
   */
  last_invariant_completed_hour_ms: integer('last_invariant_completed_hour_ms'),
});

/** The one run allowed to dispatch and commit: an overlapping tick finds the lease held and stops. */
export const signalRunLease = sqliteTable('signal_run_lease', {
  id: integer('id').primaryKey(),
  run_id: text('run_id').notNull(),
  expires_at_ms: integer('expires_at_ms').notNull(),
});
