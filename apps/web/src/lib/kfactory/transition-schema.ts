import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { artifactPublications } from './handoff-schema';
import { kfactory, tasks } from './schema';

export const manualAssertions = kfactory.table(
  'manual_assertions',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    targetKind: text('target_kind').notNull(),
    unitId: text('unit_id'),
    conditionId: text('condition_id').notNull(),
    asserted: boolean().notNull(),
    version: integer().notNull(),
    namespace: text().notNull().default('planning'),
    contractPublicationId: uuid('contract_publication_id'),
    contractDocumentId: uuid('contract_document_id'),
    contractDocumentRevisionId: uuid('contract_document_revision_id'),
    environment: text('environment'),
    build: text('build'),
    actor: text().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'factory_manual_assertions_task_fk',
    }),
    foreignKey({
      columns: [table.taskId, table.contractPublicationId],
      foreignColumns: [artifactPublications.taskId, artifactPublications.id],
      name: 'factory_manual_assertions_publication_fk',
    }),
    foreignKey({
      columns: [
        table.contractPublicationId,
        table.contractDocumentId,
        table.contractDocumentRevisionId,
      ],
      foreignColumns: [
        artifactPublications.id,
        artifactPublications.documentId,
        artifactPublications.documentRevisionId,
      ],
      name: 'factory_manual_assertions_revision_fk',
    }),
    uniqueIndex('factory_manual_assertions_task_condition_version_unique')
      .on(table.taskId, table.conditionId, table.version)
      .where(sql`${table.targetKind} = 'task' and ${table.unitId} is null`),
    uniqueIndex('factory_manual_assertions_unit_condition_version_unique')
      .on(table.taskId, table.unitId, table.conditionId, table.version)
      .where(sql`${table.targetKind} = 'unit' and ${table.unitId} is not null`),
    index('factory_manual_assertions_latest_idx').on(
      table.ownerId,
      table.taskId,
      table.targetKind,
      table.unitId,
      table.conditionId,
      table.version.desc()
    ),
    check('factory_manual_assertion_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_manual_assertion_actor', sql`length(${table.actor}) > 0`),
    check(
      'factory_manual_assertion_condition',
      sql`length(${table.conditionId}) between 1 and 100`
    ),
    check('factory_manual_assertion_version', sql`${table.version} > 0`),
    check('factory_manual_assertion_namespace', sql`length(${table.namespace}) between 1 and 100`),
    check(
      'factory_manual_assertion_target',
      sql`(${table.targetKind} = 'task' and ${table.unitId} is null) or (${table.targetKind} = 'unit' and ${table.unitId} is not null and length(${table.unitId}) between 1 and 100)`
    ),
    check(
      'factory_manual_assertion_simulation',
      sql`(${table.contractPublicationId} is null and ${table.contractDocumentId} is null and ${table.contractDocumentRevisionId} is null and ${table.environment} is null and ${table.build} is null) or (${table.contractPublicationId} is not null and ${table.contractDocumentId} is not null and ${table.contractDocumentRevisionId} is not null and ${table.environment} is not null and length(${table.environment}) between 1 and 200 and ${table.build} is not null and length(${table.build}) between 1 and 200)`
    ),
    check(
      'factory_manual_assertion_withdrawn_check',
      sql`${table.asserted} or (${table.contractPublicationId} is null and ${table.contractDocumentId} is null and ${table.contractDocumentRevisionId} is null and ${table.environment} is null and ${table.build} is null)`
    ),
  ]
);
