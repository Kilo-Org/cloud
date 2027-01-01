import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import {
  ENVIRONMENT_BUILD_OUTCOMES,
  ENVIRONMENT_BUILD_PUBLIC_STATES,
  type EnvironmentBuildOutcome,
  type EnvironmentBuildPublicState,
} from '../shared/environment-build-status.js';

/**
 * Durable SQLite of one `EnvironmentBuild` Durable Object (one per environment
 * id). PostgreSQL stays authoritative for configuration and access; this DO owns
 * build records, admission, progress, deadlines, cleanup and the published
 * snapshot descriptor. Nothing here is mirrored to PostgreSQL.
 */

export const BUILD_STATES = ENVIRONMENT_BUILD_PUBLIC_STATES;
export type BuildState = EnvironmentBuildPublicState;

export const BUILD_OUTCOMES = ENVIRONMENT_BUILD_OUTCOMES;
export type BuildOutcome = EnvironmentBuildOutcome;

export const BUILD_TRIGGERS = ['manual', 'session'] as const;
export type BuildTrigger = (typeof BUILD_TRIGGERS)[number];

/** Who admitted a build's compute. A `sandbox_v1` build rechecks its entitlement while it runs. */
export const BUILD_ADMISSIONS = ['sandbox_v1'] as const;
export type BuildAdmission = (typeof BUILD_ADMISSIONS)[number];

/**
 * One build. `state` is the single execution state; while `stopping`, `outcome`
 * holds the terminal state the build enters once cleanup is confirmed. Inputs
 * are immutable after admission; the encrypted secrets are cleared once the
 * allocation is gone.
 */
export const builds = sqliteTable(
  'builds',
  {
    id: text('id').primaryKey(),
    request_id: text('request_id').notNull(),
    revision: integer('revision').notNull(),
    trigger: text('trigger', { enum: BUILD_TRIGGERS }).notNull(),
    actor_user_id: text('actor_user_id').notNull(),
    /** JSON: reference, repository path, commands and plaintext variables. */
    input: text('input').notNull(),
    /** JSON envelopes; null once the builder allocation ended. */
    encrypted_secrets: text('encrypted_secrets'),
    network_secret_grants: text('network_secret_grants'),
    instance: text('instance').notNull(),
    /** SHA-256 of the selected runtime release descriptor; null for the baked image. */
    runtime_release: text('runtime_release'),
    state: text('state', { enum: BUILD_STATES }).notNull(),
    outcome: text('outcome', { enum: BUILD_OUTCOMES }),
    failure_reason: text('failure_reason'),
    failure_detail: text('failure_detail'),
    /** Builder allocation; written before the provider request is issued. */
    allocation_id: text('allocation_id'),
    credential_hash: text('credential_hash'),
    launched_at: integer('launched_at'),
    last_heartbeat_at: integer('last_heartbeat_at'),
    last_event_sequence: integer('last_event_sequence'),
    runner_step: text('runner_step'),
    source_commit: text('source_commit'),
    source_branch: text('source_branch'),
    setup_duration_ms: integer('setup_duration_ms'),
    /** Written before the capture request; the capture result is read back by it. */
    capture_id: text('capture_id'),
    /** JSON of the stored capture result. */
    capture_result: text('capture_result'),
    /**
     * JSON of non-secret provider reconciliation markers for a builder whose
     * provider keeps no per-build record of its own (AWS EC2). Null for native.
     */
    provider_state: text('provider_state'),
    /** JSON of a V2 build: the commit and branch each repository was cloned at, for display. */
    pin_group: text('pin_group'),
    /** The `/v1` admission that entitled this build, or null for a legacy caller. */
    admission: text('admission', { enum: BUILD_ADMISSIONS }),
    /** JSON of the fresh billing admission recorded when the build launched. */
    billing_admission: text('billing_admission'),
    cleanup_attempts: integer('cleanup_attempts').notNull(),
    cleanup_error: text('cleanup_error'),
    next_cleanup_at: integer('next_cleanup_at'),
    log_seq: integer('log_seq').notNull(),
    log_bytes: integer('log_bytes').notNull(),
    log_truncated: integer('log_truncated', { mode: 'boolean' }).notNull(),
    /** JSON map of stage name to epoch ms. */
    stage_times: text('stage_times').notNull(),
    created_at: integer('created_at').notNull(),
    deadline_at: integer('deadline_at').notNull(),
    finished_at: integer('finished_at'),
  },
  table => [
    uniqueIndex('builds_request_id').on(table.request_id),
    index('builds_state').on(table.state),
    index('builds_created_at').on(table.created_at),
  ]
);

/**
 * Receipts for admitted `sandbox_v1` build requests, including requests coalesced onto an
 * active build. Legacy requests (no `admission`) do not get a receipt. Receipts expire after
 * `BUILD_REQUEST_RECEIPT_TTL_MS` (24 hours): `acceptedBuild` enforces the TTL on lookup and
 * `requestBuild` prunes expired receipts. If history pruning has removed the referenced build,
 * the receipt still resolves as pruned (`acceptedBuild` returns `{ kind: 'pruned' }` and
 * `requestBuild` rejects with `not_found`) so retries do not start a fresh admission.
 */
export const buildRequests = sqliteTable('build_requests', {
  request_id: text('request_id').primaryKey(),
  build_id: text('build_id').notNull(),
  created_at: integer('created_at').notNull(),
});

/** Redacted output lines of one build, bounded per build. */
export const buildLogs = sqliteTable(
  'build_logs',
  {
    build_id: text('build_id').notNull(),
    seq: integer('seq').notNull(),
    text: text('text').notNull(),
  },
  table => [primaryKey({ columns: [table.build_id, table.seq] })]
);

/**
 * Published snapshot state. Row `id = 'current'` holds the single active published snapshot
 * descriptor; it is replaced atomically on publication and cleared on expiry or deletion.
 * Rows keyed `cleanup:<buildId>` hold pending snapshot cleanup entries (`{ snapshot, nextAt }`).
 * `BuildStore.prune()` retains the `buildId` referenced by `current` and every
 * `cleanup:<buildId>` entry, so those builds and their logs are not pruned until cleanup
 * completes.
 */
export const publishedSnapshot = sqliteTable('published_snapshot', {
  id: text('id').primaryKey(),
  descriptor: text('descriptor').notNull(),
});

/** Automatic-build backoff per configuration revision. */
export const autoAttempts = sqliteTable('auto_attempts', {
  revision: integer('revision').primaryKey(),
  failures: integer('failures').notNull(),
  last_failure_at: integer('last_failure_at'),
  last_admitted_at: integer('last_admitted_at'),
});

/**
 * The environment this DO serves (`id = 'current'`). A recorded deletion stops
 * every later admission and publication, so a late callback cannot recreate it.
 */
export const environmentRecord = sqliteTable('environment', {
  id: text('id').primaryKey(),
  environment_id: text('environment_id').notNull(),
  deleted_at: integer('deleted_at'),
});

/**
 * A recent session start's read of this environment's network secrets. Cleanup keeps the
 * environment's SSM parameters while a marker is live, so a read that has not registered its
 * session yet cannot lose its secrets. One row per owner; the alarm deletes it at expiry, so an
 * environment that never runs a build still cleans itself up.
 */
export const secretReads = sqliteTable(
  'secret_reads',
  {
    owner_type: text('owner_type', { enum: ['user', 'organization'] }).notNull(),
    owner_id: text('owner_id').notNull(),
    expires_at: integer('expires_at').notNull(),
  },
  table => [primaryKey({ columns: [table.owner_type, table.owner_id] })]
);
