import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  contentVersions,
  documentRevisions,
  documents,
  factory as kfactory,
  tasks,
} from '../factory/schema';

export const KFACTORY_IMPLEMENTATION_REF_KINDS = [
  'branch',
  'commit',
  'pull_request',
  'url',
  'ref',
] as const;
export type KFactoryImplementationRefKind = (typeof KFACTORY_IMPLEMENTATION_REF_KINDS)[number];
export type KFactoryImplementationRef = {
  kind: KFactoryImplementationRefKind;
  value: string;
};

export const artifactPublications = kfactory.table(
  'artifact_publications',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    producerUnitId: text('producer_unit_id').notNull(),
    documentId: uuid('document_id').notNull(),
    documentRevisionId: uuid('document_revision_id').notNull(),
    version: integer().notNull(),
    supersedesPublicationId: uuid('supersedes_publication_id'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_artifact_publications_task_identity_unique').on(table.taskId, table.id),
    unique('factory_artifact_publications_revision_identity_unique').on(
      table.id,
      table.documentId,
      table.documentRevisionId
    ),
    unique('factory_artifact_publications_producer_identity_unique').on(
      table.id,
      table.producerUnitId,
      table.taskId
    ),
    unique('factory_artifact_publications_document_version_unique').on(
      table.taskId,
      table.documentId,
      table.version
    ),
    uniqueIndex('factory_artifact_publications_supersedes_unique')
      .on(table.supersedesPublicationId)
      .where(sql`${table.supersedesPublicationId} is not null`),
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'factory_artifact_publications_task_fk',
    }),
    foreignKey({
      columns: [table.taskId, table.documentId],
      foreignColumns: [documents.taskId, documents.id],
      name: 'factory_artifact_publications_document_fk',
    }),
    foreignKey({
      columns: [table.documentId, table.documentRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: 'factory_artifact_publications_document_revision_fk',
    }),
    foreignKey({
      columns: [table.supersedesPublicationId],
      foreignColumns: [table.id],
      name: 'factory_artifact_publications_supersedes_fk',
    }),
    index('factory_artifact_publications_task_list_idx').on(
      table.ownerId,
      table.taskId,
      table.createdAt,
      table.id
    ),
    index('factory_artifact_publications_producer_idx').on(
      table.taskId,
      table.producerUnitId,
      table.createdAt,
      table.id
    ),
    index('factory_artifact_publications_document_idx').on(
      table.taskId,
      table.documentId,
      table.version
    ),
    check('factory_artifact_publication_owner', sql`length(${table.ownerId}) > 0`),
    check(
      'factory_artifact_publication_producer',
      sql`length(${table.producerUnitId}) between 1 and 100`
    ),
    check('factory_artifact_publication_version', sql`${table.version} > 0`),
    check('factory_artifact_publication_creator', sql`length(${table.createdBy}) > 0`),
  ]
);

export const artifactAcceptances = kfactory.table(
  'artifact_acceptances',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    publicationId: uuid('publication_id').notNull(),
    action: text().notNull(),
    actor: text().notNull(),
    version: integer().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_artifact_acceptances_publication_version_unique').on(
      table.publicationId,
      table.version
    ),
    foreignKey({
      columns: [table.taskId, table.publicationId],
      foreignColumns: [artifactPublications.taskId, artifactPublications.id],
      name: 'factory_artifact_acceptances_publication_fk',
    }),
    index('factory_artifact_acceptances_publication_idx').on(
      table.ownerId,
      table.taskId,
      table.publicationId,
      table.version
    ),
    check('factory_artifact_acceptance_action', sql`${table.action} in ('accept', 'withdraw')`),
    check('factory_artifact_acceptance_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_artifact_acceptance_actor', sql`length(${table.actor}) > 0`),
    check('factory_artifact_acceptance_version', sql`${table.version} > 0`),
  ]
);

export const artifactConsumptions = kfactory.table(
  'artifact_consumptions',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    consumerUnitId: text('consumer_unit_id').notNull(),
    publicationId: uuid('publication_id').notNull(),
    documentId: uuid('document_id').notNull(),
    documentRevisionId: uuid('document_revision_id').notNull(),
    version: integer().notNull(),
    attemptId: text('attempt_id'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_artifact_consumptions_task_identity_unique').on(table.taskId, table.id),
    unique('factory_artifact_consumptions_consumer_version_unique').on(
      table.taskId,
      table.consumerUnitId,
      table.documentId,
      table.version
    ),
    foreignKey({
      columns: [table.taskId, table.publicationId],
      foreignColumns: [artifactPublications.taskId, artifactPublications.id],
      name: 'factory_artifact_consumptions_publication_fk',
    }),
    foreignKey({
      columns: [table.publicationId, table.documentId, table.documentRevisionId],
      foreignColumns: [
        artifactPublications.id,
        artifactPublications.documentId,
        artifactPublications.documentRevisionId,
      ],
      name: 'factory_artifact_consumptions_revision_fk',
    }),
    index('factory_artifact_consumptions_task_list_idx').on(
      table.ownerId,
      table.taskId,
      table.createdAt,
      table.id
    ),
    index('factory_artifact_consumptions_publication_idx').on(
      table.taskId,
      table.publicationId,
      table.createdAt,
      table.id
    ),
    index('factory_artifact_consumptions_consumer_idx').on(
      table.taskId,
      table.consumerUnitId,
      table.documentId,
      table.version
    ),
    check('factory_artifact_consumption_owner', sql`length(${table.ownerId}) > 0`),
    check(
      'factory_artifact_consumption_consumer',
      sql`length(${table.consumerUnitId}) between 1 and 100`
    ),
    check('factory_artifact_consumption_version', sql`${table.version} > 0`),
    check(
      'factory_artifact_consumption_attempt',
      sql`${table.attemptId} is null or length(${table.attemptId}) between 1 and 200`
    ),
    check('factory_artifact_consumption_creator', sql`length(${table.createdBy}) > 0`),
  ]
);

export const artifactAcknowledgments = kfactory.table(
  'artifact_acknowledgments',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    consumptionId: uuid('consumption_id').notNull(),
    consumerUnitId: text('consumer_unit_id').notNull(),
    publicationId: uuid('publication_id').notNull(),
    documentId: uuid('document_id').notNull(),
    documentRevisionId: uuid('document_revision_id').notNull(),
    actor: text().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_artifact_acknowledgments_consumption_publication_unique').on(
      table.consumptionId,
      table.publicationId
    ),
    foreignKey({
      columns: [table.taskId, table.consumptionId],
      foreignColumns: [artifactConsumptions.taskId, artifactConsumptions.id],
      name: 'factory_artifact_acknowledgments_consumption_fk',
    }),
    foreignKey({
      columns: [table.taskId, table.publicationId],
      foreignColumns: [artifactPublications.taskId, artifactPublications.id],
      name: 'factory_artifact_acknowledgments_publication_fk',
    }),
    foreignKey({
      columns: [table.publicationId, table.documentId, table.documentRevisionId],
      foreignColumns: [
        artifactPublications.id,
        artifactPublications.documentId,
        artifactPublications.documentRevisionId,
      ],
      name: 'factory_artifact_acknowledgments_revision_fk',
    }),
    index('factory_artifact_acknowledgments_task_list_idx').on(
      table.ownerId,
      table.taskId,
      table.createdAt,
      table.id
    ),
    index('factory_artifact_acknowledgments_publication_idx').on(
      table.taskId,
      table.publicationId,
      table.createdAt,
      table.id
    ),
    check('factory_artifact_acknowledgment_owner', sql`length(${table.ownerId}) > 0`),
    check(
      'factory_artifact_acknowledgment_consumer',
      sql`length(${table.consumerUnitId}) between 1 and 100`
    ),
    check('factory_artifact_acknowledgment_actor', sql`length(${table.actor}) > 0`),
  ]
);

export const handoffs = kfactory.table(
  'handoffs',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    producerUnitId: text('producer_unit_id').notNull(),
    version: integer().notNull().default(1),
    currentRevisionId: uuid('current_revision_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_handoffs_task_identity_unique').on(table.taskId, table.id),
    unique('factory_handoffs_producer_identity_unique').on(
      table.id,
      table.producerUnitId,
      table.taskId
    ),
    unique('factory_handoffs_task_producer_unique').on(table.taskId, table.producerUnitId),
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'factory_handoffs_task_fk',
    }),
    index('factory_handoffs_task_list_idx').on(
      table.ownerId,
      table.taskId,
      table.createdAt,
      table.id
    ),
    check('factory_handoff_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_handoff_producer', sql`length(${table.producerUnitId}) between 1 and 100`),
    check('factory_handoff_version', sql`${table.version} > 0`),
  ]
);

export const handoffRevisions = kfactory.table(
  'handoff_revisions',
  {
    id: uuid().primaryKey(),
    handoffId: uuid('handoff_id').notNull(),
    taskId: uuid('task_id').notNull(),
    producerUnitId: text('producer_unit_id').notNull(),
    version: integer().notNull(),
    kind: text().notNull(),
    attemptId: text('attempt_id'),
    summaryContentId: uuid('summary_content_id').notNull(),
    notesContentId: uuid('notes_content_id').notNull(),
    implementationRefs: jsonb('implementation_refs')
      .$type<KFactoryImplementationRef[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_handoff_revisions_handoff_version_unique').on(table.handoffId, table.version),
    unique('factory_handoff_revisions_handoff_identity_unique').on(table.handoffId, table.id),
    unique('factory_handoff_revisions_producer_identity_unique').on(
      table.id,
      table.producerUnitId,
      table.taskId
    ),
    foreignKey({
      columns: [table.taskId, table.handoffId],
      foreignColumns: [handoffs.taskId, handoffs.id],
      name: 'factory_handoff_revisions_handoff_fk',
    }),
    foreignKey({
      columns: [table.handoffId, table.producerUnitId, table.taskId],
      foreignColumns: [handoffs.id, handoffs.producerUnitId, handoffs.taskId],
      name: 'factory_handoff_revisions_producer_fk',
    }),
    foreignKey({
      columns: [table.summaryContentId],
      foreignColumns: [contentVersions.id],
      name: 'factory_handoff_revisions_summary_content_fk',
    }),
    foreignKey({
      columns: [table.notesContentId],
      foreignColumns: [contentVersions.id],
      name: 'factory_handoff_revisions_notes_content_fk',
    }),
    index('factory_handoff_revisions_summary_content_idx').on(table.summaryContentId),
    index('factory_handoff_revisions_notes_content_idx').on(table.notesContentId),
    index('factory_handoff_revisions_handoff_idx').on(table.taskId, table.handoffId, table.version),
    check(
      'factory_handoff_revision_kind',
      sql`${table.kind} in ('intermediate', 'attempt', 'final')`
    ),
    check('factory_handoff_revision_version', sql`${table.version} > 0`),
    check(
      'factory_handoff_revision_attempt',
      sql`${table.attemptId} is null or length(${table.attemptId}) between 1 and 200`
    ),
    check(
      'factory_handoff_revision_refs',
      sql`jsonb_typeof(${table.implementationRefs}) = 'array' and jsonb_array_length(${table.implementationRefs}) <= 20`
    ),
    check('factory_handoff_revision_creator', sql`length(${table.createdBy}) > 0`),
  ]
);

export const handoffRevisionOutputs = kfactory.table(
  'handoff_revision_outputs',
  {
    revisionId: uuid('revision_id').notNull(),
    taskId: uuid('task_id').notNull(),
    producerUnitId: text('producer_unit_id').notNull(),
    position: integer().notNull(),
    publicationId: uuid('publication_id').notNull(),
    documentId: uuid('document_id').notNull(),
    documentRevisionId: uuid('document_revision_id').notNull(),
  },
  table => [
    primaryKey({ columns: [table.revisionId, table.publicationId] }),
    unique('factory_handoff_revision_outputs_position_unique').on(table.revisionId, table.position),
    foreignKey({
      columns: [table.revisionId, table.producerUnitId, table.taskId],
      foreignColumns: [
        handoffRevisions.id,
        handoffRevisions.producerUnitId,
        handoffRevisions.taskId,
      ],
      name: 'factory_handoff_revision_outputs_revision_fk',
    }),
    foreignKey({
      columns: [table.publicationId, table.producerUnitId, table.taskId],
      foreignColumns: [
        artifactPublications.id,
        artifactPublications.producerUnitId,
        artifactPublications.taskId,
      ],
      name: 'factory_handoff_revision_outputs_publication_producer_fk',
    }),
    foreignKey({
      columns: [table.publicationId, table.documentId, table.documentRevisionId],
      foreignColumns: [
        artifactPublications.id,
        artifactPublications.documentId,
        artifactPublications.documentRevisionId,
      ],
      name: 'factory_handoff_revision_outputs_revision_identity_fk',
    }),
    index('factory_handoff_revision_outputs_publication_idx').on(table.taskId, table.publicationId),
    check('factory_handoff_revision_output_position', sql`${table.position} >= 0`),
    check(
      'factory_handoff_revision_output_producer',
      sql`length(${table.producerUnitId}) between 1 and 100`
    ),
  ]
);

export const contextLinks = kfactory.table(
  'context_links',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    sourceUnitId: text('source_unit_id').notNull(),
    targetKind: text('target_kind').notNull(),
    targetUnitId: text('target_unit_id'),
    targetPublicationId: uuid('target_publication_id'),
    targetDocumentId: uuid('target_document_id'),
    targetDocumentRevisionId: uuid('target_document_revision_id'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'factory_context_links_task_fk',
    }),
    foreignKey({
      columns: [table.taskId, table.targetPublicationId],
      foreignColumns: [artifactPublications.taskId, artifactPublications.id],
      name: 'factory_context_links_publication_task_fk',
    }),
    foreignKey({
      columns: [table.targetPublicationId, table.targetDocumentId, table.targetDocumentRevisionId],
      foreignColumns: [
        artifactPublications.id,
        artifactPublications.documentId,
        artifactPublications.documentRevisionId,
      ],
      name: 'factory_context_links_publication_revision_fk',
    }),
    uniqueIndex('factory_context_links_unit_unique')
      .on(table.taskId, table.sourceUnitId, table.targetUnitId)
      .where(sql`${table.targetKind} = 'unit'`),
    uniqueIndex('factory_context_links_artifact_unique')
      .on(table.taskId, table.sourceUnitId, table.targetPublicationId)
      .where(sql`${table.targetKind} = 'artifact'`),
    index('factory_context_links_task_list_idx').on(
      table.ownerId,
      table.taskId,
      table.createdAt,
      table.id
    ),
    index('factory_context_links_source_idx').on(
      table.taskId,
      table.sourceUnitId,
      table.createdAt,
      table.id
    ),
    index('factory_context_links_target_unit_idx')
      .on(table.taskId, table.targetUnitId)
      .where(sql`${table.targetUnitId} is not null`),
    index('factory_context_links_target_publication_idx')
      .on(table.taskId, table.targetPublicationId)
      .where(sql`${table.targetPublicationId} is not null`),
    check('factory_context_link_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_context_link_source', sql`length(${table.sourceUnitId}) between 1 and 100`),
    check('factory_context_link_creator', sql`length(${table.createdBy}) > 0`),
    check(
      'factory_context_link_target',
      sql`(${table.targetKind} = 'unit' and ${table.targetUnitId} is not null and ${table.targetPublicationId} is null and ${table.targetDocumentId} is null and ${table.targetDocumentRevisionId} is null) or (${table.targetKind} = 'artifact' and ${table.targetUnitId} is null and ${table.targetPublicationId} is not null and ${table.targetDocumentId} is not null and ${table.targetDocumentRevisionId} is not null)`
    ),
  ]
);
