import { sql } from 'drizzle-orm';
import { MESSAGE_ITEM_ID_RANGE } from '@kilocode/session-ingest-contracts';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { CLOUD_WAKEUP_MODES, CLOUD_WAKEUP_STATES } from '../../shared/cloud-wakeup.js';
import { SESSION_MESSAGE_STATES } from './messages.js';

export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    execution_id: text('execution_id').notNull(),
    session_id: text('session_id').notNull(),
    stream_event_type: text('stream_event_type').notNull(),
    payload: text('payload').notNull(),
    timestamp: integer('timestamp').notNull(),
    entity_id: text('entity_id').unique(),
    mutation_cursor: integer('mutation_cursor').notNull().default(0),
  },
  table => [
    index('idx_events_execution').on(table.execution_id),
    index('idx_events_type').on(table.stream_event_type),
    index('idx_events_timestamp').on(table.timestamp),
    index('idx_events_id_execution').on(table.id, table.execution_id),
    index('idx_events_mutation_cursor').on(table.mutation_cursor),
    index('idx_events_preparation_attempt_mutation_cursor')
      .on(table.stream_event_type, table.mutation_cursor, table.id)
      .where(
        sql`${table.stream_event_type} = 'preparing' AND ${table.entity_id} >= 'preparation/attempt/' AND ${table.entity_id} < 'preparation/attempt0'`
      ),
    index('idx_events_prunable_mutation_cursor')
      .on(table.mutation_cursor, table.entity_id)
      .where(
        sql`${table.entity_id} IS NULL OR (${table.entity_id} >= 'worktree-changes/' AND ${table.entity_id} < 'worktree-changes0') OR (${table.entity_id} >= 'workspace-artifacts/' AND ${table.entity_id} < 'workspace-artifacts0')`
      ),
    index('idx_events_kilocode_removals')
      .on(
        table.session_id,
        sql`json_extract(${table.payload}, '$.event')`,
        sql`json_extract(${table.payload}, '$.properties.messageID')`
      )
      .where(
        sql`${table.stream_event_type} = 'kilocode' AND json_valid(${table.payload}) AND (json_extract(${table.payload}, '$.event') = 'message.removed' OR json_extract(${table.payload}, '$.event') = 'message.part.removed')`
      ),
    index('idx_events_kilo2_messages')
      .on(
        table.session_id,
        sql`json_extract(${table.payload}, '$.properties.sessionID')`,
        sql`json_extract(${table.payload}, '$.properties.message.time.created')`,
        sql`json_extract(${table.payload}, '$.properties.message.id')`,
        table.id,
        table.mutation_cursor,
        sql`octet_length(${table.payload})`
      )
      .where(
        sql`${table.stream_event_type} = 'kilocode' AND ${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)} AND json_valid(${table.payload}) AND json_extract(${table.payload}, '$.event') = 'conversation.message.updated'`
      ),
    index('idx_events_malformed_messages')
      .on(table.session_id)
      .where(
        sql`${table.stream_event_type} = 'kilocode' AND ${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)} AND json_valid(${table.payload}) = 0`
      ),
    index('idx_events_messages_session_id')
      .on(table.session_id, table.id)
      .where(
        sql`${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)}`
      ),
    index('idx_events_messages_parent_id')
      .on(
        table.session_id,
        sql`json_extract(${table.payload}, '$.properties.sessionID')`,
        sql`json_extract(${table.payload}, '$.properties.parentID')`,
        table.id,
        table.entity_id,
        sql`json_valid(${table.payload})`
      )
      .where(
        sql`${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)} AND json_valid(${table.payload}) AND json_extract(${table.payload}, '$.properties.parentID') IS NOT NULL`
      ),
    index('idx_events_v1_messages_parent_id')
      .on(
        table.session_id,
        sql`json_extract(${table.payload}, '$.properties.info.sessionID')`,
        sql`json_extract(${table.payload}, '$.properties.info.parentID')`,
        table.id,
        table.entity_id
      )
      .where(
        sql`${table.stream_event_type} = 'kilocode' AND ${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)} AND json_valid(${table.payload}) AND json_extract(${table.payload}, '$.event') = 'message.updated' AND json_extract(${table.payload}, '$.properties.info.role') = 'assistant' AND json_extract(${table.payload}, '$.properties.info.parentID') IS NOT NULL`
      ),
    index('idx_events_v1_messages_legacy_parent_id')
      .on(
        table.session_id,
        sql`json_extract(${table.payload}, '$.properties.sessionID')`,
        sql`json_extract(${table.payload}, '$.properties.info.parentID')`,
        table.id,
        table.entity_id
      )
      .where(
        sql`${table.stream_event_type} = 'kilocode' AND ${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)} AND json_valid(${table.payload}) AND json_extract(${table.payload}, '$.event') = 'message.updated' AND json_extract(${table.payload}, '$.properties.info.role') = 'assistant' AND json_extract(${table.payload}, '$.properties.info.parentID') IS NOT NULL AND json_type(${table.payload}, '$.properties.info.sessionID') IS NOT 'text'`
      ),
    index('idx_events_v1_messages')
      .on(
        table.session_id,
        sql`json_extract(${table.payload}, '$.properties.info.sessionID')`,
        sql`case when json_type(${table.payload}, '$.properties.info.time.created') in ('integer', 'real') then json_extract(${table.payload}, '$.properties.info.time.created') else 0 end`,
        sql`case when json_type(${table.payload}, '$.properties.info.id') = 'text' and length(cast(json_extract(${table.payload}, '$.properties.info.id') as blob)) between 1 and 256 then json_extract(${table.payload}, '$.properties.info.id') else '' end`,
        table.id,
        table.mutation_cursor,
        sql`length(cast(json_extract(${table.payload}, '$.properties.info') as blob))`
      )
      .where(
        sql`${table.stream_event_type} = 'kilocode' AND ${table.entity_id} >= ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.start}'`)} AND ${table.entity_id} < ${sql.raw(`'${MESSAGE_ITEM_ID_RANGE.end}'`)} AND json_valid(${table.payload}) AND json_extract(${table.payload}, '$.event') = 'message.updated'`
      ),
  ]
);

export const eventMutationCursor = sqliteTable('event_mutation_cursor', {
  id: integer('id').primaryKey(),
  cursor: integer('cursor').notNull().default(0),
});

export const historyImport = sqliteTable(
  'history_import',
  {
    entity_id: text('entity_id').primaryKey(),
    kilo_session_id: text('kilo_session_id').notNull().default(''),
    payload: text('payload').notNull(),
    timestamp: integer('timestamp').notNull(),
  },
  table => [
    index('idx_history_import_scope_timestamp_entity').on(
      table.kilo_session_id,
      table.timestamp,
      table.entity_id
    ),
  ]
);

export const sessionCostTotals = sqliteTable(
  'session_cost_totals',
  {
    session_id: text('session_id').notNull(),
    kilo_session_id: text('kilo_session_id').notNull(),
    total_dollars: real('total_dollars').notNull(),
  },
  table => [primaryKey({ columns: [table.session_id, table.kilo_session_id] })]
);

export const costBackfillState = sqliteTable('cost_backfill_state', {
  id: integer('id').primaryKey(),
  cursor: integer('cursor').notNull().default(0),
  complete: integer('complete').notNull().default(0),
});

export const cloudAgentChildSessions = sqliteTable('cloud_agent_child_sessions', {
  child_session_id: text('child_session_id').primaryKey(),
  initial_message_id: text('initial_message_id'),
  worktree_id: text('worktree_id'),
  created_at: integer('created_at').notNull(),
});

export const controlPlaneMessages = sqliteTable('control_plane_messages', {
  message_id: text('message_id').primaryKey(),
  intent: text('intent').notNull(),
  state: text('state', { enum: SESSION_MESSAGE_STATES }).notNull(),
  created_at: integer('created_at').notNull(),
  accepted_at: integer('accepted_at'),
  settled_at: integer('settled_at'),
  reason: text('reason'),
  billing_failure: text('billing_failure'),
  container: text('container'),
  settlement: text('settlement'),
});

export const cloudWakeups = sqliteTable(
  'cloud_wakeups',
  {
    id: text('id').primaryKey(),
    callId: text('call_id').notNull().unique(),
    messageId: text('message_id').notNull().unique(),
    dueAt: integer('due_at').notNull(),
    nextAttemptAt: integer('next_attempt_at').notNull(),
    prompt: text('prompt').notNull(),
    mode: text('mode', { enum: CLOUD_WAKEUP_MODES }).notNull(),
    state: text('state', { enum: CLOUD_WAKEUP_STATES }).notNull(),
    failure: text('failure'),
  },
  table => [
    uniqueIndex('cloud_wakeups_one_pending')
      .on(table.state)
      .where(sql`${table.state} = 'pending'`),
  ]
);
