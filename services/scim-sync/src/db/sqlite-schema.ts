import { index, sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';

/**
 * The loop's state. Six tables, each answering one operator question: where
 * the stream is, what it is stuck on, how long each directory may hold it, what
 * it gave up on, which directories it gave up on, and what it did with every
 * event it reached.
 */

/**
 * `cursor` is the id of the last event every call of which succeeded, and
 * `seed_cursor` is the `WORKOS_EVENT_CURSOR` value that produced it. Keeping
 * the seed is what lets an unchanged var leave live state alone while a changed
 * one resets the stream: see `decideCursor`.
 */
export const syncState = sqliteTable('sync_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/**
 * The one event the loop is currently stuck on. At most one row: the stream is
 * consumed serially, so a held event blocks everything behind it. Deleted the
 * moment that event applies.
 */
export const eventFailures = sqliteTable('event_failures', {
  event_id: text('event_id').primaryKey(),
  event_type: text('event_type').notNull(),
  attempts: integer('attempts').notNull(),
  last_class: text('last_class').notNull(),
  last_status: integer('last_status'),
  last_error: text('last_error').notNull(),
  first_failed_at: integer('first_failed_at').notNull(),
  last_attempt_at: integer('last_attempt_at').notNull(),
});

/**
 * The one conflict window a directory has open, and the event whose conflict
 * opened it.
 *
 * The loop holds a single environment-wide cursor, and `event_failures`
 * measures a hold per event. This table measures the same hold per directory:
 * once `first_conflict_at` is a budget old, that directory's events have used
 * their stream time, and its later conflicts park at once.
 *
 * The window belongs to the one event that opened it and closes when that event
 * applies. Nothing else removes it: not another event of the directory
 * applying, and not a `dsync.activated` that binds the directory's
 * organization. Only an operator cursor reset clears every window, so the
 * directory's stream time stays what it has already spent.
 */
export const directoryConflicts = sqliteTable('directory_conflicts', {
  directory_id: text('directory_id').primaryKey(),
  event_id: text('event_id').notNull(),
  first_conflict_at: integer('first_conflict_at').notNull(),
});

/**
 * Directories whose `dsync.activated` the loop parked. Such a directory has no
 * bound organization, and this row lets the loop park its
 * `directory_not_found` conflicts at once. Cleared by an activation that
 * applies, or by an operator cursor reset.
 */
export const parkedActivations = sqliteTable('parked_activations', {
  directory_id: text('directory_id').primaryKey(),
  parked_at: integer('parked_at').notNull(),
});

/**
 * Every event the loop has reached, with how it settled. One row per WorkOS
 * event id, written when the loop first sees the event and updated on every
 * later attempt, so an operator can answer "was this event processed, and what
 * did it do?" from the database rather than from log retention.
 *
 * `result` is `applied`, `parked`, or `held`; `completed_at` is null while an
 * event is still held. `detail` is the parsed 2xx body for an applied event
 * (the revoke-all route's `kiloUserId` and `revokedOrganizationIds`, an upsert's
 * `id` and `created`), which is what connects an event to the rows it changed.
 *
 * `payload` is the complete WorkOS event, including the directory user's email,
 * name, and raw attributes. It is the copy the operator asked for; the event is
 * already stored by WorkOS and this Worker has no HTTP ingress. Rows are kept
 * for `EVENT_LOG_RETENTION_MS` from `last_attempt_at`, then pruned by the alarm.
 */
export const eventLog = sqliteTable(
  'event_log',
  {
    event_id: text('event_id').primaryKey(),
    event_type: text('event_type').notNull(),
    directory_id: text('directory_id'),
    event_created_at: text('event_created_at').notNull(),
    first_seen_at: integer('first_seen_at').notNull(),
    last_attempt_at: integer('last_attempt_at').notNull(),
    completed_at: integer('completed_at'),
    result: text('result').notNull(),
    class: text('class'),
    status: integer('status'),
    code: text('code'),
    reason: text('reason'),
    attempts: integer('attempts').notNull(),
    detail: text('detail'),
    payload: text('payload').notNull(),
  },
  table => [
    index('event_log_last_attempt_idx').on(table.last_attempt_at),
    index('event_log_directory_idx').on(table.directory_id),
  ]
);

/**
 * Events the loop gave up on and stepped over. Nothing reads these back: they
 * exist so that an event the directory can never satisfy is recoverable by an
 * operator rather than silently lost, and so `/status` can report a count.
 *
 * A row is kept for `PARKED_EVENT_RETENTION_MS` from its `parked_at`, so the
 * table holds the skips of the last 30 days. The alarm deletes rows past that
 * window, the index on `parked_at` makes the delete a range query, and
 * `/status` counts retained rows only, which is the number an operator can
 * still act on.
 */
export const parkedEvents = sqliteTable(
  'parked_events',
  {
    event_id: text('event_id').primaryKey(),
    event_type: text('event_type').notNull(),
    class: text('class').notNull(),
    status: integer('status'),
    error: text('error').notNull(),
    attempts: integer('attempts').notNull(),
    parked_at: integer('parked_at').notNull(),
  },
  table => [index('parked_events_parked_at_idx').on(table.parked_at)]
);
