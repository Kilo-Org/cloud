import { sql } from 'drizzle-orm';
import {
  check,
  index,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const factory = pgSchema('factory');
export const factoryRole = factory.enum('role', ['factory_user']);
export const instructionState = factory.enum('instruction_state', [
  'pending',
  'ready',
  'abandoned',
]);
export const contentState = factory.enum('content_state', ['pending', 'ready', 'abandoned']);

// Historical enrollment only. Keep the table in the migration schema, never in authorization.
export const factoryAccessGrants = factory.table('access_grants', {
  userId: text('user_id').primaryKey(),
  role: factoryRole().notNull().default('factory_user'),
});

export const factoryJournal = factory.table(
  'journal',
  {
    id: uuid().defaultRandom().primaryKey(),
    timestamp: timestamp({ withTimezone: true }).defaultNow().notNull(),
    ownerId: text('owner_id'),
    actor: text().notNull(),
    actorKind: text('actor_kind'),
    action: text().notNull(),
    target: text().notNull(),
    outcome: text().notNull(),
    planId: text('plan_id'),
  },
  table => [
    index('factory_journal_owner_cursor_idx').on(table.ownerId, table.timestamp, table.id),
    check(
      'factory_journal_actor_kind',
      sql`${table.actorKind} is null or ${table.actorKind} in ('user', 'factory')`
    ),
    check('factory_journal_owner', sql`${table.ownerId} is null or length(${table.ownerId}) > 0`),
  ]
);

export const instructionVersions = factory.table(
  'instruction_versions',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id'),
    objectKey: text('object_key').notNull().unique(),
    state: instructionState().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    check(
      'factory_instruction_key',
      sql`${table.objectKey} = 'instructions/' || ${table.id}::text`
    ),
    check(
      'factory_instruction_owner',
      sql`${table.ownerId} is null or length(${table.ownerId}) > 0`
    ),
  ]
);

export const contentVersions = factory.table(
  'content_versions',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    objectKey: text('object_key').notNull().unique(),
    state: contentState().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    check('factory_content_key', sql`${table.objectKey} = 'content/' || ${table.id}::text`),
    check('factory_content_owner', sql`length(${table.ownerId}) > 0`),
    index('factory_content_cleanup_idx')
      .on(table.createdAt, table.id)
      .where(sql`${table.state} in ('pending', 'abandoned')`),
  ]
);

export const idempotencyRecords = factory.table(
  'idempotency_records',
  {
    ownerId: text('owner_id').notNull(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.ownerId, table.scope, table.key] }),
    check('factory_idempotency_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_idempotency_scope', sql`length(${table.scope}) > 0`),
    check('factory_idempotency_key', sql`length(${table.key}) > 0`),
    check('factory_idempotency_hash', sql`length(${table.requestHash}) = 64`),
  ]
);

export const attemptInstructions = factory.table(
  'attempt_instructions',
  {
    attemptId: text('attempt_id').primaryKey(),
    versionId: uuid('version_id')
      .notNull()
      .references(() => instructionVersions.id),
  },
  table => [index('factory_attempt_instructions_version_idx').on(table.versionId)]
);
