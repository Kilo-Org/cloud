import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { ALLOCATION_KINDS } from './allocation.js';

/**
 * The Sandbox DO stores exactly one allocation row (id `current`) and one row
 * per session route. The allocation row is the persisted reducer state plus the
 * provider pin (how to address and configure the physical sandbox) that must
 * survive eviction. The provider kind is owned by the pin, not by a separate
 * column. The route table is owned by routes.ts.
 */
export const allocation = sqliteTable('allocation', {
  id: text('id').primaryKey(),
  state: text('state', { enum: ALLOCATION_KINDS }).notNull(),
  allocation_id: text('allocation_id'),
  connection_id: text('connection_id'),
  provider_ref: text('provider_ref'),
  wrapper_id: text('wrapper_id'),
  last_frame_at: integer('last_frame_at'),
  last_activity_at: integer('last_activity_at'),
  create_deadline_at: integer('create_deadline_at'),
  first_connect_deadline_at: integer('first_connect_deadline_at'),
  /** Create attempts the current preparing episode made; see AllocationState. */
  create_attempt: integer('create_attempt').notNull().default(0),
  /** The bounded storage-preflight retry: window end, ladder position, pause. */
  create_storage_retry_until: integer('create_storage_retry_until'),
  create_storage_retry_count: integer('create_storage_retry_count').notNull().default(0),
  create_storage_retry_paused: integer('create_storage_retry_paused', { mode: 'boolean' })
    .notNull()
    .default(false),
  /** The bounded retryable startup-failure retry: window end and failures admitted. */
  startup_failure_retry_until: integer('startup_failure_retry_until'),
  startup_failure_retry_attempts: integer('startup_failure_retry_attempts').notNull().default(0),
  stop_attempt: integer('stop_attempt').notNull(),
  stop_pending: integer('stop_pending', { mode: 'boolean' }).notNull(),
  stop_at: integer('stop_at'),
  unconfirmed_provider_ref: text('unconfirmed_provider_ref'),
  provider_pin: text('provider_pin'),
});

export const routes = sqliteTable('routes', {
  session_id: text('session_id').primaryKey(),
  spec: text('spec').notNull(),
  // A reference to scope_grants.id, not a credential snapshot.
  grant: text('grant'),
  credential_source: text('credential_source'),
  /**
   * Retired repository snapshot key. Kept for the rollback window; no longer
   * written or read.
   */
  repo_key: text('repo_key'),
  /** JSON of the admitted environment reference; null when the session has none. */
  environment: text('environment'),
  state: text('state').notNull(),
  attempt_id: text('attempt_id').notNull(),
  attempt_deadline_at: integer('attempt_deadline_at'),
  reason: text('reason'),
  /**
   * The bounded workspace failure subtype of the failed route, or null. Null for
   * rows written before this column and cleared by the next attempt.
   */
  failure_subtype: text('failure_subtype'),
  billing_failure: text('billing_failure'),
  updated_at: integer('updated_at').notNull(),
});

export const scopeGrants = sqliteTable('scope_grants', {
  id: text('id').primaryKey(),
  grant: text('grant').notNull(),
});

export const networkSecretSnapshots = sqliteTable('network_secret_snapshots', {
  scope_id: text('scope_id').primaryKey(),
  secrets: text('secrets').notNull(),
});

export const workspaceDiskSnapshots = sqliteTable('workspace_disk_snapshots', {
  workspace_id: text('workspace_id').primaryKey(),
  data: text('data', { mode: 'json' }).notNull(),
});

export const workspaceDiskAllocation = sqliteTable('workspace_disk_allocation', {
  id: text('id').primaryKey(),
  data: text('data', { mode: 'json' }).notNull(),
});

export const workspaceArtifacts = sqliteTable('workspace_artifacts', {
  relative_path: text('relative_path').primaryKey(),
  object_key: text('object_key').notNull(),
  content_hash: text('content_hash').notNull(),
  size_bytes: integer('size_bytes').notNull(),
  content_type: text('content_type').notNull(),
  updated_at: integer('updated_at').notNull(),
});

export const workspaceArtifactOrphans = sqliteTable(
  'workspace_artifact_orphans',
  {
    object_key: text('object_key').primaryKey(),
    size_bytes: integer('size_bytes').notNull().default(0),
    queued_at: integer('queued_at').notNull(),
    /** Upload reservation expiry; null means a queued orphan without an in-flight upload. */
    reservation_expires_at: integer('reservation_expires_at'),
  },
  table => [
    index('workspace_artifact_orphans_queued_at_object_key_idx').on(
      table.queued_at,
      table.object_key
    ),
    index('workspace_artifact_orphans_reservation_expires_at_idx')
      .on(table.reservation_expires_at)
      .where(sql`${table.reservation_expires_at} IS NOT NULL`),
  ]
);

/**
 * The workspace the sandbox serves, independent of any chat route. A workspace
 * that has no chat yet has no route, so placement, harness, origin, idle
 * timeout and the preparation journal must live here. `id` is always `current`:
 * one sandbox serves exactly one workspace.
 */
export const workspaceSpec = sqliteTable('workspace_spec', {
  id: text('id').primaryKey(),
  workspace_id: text('workspace_id').notNull(),
  /** `sandbox_v1` (zero-chat allowed) or `legacy_chat_workspace`. */
  contract: text('contract').notNull(),
  /** The runtime harness pinned for this workspace; `kilo2` only. */
  harness: text('harness').notNull(),
  origin: text('origin'),
  idle_timeout_ms: integer('idle_timeout_ms'),
  /** JSON of the admitted workspace placement, payer and mode. */
  spec_json: text('spec_json').notNull(),
  /** Non-secret first preparation input, for a wake re-prepare. */
  prepare_spec_json: text('prepare_spec_json'),
  spec_revision: integer('spec_revision').notNull().default(0),
  desired_state: text('desired_state').notNull().default('stopped'),
  allocation_generation: text('allocation_generation'),
  prepare_attempt: integer('prepare_attempt').notNull().default(0),
  prepare_deadline_at: integer('prepare_deadline_at'),
  ready_generation: text('ready_generation'),
  setup_executed_generation: text('setup_executed_generation'),
  last_error: text('last_error'),
  updated_at: integer('updated_at').notNull(),
});

/** The least-privilege credential grant for a zero-chat preparation. */
export const workspacePrepareGrant = sqliteTable('workspace_prepare_grant', {
  id: text('id').primaryKey(),
  workspace_id: text('workspace_id').notNull(),
  issued_at: integer('issued_at').notNull(),
  expires_at: integer('expires_at').notNull(),
  /** Git host the grant authorizes; the token itself is never stored. */
  git_host: text('git_host'),
  /** Names (not values) of the network secrets the grant authorizes. */
  network_secret_names: text('network_secret_names').notNull(),
});

/**
 * The workspace's repository authority, one row: placeholder aliases and the contained
 * capabilities behind them, bound to one allocation. The sandbox receives only the aliases.
 */
export const workspaceScmGrant = sqliteTable('workspace_scm_grant', {
  id: text('id').primaryKey(),
  workspace_id: text('workspace_id').notNull(),
  allocation_id: text('allocation_id').notNull(),
  expires_at: integer('expires_at').notNull(),
  grant_json: text('grant_json').notNull(),
});

/**
 * Durable process handles. The wrapper owns the live processes and their disk
 * rings; this table is the eviction-proof record the DO reconciles from the
 * wrapper's hello/heartbeat inventory. The idle check reads it, never memory.
 */
export const sandboxProcesses = sqliteTable(
  'sandbox_processes',
  {
    pid: text('pid').primaryKey(),
    idempotency_key: text('idempotency_key'),
    request_sha256: text('request_sha256'),
    argv_json: text('argv_json').notNull(),
    cwd: text('cwd'),
    status: text('status').notNull(),
    allocation_generation: text('allocation_generation'),
    started_at: integer('started_at'),
    ended_at: integer('ended_at'),
    exit_code: integer('exit_code'),
    signal: text('signal'),
    timed_out: integer('timed_out', { mode: 'boolean' }).notNull().default(false),
    error: text('error'),
    last_seq: integer('last_seq').notNull().default(0),
    pending_signal: text('pending_signal'),
    pending_signal_expires_at: integer('pending_signal_expires_at'),
    pending_signal_request_id: text('pending_signal_request_id'),
    updated_at: integer('updated_at').notNull(),
  },
  table => [
    index('sandbox_processes_idempotency_key_idx').on(table.idempotency_key),
    index('sandbox_processes_status_ended_at_idx').on(table.status, table.ended_at),
    index('sandbox_processes_pending_signal_idx')
      .on(table.status, table.pending_signal)
      .where(sql`${table.pending_signal} IS NOT NULL`),
    index('sandbox_processes_pending_signal_request_id_idx')
      .on(table.pending_signal_request_id)
      .where(sql`${table.pending_signal_request_id} IS NOT NULL`),
  ]
);
