import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { FactoryWorkflowDefinition } from './workflows';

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
    configurationId: uuid('configuration_id'),
    revisionId: uuid('revision_id'),
    version: integer(),
  },
  table => [
    index('factory_journal_owner_cursor_idx').on(table.ownerId, table.timestamp, table.id),
    index('factory_journal_configuration_cursor_idx')
      .on(table.ownerId, table.configurationId, table.timestamp, table.id)
      .where(sql`${table.configurationId} is not null`),
    check(
      'factory_journal_actor_kind',
      sql`${table.actorKind} is null or ${table.actorKind} in ('user', 'factory')`
    ),
    check('factory_journal_owner', sql`${table.ownerId} is null or length(${table.ownerId}) > 0`),
    check('factory_journal_version', sql`${table.version} is null or ${table.version} > 0`),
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

export const configurations = factory.table(
  'configurations',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    version: integer().notNull().default(1),
    currentRevisionId: uuid('current_revision_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    index('factory_configurations_owner_idx').on(table.ownerId, table.createdAt, table.id),
    check('factory_configuration_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_configuration_version', sql`${table.version} > 0`),
  ]
);

export const configurationRevisions = factory.table(
  'configuration_revisions',
  {
    id: uuid().primaryKey(),
    configurationId: uuid('configuration_id')
      .notNull()
      .references(() => configurations.id),
    version: integer().notNull(),
    promptContentId: uuid('prompt_content_id')
      .notNull()
      .references(() => contentVersions.id),
    workflow: jsonb('workflow').$type<FactoryWorkflowDefinition>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_configuration_revisions_version_unique').on(
      table.configurationId,
      table.version
    ),
    unique('factory_configuration_revisions_identity_unique').on(table.configurationId, table.id),
    index('factory_configuration_revisions_prompt_content_idx').on(table.promptContentId),
    check('factory_configuration_revision_version', sql`${table.version} > 0`),
    check(
      'factory_configuration_revision_workflow',
      sql`${table.workflow} is null or jsonb_typeof(${table.workflow}) = 'object'`
    ),
  ]
);

export const configurationRevisionSkills = factory.table(
  'configuration_revision_skills',
  {
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => configurationRevisions.id),
    name: text().notNull(),
    contentId: uuid('content_id')
      .notNull()
      .references(() => contentVersions.id),
  },
  table => [
    primaryKey({ columns: [table.revisionId, table.name] }),
    index('factory_configuration_skills_content_idx').on(table.contentId),
    check('factory_configuration_skill_name', sql`length(${table.name}) between 1 and 100`),
  ]
);
