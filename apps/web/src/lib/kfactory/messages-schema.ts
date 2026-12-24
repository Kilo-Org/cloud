import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  foreignKey,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { contentVersions, documentRevisions, documents, tasks } from './factory-adapter';

const factorySchema = pgSchema('factory');

export const kfactoryMessages = factorySchema.table(
  'messages',
  {
    id: uuid('id').primaryKey(),
    sequence: bigserial('sequence', { mode: 'number' }).notNull(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    kind: text('kind').notNull(),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id').notNull(),
    sourceUnitId: text('source_unit_id'),
    targetUnitId: text('target_unit_id'),
    replyToMessageId: uuid('reply_to_message_id'),
    threadId: uuid('thread_id').notNull(),
    documentId: uuid('document_id'),
    documentRevisionId: uuid('document_revision_id'),
    bodyContentId: uuid('body_content_id').notNull(),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_messages_sequence_unique').on(table.sequence),
    unique('factory_messages_task_identity_unique').on(table.taskId, table.id),
    index('factory_messages_owner_task_cursor_idx').on(table.ownerId, table.taskId, table.sequence),
    index('factory_messages_task_thread_seq_idx').on(table.taskId, table.threadId, table.sequence),
    index('factory_messages_task_target_seq_idx')
      .on(table.taskId, table.targetUnitId, table.sequence)
      .where(sql`${table.targetUnitId} is not null`),
    index('factory_messages_task_source_seq_idx')
      .on(table.taskId, table.sourceUnitId, table.sequence)
      .where(sql`${table.sourceUnitId} is not null`),
    index('factory_messages_task_reply_seq_idx')
      .on(table.taskId, table.replyToMessageId, table.sequence)
      .where(sql`${table.replyToMessageId} is not null`),
    foreignKey({
      name: 'factory_messages_task_fk',
      columns: [table.taskId],
      foreignColumns: [tasks.id],
    }),
    foreignKey({
      name: 'factory_messages_thread_fk',
      columns: [table.taskId, table.threadId],
      foreignColumns: [table.taskId, table.id],
    }),
    foreignKey({
      name: 'factory_messages_reply_fk',
      columns: [table.taskId, table.replyToMessageId],
      foreignColumns: [table.taskId, table.id],
    }),
    foreignKey({
      name: 'factory_messages_document_fk',
      columns: [table.taskId, table.documentId],
      foreignColumns: [documents.taskId, documents.id],
    }),
    foreignKey({
      name: 'factory_messages_document_revision_fk',
      columns: [table.documentId, table.documentRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
    }),
    foreignKey({
      name: 'factory_messages_body_content_fk',
      columns: [table.bodyContentId],
      foreignColumns: [contentVersions.id],
    }),
    check('factory_messages_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_messages_actor_id', sql`length(${table.actorId}) > 0`),
    check('factory_messages_actor_kind', sql`${table.actorKind} in ('user', 'factory')`),
    check(
      'factory_messages_kind',
      sql`${table.kind} in ('update', 'question', 'reply', 'blocker', 'result')`
    ),
    check(
      'factory_messages_source_unit',
      sql`${table.sourceUnitId} is null or length(${table.sourceUnitId}) between 1 and 100`
    ),
    check(
      'factory_messages_target_unit',
      sql`${table.targetUnitId} is null or length(${table.targetUnitId}) between 1 and 100`
    ),
    check('factory_messages_version', sql`${table.version} > 0`),
    check(
      'factory_messages_reply_kind',
      sql`(${table.kind} = 'reply' and ${table.replyToMessageId} is not null) or (${table.kind} <> 'reply' and ${table.replyToMessageId} is null)`
    ),
    check(
      'factory_messages_thread_root',
      sql`(${table.replyToMessageId} is null and ${table.threadId} = ${table.id}) or (${table.replyToMessageId} is not null)`
    ),
    check(
      'factory_messages_document_pair',
      sql`(${table.documentId} is null and ${table.documentRevisionId} is null) or (${table.documentId} is not null and ${table.documentRevisionId} is not null)`
    ),
  ]
);
