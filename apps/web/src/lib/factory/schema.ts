import { sql } from 'drizzle-orm';
import { check, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const factory = pgSchema('factory');
export const factoryRole = factory.enum('role', ['factory_user']);
export const instructionState = factory.enum('instruction_state', [
  'pending',
  'ready',
  'abandoned',
]);

// Historical enrollment only. Keep the table in the migration schema, never in authorization.
export const factoryAccessGrants = factory.table('access_grants', {
  userId: text('user_id').primaryKey(),
  role: factoryRole().notNull().default('factory_user'),
});

export const factoryJournal = factory.table('journal', {
  id: uuid().defaultRandom().primaryKey(),
  timestamp: timestamp({ withTimezone: true }).defaultNow().notNull(),
  actor: text().notNull(),
  action: text().notNull(),
  target: text().notNull(),
  outcome: text().notNull(),
  planId: text('plan_id'),
});

export const instructionVersions = factory.table(
  'instruction_versions',
  {
    id: uuid().primaryKey(),
    objectKey: text('object_key').notNull().unique(),
    state: instructionState().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    check(
      'factory_instruction_key',
      sql`${table.objectKey} = 'instructions/' || ${table.id}::text`
    ),
  ]
);

export const attemptInstructions = factory.table('attempt_instructions', {
  attemptId: text('attempt_id').primaryKey(),
  versionId: uuid('version_id')
    .notNull()
    .references(() => instructionVersions.id),
});
