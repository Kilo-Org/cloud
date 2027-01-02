import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Producer binding, committed position, and usage counters. The object holds at
 * most one row (`key` = 1). A row with `deleted_at` set is the permanent
 * tombstone; no code path removes this row.
 *
 * A hosted session is authoritative only through its authenticated producer
 * lease: `producer_epoch` and `hosted_allocation_id` fence every write, and a
 * null `source_id` is a bindable slot, never an authorization.
 */
export const session = sqliteTable('session', {
  key: integer('key').primaryKey(),
  session_id: text('session_id').notNull(),
  tenant_type: text('tenant_type', { enum: ['user', 'organization'] }).notNull(),
  tenant_id: text('tenant_id').notNull(),
  creator_id: text('creator_id').notNull(),
  /** Null before the first authenticated runner binds its capture lineage. */
  source_id: text('source_id'),
  /**
   * Monotone write-lease fence. Defaults to epoch 0 while unbound; hosted `precreate` and `adopt`
   * start at epoch 1 when an `allocationID` is provided.
   */
  producer_epoch: integer('producer_epoch').notNull().default(0),
  /** The hosted allocation that currently owns the lease; null for a local session. */
  hosted_allocation_id: text('hosted_allocation_id'),
  /** Last committed compare-and-set transition, so a lost reply replays idempotently. */
  last_transition_id: text('last_transition_id'),
  /** Accepted batches since the last producer transition; the receipt tail's true size. */
  run_batches: integer('run_batches').notNull().default(0),
  /** `idle_90d` auto-expires; `hosted_explicit` waits for an explicit hosted deletion. */
  retention_policy: text('retention_policy', { enum: ['idle_90d', 'hosted_explicit'] })
    .notNull()
    .default('idle_90d'),
  cloud_agent_session_id: text('cloud_agent_session_id'),
  created_on_platform: text('created_on_platform'),
  /** A user rename; it takes precedence over both the CLI title and any generated title. */
  title_override: text('title_override'),
  /** A control-plane generated fallback title; yields to a user rename or real CLI entity title. */
  generated_title: text('generated_title'),
  last_activity_at: integer('last_activity_at'),
  position: integer('position').notNull(),
  revision: integer('revision').notNull(),
  batches: integer('batches').notNull(),
  entity_count: integer('entity_count').notNull(),
  inline_bytes: integer('inline_bytes').notNull(),
  blob_bytes: integer('blob_bytes').notNull(),
  tenant_lease: integer('tenant_lease').notNull().default(0),
  created_at: integer('created_at').notNull(),
  updated_at: integer('updated_at').notNull(),
  /**
   * Registration anchors empty sessions. Accepted batches, blob commits, and producer status
   * transitions (`setStatus`) refresh it; hosted status updates (`setHostedStatus`) do not.
   */
  last_write_at: integer('last_write_at').notNull().default(0),
  deleted_at: integer('deleted_at'),
});

/** Session-local principal grants; only the creator receives an owner grant today. */
export const sessionRoles = sqliteTable('session_roles', {
  principal_id: text('principal_id').primaryKey(),
  role: text('role', { enum: ['owner', 'viewer', 'editor'] }).notNull(),
});

export const sessionStatus = sqliteTable('session_status', {
  key: integer('key').primaryKey(),
  value: text('value').notNull(),
  version: integer('version').notNull(),
  updated_at: integer('updated_at').notNull(),
});

/** Current portable entities. A row holds an inline JSON value or a blob reference. */
export const entities = sqliteTable(
  'entities',
  {
    kind: text('kind').notNull(),
    id: text('id').notNull(),
    revision: integer('revision').notNull(),
    value: text('value'),
    blob_hash: text('blob_hash'),
    blob_bytes: integer('blob_bytes'),
    inline_bytes: integer('inline_bytes').notNull(),
  },
  table => [
    primaryKey({ columns: [table.kind, table.id] }),
    index('entities_blob_hash_idx')
      .on(table.blob_hash)
      .where(sql`${table.blob_hash} IS NOT NULL`),
  ]
);

/** Bounded tail of durable batch receipts, keyed by the producer batch ID. */
export const receipts = sqliteTable(
  'receipts',
  {
    batch_id: text('batch_id').primaryKey(),
    digest: text('digest').notNull(),
    after: integer('after').notNull(),
    through: integer('through').notNull(),
    revision: integer('revision').notNull(),
    changes: integer('changes').notNull(),
    committed_at: integer('committed_at').notNull(),
  },
  table => [index('receipts_through_idx').on(table.through)]
);

/**
 * One row per upload attempt. A hash has at most one live (ready or unreferenced) row, while a
 * fenced attempt keeps its own cleanup row until its window ends: the replacement producer's
 * attempt has a different R2 key, so both rows can name the same hash.
 * Each attempt has its own R2 key; unfinished attempts and unreferenced blobs
 * retain their deadline until cleanup deletes the object and releases the row.
 */
export const blobs = sqliteTable(
  'blobs',
  {
    hash: text('hash').notNull(),
    attempt: text('attempt').notNull(),
    /** The producer lease epoch that reserved this attempt; a later epoch fences it. */
    producer_epoch: integer('producer_epoch').notNull().default(0),
    bytes: integer('bytes').notNull(),
    state: text('state', { enum: ['pending', 'unreferenced', 'ready', 'cleaning'] }).notNull(),
    deadline: integer('deadline').notNull(),
    created_at: integer('created_at').notNull(),
  },
  table => [
    primaryKey({ columns: [table.hash, table.attempt] }),
    index('blobs_cleanup_idx')
      .on(table.deadline, table.hash)
      .where(sql`${table.state} <> 'ready'`),
    index('blobs_pending_epoch_idx')
      .on(table.producer_epoch, table.bytes)
      .where(sql`${table.state} = 'pending'`),
  ]
);
