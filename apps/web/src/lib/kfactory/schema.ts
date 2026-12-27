import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { KFactoryWorkflowDefinition } from './workflows';

export const kfactory = pgSchema('factory');
export const kfactoryRole = kfactory.enum('role', ['factory_user']);
export const instructionState = kfactory.enum('instruction_state', [
  'pending',
  'ready',
  'abandoned',
]);
export const contentState = kfactory.enum('content_state', ['pending', 'ready', 'abandoned']);
export const profileBindingStatus = kfactory.enum('profile_binding_status', [
  'pending_create',
  'connected',
]);
export const profilePublicationStatus = kfactory.enum('profile_publication_status', [
  'pending',
  'confirmed',
  'partial',
]);
export const profileManagedItemKind = kfactory.enum('profile_managed_item_kind', [
  'instruction',
  'skill',
]);

// Historical enrollment only. Keep the table in the migration schema, never in authorization.
export const kfactoryAccessGrants = kfactory.table('access_grants', {
  userId: text('user_id').primaryKey(),
  role: kfactoryRole().notNull().default('factory_user'),
});

export const kfactoryJournal = kfactory.table(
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
    taskId: uuid('task_id'),
    taskRevisionId: uuid('task_revision_id'),
    documentId: uuid('document_id'),
    documentRevisionId: uuid('document_revision_id'),
    unitId: text('unit_id'),
    conditionId: text('condition_id'),
    transitionId: text('transition_id'),
    fromState: text('from_state'),
    toState: text('to_state'),
    evidence: jsonb('evidence').$type<Record<string, unknown>>(),
    version: integer(),
  },
  table => [
    index('factory_journal_owner_cursor_idx').on(table.ownerId, table.timestamp, table.id),
    index('factory_journal_configuration_cursor_idx')
      .on(table.ownerId, table.configurationId, table.timestamp, table.id)
      .where(sql`${table.configurationId} is not null`),
    index('factory_journal_task_cursor_idx')
      .on(table.ownerId, table.taskId, table.timestamp, table.id)
      .where(sql`${table.taskId} is not null`),
    check(
      'factory_journal_actor_kind',
      sql`${table.actorKind} is null or ${table.actorKind} in ('user', 'factory')`
    ),
    check('factory_journal_owner', sql`${table.ownerId} is null or length(${table.ownerId}) > 0`),
    check(
      'factory_journal_unit',
      sql`${table.unitId} is null or length(${table.unitId}) between 1 and 100`
    ),
    check(
      'factory_journal_condition',
      sql`${table.conditionId} is null or length(${table.conditionId}) between 1 and 100`
    ),
    check(
      'factory_journal_transition',
      sql`${table.transitionId} is null or length(${table.transitionId}) between 1 and 100`
    ),
    check(
      'factory_journal_from_state',
      sql`${table.fromState} is null or length(${table.fromState}) between 1 and 100`
    ),
    check(
      'factory_journal_to_state',
      sql`${table.toState} is null or length(${table.toState}) between 1 and 100`
    ),
    check('factory_journal_version', sql`${table.version} is null or ${table.version} > 0`),
  ]
);

export const instructionVersions = kfactory.table(
  'instruction_versions',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id'),
    objectKey: text('object_key').notNull().unique(),
    state: instructionState().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    index('factory_instruction_versions_owner_idx').on(table.ownerId, table.createdAt, table.id),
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

export const contentVersions = kfactory.table(
  'content_versions',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    objectKey: text('object_key').notNull().unique(),
    state: contentState().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    index('factory_content_versions_owner_idx').on(table.ownerId, table.createdAt, table.id),
    check('factory_content_key', sql`${table.objectKey} = 'content/' || ${table.id}::text`),
    check('factory_content_owner', sql`length(${table.ownerId}) > 0`),
    index('factory_content_cleanup_idx')
      .on(table.createdAt, table.id)
      .where(sql`${table.state} in ('pending', 'abandoned')`),
  ]
);

export const idempotencyRecords = kfactory.table(
  'idempotency_records',
  {
    ownerId: text('owner_id').notNull(),
    actorId: text('actor_id').notNull().default(''),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.ownerId, table.actorId, table.scope, table.key] }),
    check('factory_idempotency_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_idempotency_scope', sql`length(${table.scope}) > 0`),
    check('factory_idempotency_key', sql`length(${table.key}) > 0`),
    check('factory_idempotency_hash', sql`length(${table.requestHash}) = 64`),
  ]
);

export const attemptInstructions = kfactory.table(
  'attempt_instructions',
  {
    attemptId: text('attempt_id').primaryKey(),
    versionId: uuid('version_id')
      .notNull()
      .references(() => instructionVersions.id),
  },
  table => [index('factory_attempt_instructions_version_idx').on(table.versionId)]
);

export const configurations = kfactory.table(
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

export const configurationRevisions = kfactory.table(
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
    workflow: jsonb('workflow').$type<KFactoryWorkflowDefinition>(),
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

export const configurationRevisionSkills = kfactory.table(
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

export const configurationProfileBindings = kfactory.table(
  'configuration_profile_bindings',
  {
    configurationId: uuid('configuration_id')
      .primaryKey()
      .references(() => configurations.id),
    ownerId: text('owner_id').notNull(),
    profileId: uuid('profile_id').notNull(),
    status: profileBindingStatus('status').notNull(),
    pendingProfileName: text('pending_profile_name'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_configuration_profile_bindings_profile_unique').on(table.profileId),
    check('factory_profile_binding_owner', sql`length(${table.ownerId}) > 0`),
    check(
      'factory_profile_binding_pending',
      sql`(${table.status} = 'pending_create' and ${table.pendingProfileName} is not null and length(${table.pendingProfileName}) between 1 and 100) or (${table.status} = 'connected' and ${table.pendingProfileName} is null)`
    ),
  ]
);

export const configurationProfileManagedItems = kfactory.table(
  'configuration_profile_managed_items',
  {
    configurationId: uuid('configuration_id')
      .notNull()
      .references(() => configurationProfileBindings.configurationId),
    kind: profileManagedItemKind('kind').notNull(),
    name: text('name').notNull(),
    cloudId: uuid('cloud_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.configurationId, table.kind, table.name] }),
    unique('factory_configuration_profile_managed_cloud_unique').on(table.kind, table.cloudId),
    check('factory_profile_managed_item_name', sql`length(${table.name}) between 1 and 100`),
  ]
);

export const configurationProfilePublications = kfactory.table(
  'configuration_profile_publications',
  {
    configurationId: uuid('configuration_id')
      .primaryKey()
      .references(() => configurationProfileBindings.configurationId),
    ownerId: text('owner_id').notNull(),
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => configurationRevisions.id),
    status: profilePublicationStatus('status').notNull(),
    confirmedRevisionId: uuid('confirmed_revision_id').references(() => configurationRevisions.id),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    index('factory_configuration_profile_publications_revision_idx').on(table.revisionId),
    check('factory_profile_publication_owner', sql`length(${table.ownerId}) > 0`),
    check(
      'factory_profile_publication_confirmed_pair',
      sql`(${table.confirmedRevisionId} is null) = (${table.confirmedAt} is null)`
    ),
    check(
      'factory_profile_publication_confirmed_status',
      sql`${table.status} <> 'confirmed' or ${table.confirmedRevisionId} is not distinct from ${table.revisionId}`
    ),
  ]
);

export const tasks = kfactory.table(
  'tasks',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    version: integer().notNull().default(1),
    currentRevisionId: uuid('current_revision_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    index('factory_tasks_owner_idx').on(table.ownerId, table.createdAt, table.id),
    check('factory_task_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_task_version', sql`${table.version} > 0`),
  ]
);

export const taskRevisions = kfactory.table(
  'task_revisions',
  {
    id: uuid().primaryKey(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id),
    version: integer().notNull(),
    promptContentId: uuid('prompt_content_id')
      .notNull()
      .references(() => contentVersions.id),
    configurationId: uuid('configuration_id').notNull(),
    configurationRevisionId: uuid('configuration_revision_id').notNull(),
    machineVersion: integer('machine_version').notNull().default(1),
    taskState: text('task_state').notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_task_revisions_version_unique').on(table.taskId, table.version),
    unique('factory_task_revisions_identity_unique').on(table.taskId, table.id),
    index('factory_task_revisions_prompt_content_idx').on(table.promptContentId),
    foreignKey({
      columns: [table.configurationId, table.configurationRevisionId],
      foreignColumns: [configurationRevisions.configurationId, configurationRevisions.id],
      name: 'factory_task_revisions_configuration_revision_fk',
    }),
    check('factory_task_revision_version', sql`${table.version} > 0`),
    check('factory_task_revision_machine_version', sql`${table.machineVersion} > 0`),
    check('factory_task_revision_task_state', sql`length(${table.taskState}) between 1 and 100`),
  ]
);

export const taskRevisionMilestones = kfactory.table(
  'task_revision_milestones',
  {
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => taskRevisions.id),
    milestoneId: text('milestone_id').notNull(),
    position: integer().notNull(),
    planContentId: uuid('plan_content_id').references(() => contentVersions.id),
    exitCriteriaContentId: uuid('exit_criteria_content_id').references(() => contentVersions.id),
    outline: boolean().notNull().default(false),
  },
  table => [
    primaryKey({ columns: [table.revisionId, table.milestoneId] }),
    unique('factory_task_milestones_position_unique').on(table.revisionId, table.position),
    index('factory_task_milestones_plan_content_idx').on(table.planContentId),
    index('factory_task_milestones_exit_content_idx').on(table.exitCriteriaContentId),
    check('factory_task_milestone_id', sql`length(${table.milestoneId}) between 1 and 100`),
    check('factory_task_milestone_position', sql`${table.position} >= 0`),
  ]
);

export const taskRevisionUnits = kfactory.table(
  'task_revision_units',
  {
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => taskRevisions.id),
    unitId: text('unit_id').notNull(),
    milestoneId: text('milestone_id'),
    position: integer().notNull(),
    descriptionContentId: uuid('description_content_id')
      .notNull()
      .references(() => contentVersions.id),
    machineVersion: integer('machine_version').notNull().default(1),
    state: text().notNull().default('pending'),
    version: integer().notNull().default(1),
  },
  table => [
    primaryKey({ columns: [table.revisionId, table.unitId] }),
    unique('factory_task_units_position_unique').on(table.revisionId, table.position),
    index('factory_task_units_description_content_idx').on(table.descriptionContentId),
    foreignKey({
      columns: [table.revisionId, table.milestoneId],
      foreignColumns: [taskRevisionMilestones.revisionId, taskRevisionMilestones.milestoneId],
      name: 'factory_task_units_milestone_fk',
    }),
    check('factory_task_unit_id', sql`length(${table.unitId}) between 1 and 100`),
    check('factory_task_unit_position', sql`${table.position} >= 0`),
    check('factory_task_unit_machine_version', sql`${table.machineVersion} > 0`),
    check('factory_task_unit_state', sql`length(${table.state}) between 1 and 100`),
    check('factory_task_unit_version', sql`${table.version} > 0`),
  ]
);

export const taskRevisionUnitConditions = kfactory.table(
  'task_revision_unit_conditions',
  {
    revisionId: uuid('revision_id').notNull(),
    unitId: text('unit_id').notNull(),
    position: integer().notNull(),
    condition: text().notNull().default('builtin:work_item_state'),
    prerequisiteUnitId: text('prerequisite_unit_id').notNull(),
    prerequisiteState: text('prerequisite_state').notNull(),
  },
  table => [
    primaryKey({ columns: [table.revisionId, table.unitId, table.position] }),
    unique('factory_task_unit_conditions_unique').on(
      table.revisionId,
      table.unitId,
      table.condition,
      table.prerequisiteUnitId,
      table.prerequisiteState
    ),
    foreignKey({
      columns: [table.revisionId, table.unitId],
      foreignColumns: [taskRevisionUnits.revisionId, taskRevisionUnits.unitId],
      name: 'factory_task_unit_conditions_unit_fk',
    }),
    foreignKey({
      columns: [table.revisionId, table.prerequisiteUnitId],
      foreignColumns: [taskRevisionUnits.revisionId, taskRevisionUnits.unitId],
      name: 'factory_task_unit_conditions_prerequisite_fk',
    }),
    check('factory_task_unit_condition_key', sql`${table.condition} = 'builtin:work_item_state'`),
    check('factory_task_unit_condition_position', sql`${table.position} >= 0`),
    check(
      'factory_task_unit_condition_state',
      sql`length(${table.prerequisiteState}) between 1 and 100`
    ),
  ]
);

export const taskRevisionUnitChecklist = kfactory.table(
  'task_revision_unit_checklist',
  {
    revisionId: uuid('revision_id').notNull(),
    unitId: text('unit_id').notNull(),
    checklistItemId: text('checklist_item_id').notNull(),
    position: integer().notNull(),
    labelContentId: uuid('label_content_id')
      .notNull()
      .references(() => contentVersions.id),
    done: boolean().notNull().default(false),
    completedBy: text('completed_by'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  table => [
    primaryKey({ columns: [table.revisionId, table.unitId, table.checklistItemId] }),
    unique('factory_task_unit_checklist_position_unique').on(
      table.revisionId,
      table.unitId,
      table.position
    ),
    index('factory_task_unit_checklist_label_content_idx').on(table.labelContentId),
    foreignKey({
      columns: [table.revisionId, table.unitId],
      foreignColumns: [taskRevisionUnits.revisionId, taskRevisionUnits.unitId],
      name: 'factory_task_unit_checklist_unit_fk',
    }),
    check(
      'factory_task_unit_checklist_item_id',
      sql`length(${table.checklistItemId}) between 1 and 100`
    ),
    check('factory_task_unit_checklist_position', sql`${table.position} >= 0`),
    check(
      'factory_task_unit_checklist_completion',
      sql`(${table.done} and ${table.completedBy} is not null and ${table.completedAt} is not null) or (not ${table.done} and ${table.completedBy} is null and ${table.completedAt} is null)`
    ),
  ]
);

export const documents = kfactory.table(
  'documents',
  {
    id: uuid().primaryKey(),
    ownerId: text('owner_id').notNull(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id),
    unitId: text('unit_id'),
    milestoneId: text('milestone_id'),
    name: text('name').notNull(),
    version: integer().notNull().default(1),
    currentRevisionId: uuid('current_revision_id').notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_documents_identity_unique').on(table.taskId, table.id),
    uniqueIndex('factory_documents_task_name_unique')
      .on(table.taskId, table.name)
      .where(sql`${table.unitId} is null and ${table.milestoneId} is null`),
    uniqueIndex('factory_documents_milestone_name_unique')
      .on(table.taskId, table.milestoneId, table.name)
      .where(sql`${table.milestoneId} is not null`),
    uniqueIndex('factory_documents_unit_name_unique')
      .on(table.taskId, table.unitId, table.name)
      .where(sql`${table.unitId} is not null`),
    index('factory_documents_owner_task_list_idx').on(
      table.ownerId,
      table.taskId,
      table.name,
      table.id
    ),
    check('factory_document_owner', sql`length(${table.ownerId}) > 0`),
    check('factory_document_version', sql`${table.version} > 0`),
    check('factory_document_name', sql`length(${table.name}) between 1 and 200`),
    check(
      'factory_document_unit',
      sql`${table.unitId} is null or length(${table.unitId}) between 1 and 100`
    ),
    check(
      'factory_document_milestone',
      sql`${table.milestoneId} is null or (${table.unitId} is null and length(${table.milestoneId}) between 1 and 100)`
    ),
  ]
);

export const documentRevisions = kfactory.table(
  'document_revisions',
  {
    id: uuid().primaryKey(),
    documentId: uuid('document_id').notNull(),
    taskId: uuid('task_id').notNull(),
    version: integer().notNull(),
    contentId: uuid('content_id')
      .notNull()
      .references(() => contentVersions.id),
    role: text('role'),
    mediaType: text('media_type').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  table => [
    unique('factory_document_revisions_document_version_unique').on(
      table.documentId,
      table.version
    ),
    unique('factory_document_revisions_document_identity_unique').on(table.documentId, table.id),
    index('factory_document_revisions_content_idx').on(table.contentId),
    foreignKey({
      columns: [table.taskId, table.documentId],
      foreignColumns: [documents.taskId, documents.id],
      name: 'factory_document_revisions_document_fk',
    }),
    check('factory_document_revision_version', sql`${table.version} > 0`),
    check(
      'factory_document_revision_role',
      sql`${table.role} is null or length(${table.role}) between 1 and 64`
    ),
    check(
      'factory_document_revision_media_type',
      sql`length(${table.mediaType}) between 1 and 100`
    ),
    check('factory_document_revision_creator', sql`length(${table.createdBy}) > 0`),
  ]
);

export const kfactoryMessages = kfactory.table(
  'messages',
  {
    id: uuid().primaryKey(),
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
    index('factory_messages_owner_task_kind_seq_idx').on(
      table.ownerId,
      table.taskId,
      table.kind,
      table.sequence
    ),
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
    index('factory_messages_body_content_idx').on(table.bodyContentId),
    index('factory_messages_document_idx')
      .on(table.taskId, table.documentId)
      .where(sql`${table.documentId} is not null`),
    index('factory_messages_document_revision_idx')
      .on(table.documentId, table.documentRevisionId)
      .where(sql`${table.documentId} is not null`),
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
